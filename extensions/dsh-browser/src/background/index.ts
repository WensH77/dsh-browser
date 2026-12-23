/**
 * Background service worker: pure-tool bridge client.
 *
 * Owns the token-authenticated WebSocket to the dsh bridge, controlled-tab
 * tool dispatch, tab affinity, and the small message surface shared by the
 * status side panel, the options page, and the action popup. There is no chat,
 * no session list, no event stream, and no host-question relay: those belong
 * to standard dsh clients now.
 *
 * The bridge connects on load (auto-discovery when no URL is configured) and
 * a half-minute `alarms` keepalive re-arms the reconnect loop. A `stopped`
 * state (for example code 4000: another browser owns the single bridge slot)
 * is terminal until the popup asks for a manual reconnect or the worker
 * restarts.
 *
 * Runtime message contract (see shared/messages.ts):
 *   ui → bg: { type: 'ui.state' } ⇒ UiState snapshot
 *   ui → bg: { type: 'settings.get' } ⇒ Settings
 *   ui → bg: { type: 'settings.set', patch } ⇒ Settings
 *   ui → bg: { type: 'approval.response', id, decision }
 *   ui → bg: { type: 'reconnect' } | { type: 'open-options' }
 *   ui → bg: { type: 'update-command' } ⇒ { command } | { error }
 *   bg → ui: push.status / push.affinity / push.approval / push.approval-resolved
 *            / push.session-grants / push.op / push.ops / push.ops-cleared
 *
 * @module
 */

import {
  BRIDGE_BINDINGS_METHOD,
  BRIDGE_CONFIG_PATH,
  BRIDGE_PATH,
  BRIDGE_TOOL_WAITING_METHOD,
  BRIDGE_UI_LANGUAGE_METHOD,
  MAX_BINDABLE_TABS,
  formatBindableTab,
  type BridgeCaps,
} from 'dsh-bridge-browser/src/protocol.ts'
import { BridgeClient, type BridgeNotice, type BridgeState } from './bridge.ts'
import { bridgeNotice } from './bridge-notice.ts'
import { approvalFailureAnswer, dispatchToolCall, resetTabSnapshot, type ToolAnswer, type ToolCall } from './tools.ts'
import { approvalPromptForCall, setActionTrustPolicy } from './authorization.ts'
import {
  allowsSessionScope,
  isApprovalDecision,
  type ApprovalAuthorization,
  type ApprovalPrompt,
  type ApprovalRequest,
  type ApprovalVerdict,
} from '../security/approval.ts'
import {
  SessionAllowance,
  scopeKeyForCall,
  scopeLabelForCall,
  type SessionGrant,
  type SessionGrantRevocation,
  type SessionGrantRevocationReason,
} from '../security/session-allowance.ts'
import { getUiLocale, setUiLocale } from '../i18n.ts'
import {
  actionCoveredByTrustedOrigins,
  normalizeTrustedOrigin,
  originMatchesTrusted,
} from '../security/trusted-origins.ts'
import {
  TabAffinityController,
  type AffinityTab,
} from './tab-affinity.ts'
import { FocusedWindowTracker } from './focused-window.ts'
import {
  FollowCandidates,
  FollowReturn,
  announceFollow,
  announceFollowBack,
  announceReconnect,
  announceReturned,
  askableCrossPrefixOrigin,
  askableFollowOrigin,
  followableOrigin,
  takeFollowNotice,
} from './follow.ts'
import { APPROVAL_TIMEOUT_MS, ApprovalCoordinator, type ApprovalRequestResult } from './approval-coordinator.ts'
import { unboundNavigateDestination as resolveUnboundNavigateDestination } from './navigate-consent.ts'
import { clearNavigationFailure, recordNavigationFailure, recordedNavigationFailure } from './page-errors.ts'
import { detachDevtoolsSession, isSessionAttached, primeSession } from './devtools.ts'
import { jsDebugTabIds } from './js-debug.ts'
import { visionAvailable } from './capture.ts'
import { debugToolRefusal } from './debug-policy.ts'
import { affinityFailureAnswer } from './affinity-copy.ts'
import { waitForTabCommit } from './tab-commit.ts'
import { clearTabRules } from './net-rules.ts'
import { readDebugEvents, recentDebugEventsText, recordDebugEvent, renderDebugEvents } from './debug-log.ts'
import { isExtensionPageSender } from '../shared/message-sender.ts'
import { isEmptyAnswer } from '../shared/empty-answer.ts'
import { fetchUpdateCommand } from './update-command.ts'
import {
  SETTINGS_DEFAULTS,
  SETTINGS_STORAGE_KEY,
  type Settings,
} from '../shared/settings.ts'
import {
  sendUiPush,
  sessionGrantsPush,
  type ControlledTabInfo,
  type RecentOp,
  type UiState,
} from '../shared/messages.ts'

/** Re-exported for any consumer that referenced the worker's settings type. */
export type { Settings } from '../shared/settings.ts'

export const STORAGE_KEY = SETTINGS_STORAGE_KEY

/**
 * 自动探测的候选端口：
 * - dsh web（CLI）默认 3080，端口被占时依次回退 3081 / 3090；
 * - DSH Desktop 默认由系统随机分配本地 Web 端口（`dsh-desktop.port: 0`），
 *   用户指南推荐固定为 43189（见 deepseek-harness-desktop docs/user-guide）；
 * - 14389 为历史桌面应用端口，保留兼容旧版。
 */
const DISCOVERY_PORTS = [3080, 3081, 3090, 14389, 43189]
const LEGACY_LOCAL_URL = 'ws://127.0.0.1:3080'

/** Lines the panel's Log button copies: enough for one failure, short enough to paste. */
const PANEL_LOG_EVENTS = 30

/** 探测本机 dsh 的桥接地址：fetch /ext/bridge-config 直到成功。 */
async function discoverBridge(shouldContinue: () => boolean = () => true): Promise<string | undefined> {
  for (const port of DISCOVERY_PORTS) {
    if (!shouldContinue()) return undefined
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ext/bridge-config`, {
        signal: AbortSignal.timeout(1_500),
      })
      if (!shouldContinue()) return undefined
      if (!response.ok) continue
      const body = await response.json() as { wsUrl?: unknown }
      if (typeof body.wsUrl === 'string' && body.wsUrl.startsWith('ws://')) return body.wsUrl
    } catch {
      // 该端口没有 dsh 或未挂桥接：试下一个。
    }
  }
  return undefined
}

/** Avoid opening a noisy loopback WebSocket until the local bridge responds. */
async function probeBridge(url: string): Promise<boolean> {
  try {
    const target = new URL(url)
    if (target.hostname !== '127.0.0.1') return true
    target.protocol = target.protocol === 'wss:' ? 'https:' : 'http:'
    target.pathname = BRIDGE_CONFIG_PATH
    target.search = ''
    target.hash = ''
    const response = await fetch(target, { signal: AbortSignal.timeout(1_500) })
    if (!response.ok) return false
    const body = await response.json() as { wsUrl?: unknown }
    return typeof body.wsUrl === 'string' && body.wsUrl.startsWith('ws://')
  } catch {
    return false
  }
}

const BRIDGE_KEEPALIVE_ALARM = 'bridge-keepalive'
const TAB_AFFINITY_STORAGE_KEY = 'dshTabAffinity'

type StoredTabAffinity =
  | {
      version: 2
      sessionTabs?: Record<string, AffinityTab[]>
      currentTabs?: Record<string, number>
      controlledTabId?: number
      focusedSessionId?: string
    }
  | { controlledTabId: number; sessionTabs?: Record<string, AffinityTab>; focusedSessionId?: string }
  | { lost: true; sessionTabs?: Record<string, AffinityTab>; focusedSessionId?: string }

let settings: Settings = { ...SETTINGS_DEFAULTS }
let caps: BridgeCaps | null = null
/** Last handshake failure, cleared by the next successful handshake. */
let handshakeNotice: BridgeNotice | null = null
let bridge: BridgeClient | null = null
const tabAffinity = new TabAffinityController()
/** Newly opened tabs that may pull a session onto a follow origin. */
const followCandidates = new FollowCandidates()
/** Pages sessions followed from, so a helper tab that closes itself gives one back. */
const followReturns = new FollowReturn()
/**
 * The pages each session held, most recent first, kept after the binding is pruned.
 *
 * A pruned binding is not proof the page is gone: the same page is often open
 * in another tab after the workflow re-opens it, a false prune (a tab the
 * extension could not read for a moment) leaves the page untouched, and the
 * capture flow closes the page it opened and comes back to the intranet page it
 * started from. The user's rule for all of them: a lost binding looks for its
 * own page and reconnects on its own, not answer "the tab was closed" while the
 * page is still on screen. The previous page is what makes the last case work —
 * the page that closed is LinkedIn, and the page to take is the one before it.
 * Bounded and in memory only; cleared by Unbind, so an explicit release is not
 * undone.
 */
const pageTrail = new Map<string, AffinityTab[]>()

/** How many pages one session's trail keeps; only the newest two are looked for. */
const PAGE_TRAIL_MAX = 5

/** Remember the page a session is on, for a later silent reconnect. */
function rememberLastPage(sessionId: string | undefined, tab: AffinityTab): void {
  const sid = sessionId?.trim()
  if (sid === undefined || sid === '') return
  const trail = pageTrail.get(sid) ?? []
  const previous = trail[0]
  // A call that ran while the tab was mid-navigation carries an empty URL; keep
  // the last known one, because an empty URL is what makes a later reconnect
  // impossible to match.
  const url = tab.url !== '' ? tab.url : (previous?.tabId === tab.tabId ? previous.url : '')
  const entry: AffinityTab = { tabId: tab.tabId, windowId: tab.windowId, title: tab.title, url }
  if (previous !== undefined && previous.tabId === entry.tabId && previous.url === entry.url) {
    // Same page, newer title: no move, just metadata.
    pageTrail.set(sid, [{ ...previous, title: entry.title }, ...trail.slice(1)])
    return
  }
  // A move (another tab, or this tab navigated): the page left behind stays in
  // the trail, so a workflow that closes the new page and returns to it can be
  // followed without opening another tab.
  pageTrail.set(sid, [entry, ...trail.filter((page) => page.tabId !== entry.tabId || page.url !== entry.url)].slice(0, PAGE_TRAIL_MAX))
}

/** How long one failing call waits for its page to come back before answering. */
const RECONNECT_WAIT_MS = 2_000
/** How long a late watcher keeps looking after that call has already refused. */
const RECONNECT_LATE_WINDOW_MS = 60_000
/** Poll interval for both the in-call wait and the late watcher. */
const RECONNECT_POLL_MS = 500
/** Late watchers, one per session, so a page that returns later is still taken. */
const lateReconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Stop looking for a page this session is no longer waiting on. */
function cancelLateReconnect(sessionId: string): void {
  const timer = lateReconnectTimers.get(sessionId)
  if (timer !== undefined) clearTimeout(timer)
  lateReconnectTimers.delete(sessionId)
}
/** The one follow question on screen, if any. */
let followPrompt: { tabId: number; controller: AbortController } | undefined
const focusedWindow = new FocusedWindowTracker()
/** Ephemeral allowlist: cleared when the worker restarts. */
const sessionTrustedActionOrigins = new Set<string>()
/**
 * Per-session, per-action grants from "Allow in this session". Also ephemeral:
 * a worker restart drops them, and so does unbinding the session or closing
 * the tab it was driving.
 */
const sessionAllowances = new SessionAllowance()
/**
 * Permissions to follow one origin regardless of environment, for this session.
 *
 * Kept apart from {@link sessionAllowances} on purpose: those grants die with
 * the binding that defined them, and a follow is itself a rebinding — putting
 * the grant there would revoke it the moment it was used, and the next capture
 * popup would ask again. This one belongs to the dsh session, so it survives
 * follows and returns and dies with Unbind or a worker restart.
 */
const followAllowances = new SessionAllowance()
/** Grant-key prefix one origin's follow permission is filed under. */
const FOLLOW_GRANT_PREFIX = 'follow-page#'
/** Tool calls that can still be withdrawn by a bridge `tool.cancel` frame. */
const activeToolCalls = new Map<string, AbortController>()
/**
 * The tab each in-flight call was dispatched against.
 *
 * Kept so a rebinding can withdraw the calls still running on the page it
 * leaves: their answers describe a page this session no longer operates, and a
 * capture tool opening a window is exactly when that overlap happens.
 */
const callTargets = new Map<string, number>()

/**
 * Read the in-flight tool calls from the worker's own console.
 *
 * The service worker is an ES module, so nothing declared in this file is
 * reachable from DevTools by name — and nothing logs this map either, which made
 * "did that download call leak?" impossible to answer from outside. Read-only,
 * and it answers exactly that: the ids still held, empty once a call has
 * settled. A held entry also keeps its closure alive, so a non-empty answer
 * after the call finished means the call never settled.
 */
;(globalThis as { __dshInFlightToolCalls?: () => string[] }).__dshInFlightToolCalls =
  () => [...activeToolCalls.keys()]
/** Origin of the dsh host we connect to (http://host:port), used to keep the
 * dsh web page itself out of the bindable targets. */
let bridgeOrigin: string | undefined
let bridgeHostPort: string | undefined

/** 127.0.0.1 / localhost / [::1] are the same loopback host for us. */
function normalizedHostPort(url: URL): string {
  const host = url.hostname === 'localhost' || url.hostname === '[::1]' ? '127.0.0.1' : url.hostname
  return `${host}:${url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port}`
}

/** Chrome Memory Saver may discard long-idle background tabs; a controlled
 * tab must stay live so the agent can operate it while the user chats in the
 * dsh page. autoDiscardable:false only prevents future discards. */
function keepTabAlive(tabId: number): void {
  void chrome.tabs.update(tabId, { autoDiscardable: false } as chrome.tabs.UpdateProperties).catch(() => {})
}

/** Is this page the dsh web UI we connect to (any loopback alias)? */
function isDshPageUrl(pageUrl: string): boolean {
  if (bridgeHostPort === undefined) return false
  try {
    const parsed = new URL(pageUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return normalizedHostPort(parsed) === bridgeHostPort
  } catch {
    return false
  }
}
/** Approvals awaiting a user decision, mirrored for the popup's ui.state. */
const pendingApprovals = new Map<string, ApprovalRequest>()
/** Open assistant pages (side panel / floating window) that can show cards. */
let assistantPages = 0
/**
 * Windows that host an assistant page.
 *
 * A rendered card is only a reminder while its window is in front: a minimized
 * or background window keeps the card and still lets it expire. These are the
 * windows a pending approval nudges.
 */
const assistantWindows = new Set<number>()

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'assistant') return
  assistantPages += 1
  let windowId: number | undefined
  port.onMessage.addListener((message: unknown) => {
    if (typeof message !== 'object' || message === null) return
    const candidate = message as { type?: unknown; windowId?: unknown }
    if (candidate.type !== 'assistant.window' || typeof candidate.windowId !== 'number') return
    windowId = candidate.windowId
    assistantWindows.add(windowId)
  })
  port.onDisconnect.addListener(() => {
    assistantPages = Math.max(0, assistantPages - 1)
    if (windowId !== undefined) assistantWindows.delete(windowId)
  })
})
let lastPersistedAffinity: string | undefined
let affinityPersistence = Promise.resolve()

function normalizeSettings(candidate: Settings): Settings {
  const trusted = Array.isArray(candidate.trustedActionOrigins)
    ? [...new Set(candidate.trustedActionOrigins.map(normalizeTrustedOrigin).filter((entry): entry is string => entry !== undefined))].sort()
    : []
  const sharePageContent = candidate.sharePageContent === 'auto' || candidate.sharePageContent === 'off'
    ? candidate.sharePageContent
    : candidate.sharePageContent === 'ask' ? 'ask' : 'auto'
  // Unknown/absent values fall back to the floating window (the default form).
  const statusMode = candidate.statusMode === 'panel' ? 'panel' : 'floating'
  // English is the default, and an install that predates this setting has no
  // `uiLanguage` at all: both land here, so the copy below is the only place
  // that decides.
  const uiLanguage = candidate.uiLanguage === 'zh' ? 'zh' : 'en'
  return {
    ...candidate,
    sharePageContent,
    trustedActionOrigins: trusted,
    approvalNotifications: candidate.approvalNotifications !== false,
    statusMode,
    uiLanguage,
    allowCrossDomainNavigation: candidate.allowCrossDomainNavigation === true,
    allowExtensionDebug: candidate.allowExtensionDebug === true,
    trustJsExecution: candidate.trustJsExecution === true,
    blockedOrigins: Array.isArray(candidate.blockedOrigins)
      ? [...new Set(candidate.blockedOrigins.map(normalizeTrustedOrigin).filter((entry): entry is string => entry !== undefined))].sort()
      : [],
    followOrigins: Array.isArray(candidate.followOrigins)
      ? [...new Set(candidate.followOrigins.map(normalizeTrustedOrigin).filter((entry): entry is string => entry !== undefined))].sort()
      : [],
  }
}

async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY)
  const loaded = normalizeSettings({ ...SETTINGS_DEFAULTS, ...(stored[SETTINGS_STORAGE_KEY] as Partial<Settings> | undefined) })
  if (loaded.bridgeUrl === LEGACY_LOCAL_URL || loaded.bridgeUrl === `${LEGACY_LOCAL_URL}/`) {
    loaded.bridgeUrl = ''
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: loaded })
  }
  return loaded
}

async function persistSettings(next: Partial<Settings>): Promise<void> {
  settings = normalizeSettings({ ...settings, ...next })
  setActionTrustPolicy({ trustJsExecution: settings.trustJsExecution })
  setUiLocale(settings.uiLanguage)
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings })
  // A save is also the moment the host's view of our language can go stale.
  reportUiLanguage()
}

/** Settings load is shared by every lazy connection trigger. */
const settingsReady = loadSettings().then((loaded) => {
  settings = loaded
  setActionTrustPolicy({ trustJsExecution: loaded.trustJsExecution })
  setUiLocale(loaded.uiLanguage)
})

function armBridgeKeepalive(): void {
  chrome.alarms.create(BRIDGE_KEEPALIVE_ALARM, { periodInMinutes: 0.5 })
}


/** Live status for the current controlled tab, if any. */
function controlledTabInfo(): ControlledTabInfo | null {
  const focused = tabAffinity.focusedSession()
  if (focused === null) return null
  const tab = tabAffinity.getSessionTab(focused)
  if (tab === undefined) return null
  return {
    sessionId: focused,
    tabId: tab.tabId,
    title: tab.title,
    url: tab.url,
  }
}

/**
 * Handshake problem to show the user, or null when both halves agree. A failed
 * handshake is reported by the bridge client; an older or newer host that still
 * talks to us is derived from the version it echoes in `hello.ok`.
 */
function currentBridgeNotice(): BridgeNotice | null {
  return bridgeNotice(bridge?.state ?? 'stopped', caps, handshakeNotice)
}

function uiState(): UiState {
  // Grants belong to the session the panel is showing, which is the focused one.
  const sessionId = tabAffinity.focusedSession()
  return {
    bridgeState: bridge?.state ?? 'stopped',
    caps,
    notice: currentBridgeNotice(),
    affinity: tabAffinity.snapshot(),
    controlled: controlledTabInfo(),
    pendingApprovals: [...pendingApprovals.values()],
    recentOps: activeOps(),
    sessionGrants: sessionId === null ? [] : sessionGrantsForPanel(sessionId),
    grantRevocation: sessionId === null ? null
      : sessionAllowances.revocationFor(sessionId, tabAffinity.getSessionTab(sessionId)?.tabId)
        ?? sessionAllowances.revocationFor(sessionId)
        ?? null,
    locale: getUiLocale(),
  }
}

function broadcastStatus(): void {
  sendUiPush({ type: 'push.status', state: bridge?.state ?? 'stopped', caps, notice: currentBridgeNotice() })
}

function broadcastTabAffinity(): void {
  sendUiPush({ type: 'push.affinity', state: tabAffinity.snapshot() })
  // Focus/bind changes switch which session's operations are shown.
  sendUiPush({ type: 'push.ops', ops: activeOps() })
  // The host's session list marks whoever holds the browser, and it has no
  // other way to learn about a release (a closed tab, the panel's Unbind).
  reportBindings()
  queueDevtoolsPriming()
}

/**
 * Tell the panel what one session holds now, and why it holds less than before.
 *
 * Nothing else reports a session grant: without this push the panel saw a card,
 * the user allowed it, and a later card simply appeared again — with no way to
 * learn that the binding change in between had thrown the grant away.
 *
 * @param sessionId - the session whose grants changed.
 * @param revocation - what was dropped and why; omitted when a grant was added.
 */
function broadcastSessionGrants(sessionId: string, revocation?: SessionGrantRevocation, _tabId?: number): void {
  sendUiPush(sessionGrantsPush(sessionId, sessionGrantsForPanel(sessionId), revocation))
}

/** Bound tabs we already hold an eager debugging session for. */
const primedTabs = new Set<number>()
/** Upper bound on simultaneous eager sessions; one bound tab is the normal case. */
const MAX_PRIMED_TABS = 3
let primingQueue: Promise<void> = Promise.resolve()

/**
 * Attach the debugger to every bound tab as soon as it is bound, so console
 * and network capture the page's own load rather than starting at the model's
 * first read. Detaches tabs that stopped being bound, and everything when the
 * user turns debugging off. Serialized and idempotent: affinity events are
 * frequent, and priming must never overlap itself.
 */
function queueDevtoolsPriming(): void {
  primingQueue = primingQueue.then(syncDevtoolsPriming, syncDevtoolsPriming)
}

async function syncDevtoolsPriming(): Promise<void> {
  await affinityReady
  const wanted = new Set<number>()
  if (settings.allowExtensionDebug && visionAvailable()) {
    for (const tab of tabAffinity.allBoundTabs()) {
      wanted.add(tab.tabId)
      if (wanted.size >= Math.max(MAX_PRIMED_TABS, tabAffinity.maxTabs())) break
    }
  }
  // Both sets, on purpose: a tab the debug tool attached on demand is not
  // necessarily in `primedTabs` (priming is capped at three tabs and is
  // best-effort), so unbinding it would otherwise leave its breakpoints — and a
  // page stopped on one — behind with no tool able to reach it. This also covers
  // the capability being switched off, where `wanted` is empty.
  for (const tabId of new Set([...primedTabs, ...jsDebugTabIds()])) {
    if (wanted.has(tabId)) continue
    primedTabs.delete(tabId)
    await detachDevtoolsSession(tabId).catch(() => undefined)
  }
  for (const tabId of wanted) {
    // The user can dismiss the debugging notice, which detaches us; a stale
    // entry must not stop us from priming that tab again.
    if (primedTabs.has(tabId) && isSessionAttached(tabId)) continue
    primedTabs.delete(tabId)
    try {
      await primeSession(tabId)
      primedTabs.add(tabId)
    } catch {
      // Best effort: DevTools holds that tab, it is a protected page, or this
      // build has no chrome.debugger. The lazy path reports it if the model asks.
    }
  }
}

const APPROVAL_NOTIFICATION_PREFIX = 'dsh-browser-approval:'
/** The window as users see it, derived so the copy cannot drift from the timer. */
const APPROVAL_WINDOW_SECONDS = Math.round(APPROVAL_TIMEOUT_MS / 1000)
/**
 * Expired approvals whose notification is kept as a trace, oldest first, with
 * the window that raised them: the pending entry is gone by then, and a click
 * on the note still has to bring the right window forward.
 */
const expiredApprovalNotifications = new Map<string, number>()
/** How many expired traces to keep before the oldest is cleared. */
const MAX_EXPIRED_APPROVAL_NOTIFICATIONS = 3

function approvalNotificationId(id: string): string {
  return `${APPROVAL_NOTIFICATION_PREFIX}${id}`
}

/**
 * Render an approval card, or report that no card could be rendered.
 *
 * The return value is what the coordinator acts on: `true` means a live
 * assistant page will show the card, `false` means none is connected and the
 * coordinator should post the OS notification (the status window opened here is
 * the fallback for the side-panel form, which cannot open without a gesture).
 */
function deliverApproval(request: ApprovalRequest): boolean {
  pendingApprovals.set(request.id, request)
  // A reminder from an earlier approval has done its job once a new one arrives.
  clearExpiredApprovalNotifications()
  if (assistantPages > 0) {
    // A live assistant page will render the card from push.approval.
    sendUiPush({ type: 'push.approval', request })
    remindUnfocusedAssistantWindows(request)
    return true
  }
  // No assistant UI is open: pop the status window so the card is hard to miss.
  openStatusSurface()
  return false
}

/**
 * Post the reminder when the assistant window cannot be seen.
 *
 * A card rendered into a minimized or background window is not a reminder, and
 * it still expires after 60 seconds. The OS notification is the thing that
 * reaches someone working in another application; drawing attention to the
 * window (Dock bounce / taskbar flash) was tried and removed — it is the same
 * chrome.windows API on both platforms, so it added a flash with no extra reach.
 */
function remindUnfocusedAssistantWindows(request: ApprovalRequest): void {
  for (const windowId of assistantWindows) {
    void Promise.resolve(chrome.windows.get(windowId)).then((win) => {
      if (win.focused === true) return
      notifyApproval(request)
    }).catch(() => {
      // The window is gone; its port's disconnect handler drops it from the set.
    })
  }
}

function approvalCopy(request: ApprovalRequest, expired: boolean): { title: string; message: string } {
  const zh = getUiLocale() === 'zh'
  if (expired) {
    return zh
      ? {
          title: '浏览器操作确认已过期',
          message: `${request.action} 在 ${APPROVAL_WINDOW_SECONDS} 秒内没有得到答复，未执行。需要时请重新发起。`,
        }
      : {
          title: 'Browser approval expired',
          message: `No answer within ${APPROVAL_WINDOW_SECONDS} seconds for ${request.action}; nothing ran. Ask again when ready.`,
        }
  }
  return zh
    ? {
        title: '浏览器操作等待确认',
        message: `点击打开 AI 浏览器助手，并在 ${APPROVAL_WINDOW_SECONDS} 秒内确认或拒绝。`,
      }
    : {
        title: 'Browser action awaiting approval',
        message: `Click to open AI Browser Assistant, then allow or deny within ${APPROVAL_WINDOW_SECONDS} seconds.`,
      }
}

function postApprovalNotification(request: ApprovalRequest, expired: boolean): void {
  const copy = approvalCopy(request, expired)
  void Promise.resolve(chrome.notifications.create(approvalNotificationId(request.id), {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/icons/icon128.png'),
    title: copy.title,
    message: copy.message,
    requireInteraction: true,
  })).catch((error: unknown) => {
    // A notification that never appeared used to leave no trace at all, which
    // made "the user missed the card" indistinguishable from "nothing was sent".
    recordDebugEvent(
      'notification-failed',
      `${expired ? 'expired ' : ''}${request.action}: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
}

function notifyApproval(request: ApprovalRequest): void {
  if (!settings.approvalNotifications) return
  postApprovalNotification(request, false)
}

function clearApprovalNotification(id: string): void {
  void Promise.resolve(chrome.notifications.clear(approvalNotificationId(id))).catch(() => {})
}

/**
 * Turn an expired approval's notification into a short "this expired" note.
 *
 * The card and the pending entry are already gone, so clearing the notification
 * left the user with no trace of the prompt they missed. The same notification
 * id is reused; the newest few are kept and older ones are cleared.
 */
function expireApprovalNotification(request: ApprovalRequest, windowId: number): void {
  if (!settings.approvalNotifications) {
    clearApprovalNotification(request.id)
    return
  }
  postApprovalNotification(request, true)
  expiredApprovalNotifications.set(request.id, windowId)
  while (expiredApprovalNotifications.size > MAX_EXPIRED_APPROVAL_NOTIFICATIONS) {
    const oldest = expiredApprovalNotifications.keys().next().value
    if (oldest === undefined) break
    expiredApprovalNotifications.delete(oldest)
    clearApprovalNotification(oldest)
  }
}

function clearExpiredApprovalNotifications(): void {
  for (const id of expiredApprovalNotifications.keys()) clearApprovalNotification(id)
  expiredApprovalNotifications.clear()
}

function approvalResolved(id: string): void {
  pendingApprovals.delete(id)
  clearApprovalNotification(id)
  sendUiPush({ type: 'push.approval-resolved', id })
}

const approvals = new ApprovalCoordinator({
  deliver: deliverApproval,
  notify: notifyApproval,
  clearNotification: clearApprovalNotification,
  expired: expireApprovalNotification,
  resolved: approvalResolved,
})

function cancelPendingApprovals(sessionId?: string, tabId?: number): void {
  approvals.cancelAll(sessionId, tabId)
}

/**
 * Drop everything a session was granted or is waiting on.
 *
 * "Allow in this session" earns its name here: the grant covers one session
 * driving the controlled tab, so it goes away with the binding that defined it —
 * the session is bound to another tab, that tab is closed or replaced, or the
 * user unbinds — and does not survive into a later session that happens to reuse
 * the tab.
 *
 * @param sessionId - the session losing its grants.
 * @param reason - what happened to the controlled tab, so the panel can explain
 *   why the next call asks again instead of leaving the user to guess.
 */
function forgetSession(sessionId: string, reason: SessionGrantRevocationReason): void {
  const revocation = sessionAllowances.revoke(sessionId, reason)
  // A follow grant belongs to the session, not to the page it was given from:
  // it survives the very rebinding it causes (and the return that follows), and
  // ends when the user unlinks the session from the browser.
  const followRevoked = reason === 'unbound' && followAllowances.clear(sessionId)
  cancelPendingApprovals(sessionId)
  if (revocation !== undefined || followRevoked) broadcastSessionGrants(sessionId, revocation)
}

/** Drop one tab's grants and pending approvals, leaving other tabs of the same session intact. */
function forgetTab(sessionId: string, tabId: number, reason: SessionGrantRevocationReason): void {
  const revocation = sessionAllowances.revoke(sessionId, reason, tabId)
  approvals.cancelAll(sessionId, tabId)
  if (revocation !== undefined) broadcastSessionGrants(sessionId, revocation, tabId)
}

function summarizeTab(tab: chrome.tabs.Tab): AffinityTab | null {
  if (tab.id === undefined) return null
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title ?? '',
    url: tab.url ?? '',
  }
}

function storedAffinity(): StoredTabAffinity | null {
  const state = tabAffinity.snapshot()
  const focusedSessionId = tabAffinity.focusedSession()
  const focus = focusedSessionId === null ? {} : { focusedSessionId }
  const sessions = Object.keys(tabAffinity.sessionMap())
  if (sessions.length > 0) {
    const sessionTabs: Record<string, AffinityTab[]> = {}
    const currentTabs: Record<string, number> = {}
    for (const sid of sessions) {
      const tabs = tabAffinity.tabsForSession(sid)
      if (tabs.length === 0) continue
      sessionTabs[sid] = tabs
      const current = tabAffinity.getSessionTab(sid)
      if (current !== undefined) currentTabs[sid] = current.tabId
    }
    return {
      version: 2,
      ...(Object.keys(sessionTabs).length > 0 ? { sessionTabs, currentTabs } : {}),
      ...(state.controlled === null ? {} : { controlledTabId: state.controlled.tabId }),
      ...focus,
    }
  }
  if (state.controlled !== null) return { controlledTabId: state.controlled.tabId, ...focus }
  return state.status === 'lost' ? { lost: true, ...focus } : null
}

function persistTabAffinity(): void {
  const record = storedAffinity()
  const serialized = JSON.stringify(record)
  if (serialized === lastPersistedAffinity) return
  lastPersistedAffinity = serialized
  affinityPersistence = affinityPersistence.catch(() => {}).then(async () => {
    if (record === null) await chrome.storage.session.remove(TAB_AFFINITY_STORAGE_KEY)
    else await chrome.storage.session.set({ [TAB_AFFINITY_STORAGE_KEY]: record })
  }).catch(() => {
    if (lastPersistedAffinity === serialized) lastPersistedAffinity = undefined
  })
}

/**
 * Record which tab the user is looking at.
 *
 * A focus change is not a rebinding: the session keeps operating the tab it was
 * bound to, and anything it is waiting on stays valid. That is the whole point
 * of "operate the page in the background" — and the approval card lives in the
 * dsh page, so a user who switches to another tab to reach it (Gmail, the
 * panel's own window) must not have the prompt withdrawn under them. Consent
 * still dies with the binding it was given for: unbind, tab close, or an
 * explicit bind elsewhere.
 */
function observeActiveSummary(summary: AffinityTab): void {
  if (!tabAffinity.observeActive(summary)) return
  persistTabAffinity()
  broadcastTabAffinity()
}

function observeActiveTab(tab: chrome.tabs.Tab): void {
  const summary = summarizeTab(tab)
  if (summary !== null) observeActiveSummary(summary)
}

/**
 * Withdraw the calls still running on a page this session is leaving.
 *
 * Their answers would describe the page the session no longer operates, and a
 * rebinding happens between calls — the one case where an in-flight answer can
 * arrive after the page changed underneath it.
 *
 * @param tabId - the tab the session is leaving.
 */
function abortCallsOnTab(tabId: number): void {
  for (const [callId, target] of callTargets) {
    if (target === tabId) activeToolCalls.get(callId)?.abort()
  }
}

/**
 * Origins this session may follow across environments.
 *
 * The grant is filed per origin, so allowing LinkedIn does not also allow every
 * cross-prefix page the workflow opens.
 *
 * @param sessionId - the session asking to follow.
 * @returns the granted origins; empty when it holds none.
 */
function followSessionOrigins(sessionId: string): ReadonlySet<string> {
  const origins = new Set<string>()
  for (const grant of followAllowances.grantsFor(sessionId)) {
    if (grant.action === 'follow-page' && grant.key.startsWith(FOLLOW_GRANT_PREFIX)) {
      origins.add(grant.key.slice(FOLLOW_GRANT_PREFIX.length))
    }
  }
  return origins
}

/** Every grant the panel lists for one session: action grants and follow grants. */
function sessionGrantsForPanel(sessionId: string): SessionGrant[] {
  return [...sessionAllowances.grantsFor(sessionId), ...followAllowances.grantsFor(sessionId)]
}

/**
 * Move a session to a page that opened on a follow origin.
 *
 * A rebinding, not an addition: one session drives one page, so the previous
 * page stops being controlled and its approvals stop with it. The move is
 * announced in the session's next tool answer — the model's next call already
 * runs on this page, and nothing else would tell it that.
 *
 * @param sessionId - the session that held the browser when the tab appeared.
 * @param summary - the page to take.
 * @param origin - the follow origin that allowed it, for the debug log.
 */
function followSession(sessionId: string, summary: AffinityTab, origin: string): void {
  const current = tabAffinity.getSessionTab(sessionId)
  if (current?.tabId === summary.tabId) return
  const previousTabId = current?.tabId
  // The move is a rebinding, so the page it leaves stops being controlled. If
  // the page it moves to is a helper that closes itself (a capture popup does),
  // that page is still the user's work and must not be reported as a closed tab.
  if (current !== undefined) followReturns.remember(sessionId, current, summary.tabId)
  followCandidates.forget(summary.tabId)
  forgetSession(sessionId, 'rebind')
  resetTabSnapshot(summary.tabId)
  cancelLateReconnect(sessionId)
  tabAffinity.bindNewSession(sessionId, summary)
  keepTabAlive(summary.tabId)
  rememberLastPage(sessionId, summary)
  announceFollow(sessionId, summary)
  persistTabAffinity()
  broadcastTabAffinity()
  if (previousTabId !== undefined) abortCallsOnTab(previousTabId)
  recordDebugEvent('follow', `session ${sessionId} -> tab ${summary.tabId} on ${origin}`)
}

/**
 * The page a session can be put back on, when the page it followed closed.
 *
 * `followSession` hands the browser to a page a workflow opened; when that page
 * was a helper (a capture popup closes itself the moment it is done) the page
 * the session came from is still the user's work. Returning there is a
 * rebinding, so it obeys the same rules as every other binding: another session
 * holding the browser wins, and a page that has since become unbindable is not
 * handed to a session. A page Chrome already removed is simply not a target.
 *
 * @param sessionId - the session whose followed page closed.
 * @param back - the page it held before the move.
 * @returns the live page to rebind, or undefined when the session must stay unbound.
 */
async function followReturnTarget(sessionId: string, back: AffinityTab): Promise<AffinityTab | undefined> {
  // A call in between may have bound this session somewhere else already (the
  // return is not a reason to pull it back off a page the user chose).
  if (tabAffinity.hasBinding(sessionId) || tabAffinity.competingBinding(sessionId) !== undefined) return undefined
  try {
    const live = summarizeTab(await chrome.tabs.get(back.tabId))
    if (live === null) return undefined
    // Re-checked after the await: a bind that landed meanwhile is the newer
    // decision, and this return must not undo it.
    if (tabAffinity.hasBinding(sessionId) || tabAffinity.competingBinding(sessionId) !== undefined) return undefined
    if (!isBindableTabUrl(live.url) || blockedOriginFailure(live.url) !== undefined) return undefined
    return live
  } catch {
    return undefined
  }
}

/**
 * Add one origin to the follow list, so later pages there skip the question.
 *
 * @param origin - the origin the user chose to always follow.
 */
async function addFollowOrigin(origin: string): Promise<void> {
  if (settings.followOrigins.includes(origin)) return
  await persistSettings({ followOrigins: [...settings.followOrigins, origin] })
  recordDebugEvent('follow', `origin ${origin} added to the follow list`)
}

/**
 * Ask whether this session should follow a page that opened in a new window.
 *
 * Only the new-window hand-off asks — an ordinary new tab in the same window
 * stays silent — and only once per page, with one question on screen at a time.
 * "Always" writes the origin into the follow list, so later pages there follow
 * without asking; a timeout or a refusal leaves the session where it was.
 *
 * A page in a *different environment* asks differently. The follow list is
 * written in origins and a wildcard entry covers every environment under it, so
 * "always follow this site" cannot express "but only from d15a" — persisting it
 * would either do nothing here or widen the list beyond what the user meant.
 * That card therefore offers "Allow in this session" instead, and the yes is a
 * per-origin permission for this session only.
 *
 * @param page - the page that opened.
 * @param sessionId - the session holding the browser.
 * @param origin - the origin the card names.
 * @param held - the page the session currently operates, for the summary.
 * @param crossEnvironment - true when the page belongs to another environment.
 */
function askFollow(page: AffinityTab, sessionId: string, origin: string, held: AffinityTab, crossEnvironment = false): void {
  if (followPrompt !== undefined) return
  followCandidates.markAsked(page.tabId)
  const controller = new AbortController()
  followPrompt = { tabId: page.tabId, controller }
  const zh = getUiLocale() === 'zh'
  const prompt: ApprovalPrompt = {
    kind: 'action',
    action: 'follow-page',
    summary: crossEnvironment
      ? (zh
        ? `新窗口在另一个环境打开了 ${page.url}（本会话当前在 ${held.url}）。要跟过去吗？「本次会话允许」只对当前会话有效，不会写进自动跟随名单。`
        : `A new window opened at ${page.url}, in a different environment from the page this session is on (${held.url}). Follow it? "Allow in this session" applies to this session only and does not change the follow list.`)
      : (zh
        ? `新窗口打开了 ${page.url}，要让本会话（当前在 ${held.url}）跟过去吗？`
        : `A new window opened at ${page.url}. Let this session (currently on ${held.url}) follow it?`),
    origins: [origin],
    canTrust: false,
    ...(crossEnvironment ? { crossEnvironment: true } : {}),
  }
  void approvals.request(prompt, controller.signal, page.windowId, sessionId, held.tabId).then(async (result) => {
    followPrompt = undefined
    if (result.status !== 'decision') return
    const sessionAllow = crossEnvironment && result.decision === 'allow-in-session'
    if (!sessionAllow && result.decision !== 'allow-once' && result.decision !== 'follow-always') return
    // A session grant needs a session to hold it; never let a card without one
    // turn into an unprompted follow.
    if (sessionAllow && sessionId.trim() === '') return
    if (result.decision === 'follow-always' && !crossEnvironment) await addFollowOrigin(origin)
    if (sessionAllow) {
      followAllowances.remember(sessionId, `${FOLLOW_GRANT_PREFIX}${origin}`, 'follow-page')
      broadcastSessionGrants(sessionId)
    }
    if (!tabAffinity.hasBinding(sessionId)) return
    const current = tabAffinity.getSessionTab(sessionId)
    if (current === undefined || current.tabId === page.tabId) return
    followSession(sessionId, page, origin)
  })
}

/**
 * Follow a newly opened page when its origin is on the follow list.
 *
 * Runs from tab creation/update events, so it may see a candidate before its
 * URL is committed; `followableOrigin` refuses anything that is not a real
 * http(s) page yet, and the next update tries again.
 *
 * @param tab - the tab that just appeared or changed.
 */
function maybeFollowTab(tab: chrome.tabs.Tab): void {
  const tabId = tab.id
  if (tabId === undefined) return
  const sessionId = followCandidates.sessionFor(tabId)
  if (sessionId === undefined) return
  void settingsReady.then(() => {
    // The tab may have been bound, closed, or followed while settings loaded.
    if (followCandidates.sessionFor(tabId) === undefined) return
    if (!tabAffinity.hasBinding(sessionId)) {
      followCandidates.forget(tabId)
      return
    }
    const summary = summarizeTab(tab)
    if (summary === null) return
    const held = tabAffinity.getSessionTab(sessionId)
    if (held === undefined) {
      followCandidates.forget(tabId)
      return
    }
    const boundTabIds = new Set<number>()
    for (const bound of Object.values(tabAffinity.sessionMap())) boundTabIds.add(bound.tabId)
    const origin = followableOrigin({
      url: summary.url,
      tabId,
      boundTabIds,
      followOrigins: settings.followOrigins,
      blockedOrigins: settings.blockedOrigins,
      isDshPage: isDshPageUrl,
      currentUrl: held.url,
      sessionOrigins: followSessionOrigins(sessionId),
    })
    if (origin !== undefined) {
      followSession(sessionId, summary, origin)
      return
    }
    // One question per page: maybeFollowTab runs on every tab update.
    if (followCandidates.hasAsked(tabId)) return
    // Another environment is the case the follow list cannot express: the card
    // asks even when the origin is already listed, and offers a session grant
    // rather than widening the list.
    const crossOrigin = askableCrossPrefixOrigin({
      url: summary.url,
      tabId,
      tabWindowId: summary.windowId,
      boundWindowId: held.windowId,
      boundTabIds,
      blockedOrigins: settings.blockedOrigins,
      isDshPage: isDshPageUrl,
      currentUrl: held.url,
    })
    if (crossOrigin !== undefined) {
      askFollow(summary, sessionId, crossOrigin, held, true)
      return
    }
    // The same environment, not on the list yet: the ordinary hand-off card,
    // whose "always" is meaningful because the prefix matches.
    const askOrigin = askableFollowOrigin({
      url: summary.url,
      tabId,
      tabWindowId: summary.windowId,
      boundWindowId: held.windowId,
      boundTabIds,
      followOrigins: settings.followOrigins,
      blockedOrigins: settings.blockedOrigins,
      isDshPage: isDshPageUrl,
    })
    if (askOrigin !== undefined) askFollow(summary, sessionId, askOrigin, held)
  })
}

async function syncActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const queryRevision = focusedWindow.beginQuery()
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (tab === undefined) return undefined
    if (!focusedWindow.commitQuery(tab.windowId, queryRevision)) return undefined
    observeActiveTab(tab)
    return tab
  } catch {
    return undefined
  }
}

async function restoreTabAffinity(): Promise<void> {
  let record: StoredTabAffinity | null = null
  try {
    const stored = await chrome.storage.session.get(TAB_AFFINITY_STORAGE_KEY)
    const candidate = stored[TAB_AFFINITY_STORAGE_KEY] as (Partial<StoredTabAffinity> & { version?: unknown }) | undefined
    const controlledTabId = (candidate as { controlledTabId?: unknown } | undefined)?.controlledTabId
    const focusedSessionId = (candidate as { focusedSessionId?: unknown } | undefined)?.focusedSessionId
    const focus = typeof focusedSessionId === 'string' && focusedSessionId.trim() !== '' ? { focusedSessionId } : {}
    if ((candidate as { version?: unknown } | undefined)?.version === 2) {
      const sessionTabs = (candidate as { sessionTabs?: unknown }).sessionTabs
      const currentTabs = (candidate as { currentTabs?: unknown }).currentTabs
      const recordV2: Extract<StoredTabAffinity, { version: 2 }> = {
        version: 2,
        ...(typeof sessionTabs === 'object' && sessionTabs !== null ? { sessionTabs: sessionTabs as Record<string, AffinityTab[]> } : {}),
        ...(typeof currentTabs === 'object' && currentTabs !== null ? { currentTabs: currentTabs as Record<string, number> } : {}),
        ...(typeof controlledTabId === 'number' && Number.isInteger(controlledTabId) && controlledTabId >= 0 ? { controlledTabId } : {}),
        ...focus,
      }
      record = recordV2
    } else if (typeof controlledTabId === 'number' && Number.isInteger(controlledTabId) && controlledTabId >= 0) {
      const sessionTabs = (candidate as { sessionTabs?: Record<string, AffinityTab> }).sessionTabs
      record = {
        controlledTabId,
        ...(typeof sessionTabs === 'object' && sessionTabs !== null ? { sessionTabs } : {}),
        ...focus,
      }
    } else if ((candidate as { lost?: unknown } | undefined)?.lost === true) {
      const sessionTabs = (candidate as { sessionTabs?: Record<string, AffinityTab> }).sessionTabs
      record = {
        lost: true,
        ...(typeof sessionTabs === 'object' && sessionTabs !== null ? { sessionTabs } : {}),
        ...focus,
      }
    }
    lastPersistedAffinity = candidate === undefined || record !== null
      ? JSON.stringify(record)
      : undefined
  } catch {
    // Session storage is a survival aid, not a reason to disable the bridge.
  }

  if (record?.sessionTabs !== undefined) {
    const restoredSessions: Record<string, AffinityTab[]> = {}
    for (const [sid, storedTabs] of Object.entries(record.sessionTabs)) {
      const list = Array.isArray(storedTabs) ? storedTabs : [storedTabs]
      const liveTabs: AffinityTab[] = []
      for (const storedTab of list) {
        if (typeof storedTab?.tabId !== 'number' || !Number.isInteger(storedTab.tabId) || storedTab.tabId < 0) continue
        try {
          const live = summarizeTab(await chrome.tabs.get(storedTab.tabId))
          if (live !== null) liveTabs.push(live)
        } catch {
          // Closed tabs are deliberately pruned so the session fails closed.
        }
      }
      if (liveTabs.length > 0) restoredSessions[sid] = liveTabs
    }
    tabAffinity.restoreSessionTabs(restoredSessions)
    if ('version' in record && record.version === 2) {
      const current: Record<string, number> = {}
      for (const [sid, tabId] of Object.entries(record.currentTabs ?? {})) {
        if (restoredSessions[sid]?.some((tab) => tab.tabId === tabId) === true) current[sid] = tabId
      }
      tabAffinity.restoreCurrentTabs(current)
    }
  }
  tabAffinity.restoreFocusedSession(record?.focusedSessionId ?? null)
  // Bindings are exclusive across sessions. Keep the one the panel was showing;
  // additional tabs within that kept session survive.
  for (const dropped of tabAffinity.dropCompetingBindings(tabAffinity.focusedSession())) {
    followReturns.forget(dropped)
    forgetSession(dropped, 'rebind')
  }

  if (record !== null && 'controlledTabId' in record && typeof record.controlledTabId === 'number') {
    try {
      const controlled = summarizeTab(await chrome.tabs.get(record.controlledTabId))
      if (controlled === null) tabAffinity.restoreLost()
      else {
        // Rehydrate the controlled marker first, then promote the stored id so
        // the focused session's current tab matches the panel's last view.
        tabAffinity.restoreControlled(controlled)
        const focused = tabAffinity.focusedSession()
        if (focused !== null) tabAffinity.promoteTab(focused, controlled.tabId)
      }
    } catch {
      tabAffinity.restoreLost()
    }
  } else if (record !== null && 'lost' in record && record.lost === true) {
    tabAffinity.restoreLost()
  }

  await syncActiveTab()
  persistTabAffinity()
  broadcastTabAffinity()
}

const affinityReady = restoreTabAffinity()

/**
 * Release a binding a session-scoped call can no longer use.
 *
 * The panel's Unbind takes these four steps (`session.unbind`); this is the same
 * release, driven by the call that finds the session has no page rather than by
 * the button. The tab-close handler has usually pruned the entry already, so
 * `unbindSession` most often has nothing left to delete — but it still clears
 * the panel's focused session when that is this one, and the push is what shows
 * the panel that this session is unbound, so the sequence runs either way
 * instead of being skipped because it had nothing to remove.
 *
 * The reason is `closed`, not `unbound`: what ended this binding is the tab
 * going away, and `unbound` is the panel's own word for the user pressing
 * Unbind. The panel reads the reason to explain why the next call asks again.
 *
 * @param sessionId - the session whose page is gone; a call with no session
 * leaves nothing to release.
 */
function releaseLostBinding(sessionId?: string): void {
  const sid = sessionId?.trim()
  if (sid === undefined || sid === '') return
  followReturns.forget(sid)
  tabAffinity.unbindSession(sid)
  forgetSession(sid, 'closed')
  persistTabAffinity()
  broadcastTabAffinity()
}

/**
 * The answer for a call this session cannot run for want of a page.
 *
 * Getting a page is the user's decision: this session's tab is gone (or it
 * never bound one), and binding whichever tab the user happens to be looking at
 * is how a session started driving a page nobody approved — the assistant's tab
 * was closed, the user had moved on, and the next call took that page. Both
 * answers carry `needsPageChoice`, so the host asks the user which page to use;
 * the refusal, not an implicit bind, is the way out.
 *
 * The competing check stays here on purpose. One session owns the browser at a
 * time (`competingBinding`), and with `ensureInitialTabBinding` gone this is the
 * only place a session-scoped call with no page learns about the holder: without
 * it the session would be told "no page" and would ask the user to pick a page
 * that another session is already driving.
 *
 * @param kind - `lost` when this session's page was closed, `missing` when the
 * call carries no session and nothing is bound at all.
 * @param sessionId - the calling session; absent for a call that binds nothing.
 * @returns the refusal to settle the call with.
 */
function noPageRefusal(kind: 'lost' | 'missing', sessionId?: string): ToolAnswer {
  const sid = sessionId?.trim()
  if (sid !== undefined && sid !== '') {
    const holder = tabAffinity.competingBinding(sid)
    if (holder !== undefined) return takenBindingAnswer(holder)
    releaseLostBinding(sid)
  }
  return affinityFailureAnswer(kind)
}

/** The answer for a call that wants a browser another session already owns. */
function takenBindingAnswer(holder: { sessionId: string; tab: AffinityTab }): ToolAnswer {
  return affinityFailureAnswer('taken', { sessionId: holder.sessionId, url: holder.tab.url })
}


/**
 * Whether two addresses name the same page: same path and query, whatever host.
 *
 * The capture workflow this bridge serves hands the page back from its own
 * environment: the expert page opened on `d15a` comes back on `ts1`, and the
 * user reads that as the same record. Ignoring the host is safe *here* — the
 * remembered page is the session's own, not a page the workflow opened — and
 * the reconnect notice names the URL, so the model never assumes it stayed on
 * the old host.
 *
 * @param left - one URL.
 * @param right - the other URL.
 * @returns true when both have the same pathname and search string.
 */
function samePagePath(left: string, right: string): boolean {
  try {
    const a = new URL(left)
    const b = new URL(right)
    return a.pathname === b.pathname && a.search === b.search
  } catch {
    return false
  }
}

/** Whether two addresses share an origin. */
function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return false
  }
}

/** The page a session had, among the open tabs, or undefined when there is none or it is ambiguous. */
function bindablePageFor(open: chrome.tabs.Tab[], remembered: AffinityTab): chrome.tabs.Tab | undefined {
  const bindable = open.filter((tab) => tab.id !== undefined && isBindableTabUrl(tab.url) && !isDshPageUrl(tab.url ?? ''))
  const sameId = bindable.find((tab) => tab.id === remembered.tabId)
  if (sameId !== undefined) return sameId
  const others = bindable.filter((tab) => tab.id !== remembered.tabId)
  const sameUrl = others.filter((tab) => remembered.url !== '' && tab.url === remembered.url)
  // The same page may come back on another environment's host (the capture
  // workflow does exactly that); prefer the remembered host, and only accept a
  // single candidate either way.
  const samePageHere = others.filter((tab) => remembered.url !== '' && sameOrigin(tab.url ?? '', remembered.url) && samePagePath(tab.url ?? '', remembered.url))
  const samePageAnywhere = others.filter((tab) => remembered.url !== '' && samePagePath(tab.url ?? '', remembered.url))
  const unique = (tabs: chrome.tabs.Tab[]): chrome.tabs.Tab | undefined => (tabs.length === 1 ? tabs[0] : undefined)
  return unique(sameUrl) ?? unique(samePageHere) ?? unique(samePageAnywhere)
}

/**
 * Reconnect a session to the page it had, when Chrome still has it.
 *
 * A pruned binding is not proof the page is gone. The workflow this bridge is
 * used with re-opens the same page (a capture flow that closes its helper and
 * restores the original, a tab Chrome replaced, a binding lost to a worker
 * restart) while the user still sees it; and a false prune leaves the tab
 * untouched. The user's rule for all of them: a lost binding looks for its own
 * page and reconnects silently instead of answering "the tab was closed".
 *
 * The lookup repeats for a while rather than running once: the capture flow
 * closes its tab first and only then opens the page again, so at the instant
 * the loss is noticed the page is usually still missing. Waiting inside the
 * failing call is what turns "the controlled tab was closed" into "the call
 * continued on the page that came back"; {@link scheduleLateReconnect} covers a
 * return slower than this window.
 *
 * The remembered tab id wins, because it is the same page even if it navigated
 * meanwhile. A same-page match (path and query, host allowed to differ) is
 * accepted only when it is unambiguous — two tabs showing one page are two
 * pages the user may be using for different work. Another session's page is
 * never taken, and a page that has stopped being bindable is left alone; there
 * the honest refusal still applies.
 *
 * @param sessionId - the session whose binding the call could not resolve.
 * @param waitMs - how long to keep looking, for a page that is being reopened.
 * @returns whether the session is bound again and the call may continue.
 */
async function reconnectLastPage(sessionId: string | undefined, waitMs = 0): Promise<boolean> {
  const sid = sessionId?.trim()
  if (sid === undefined || sid === '') return false
  if (tabAffinity.hasBinding(sid) || tabAffinity.competingBinding(sid) !== undefined) return false
  const trail = pageTrail.get(sid)
  if (trail === undefined || trail.length === 0) return false
  const deadline = Date.now() + waitMs
  for (;;) {
    // The page it had first; then the page the workflow came back to.
    for (const [index, page] of trail.slice(0, 2).entries()) {
      if (await reconnectOnce(sid, page, index > 0)) return true
    }
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_POLL_MS))
    // A call in between may have bound this session somewhere else: that is the
    // newer decision, and the search is over.
    if (tabAffinity.hasBinding(sid) || tabAffinity.competingBinding(sid) !== undefined) return false
  }
  const [newest] = trail
  recordDebugEvent('reconnect-miss', `session ${sid} no tab for ${newest?.url === '' ? `tab ${newest?.tabId}` : newest?.url}`)
  return false
}

/**
 * One reconnect attempt against one remembered page.
 *
 * @param sid - the session to rebind.
 * @param remembered - the page to look for.
 * @param returned - true when this is the page before the one that closed, so
 *   the answer says the workflow returned to it rather than that it was found.
 * @returns whether the attempt bound a page.
 */
async function reconnectOnce(sid: string, remembered: AffinityTab, returned = false): Promise<boolean> {
  let open: chrome.tabs.Tab[]
  try {
    open = await chrome.tabs.query({})
  } catch {
    return false
  }
  const picked = bindablePageFor(open, remembered)
  if (picked === undefined) return false
  const summary = summarizeTab(picked)
  if (summary === null || blockedOriginFailure(summary.url) !== undefined) return false
  // One session owns the browser: a page another session holds is not a target.
  for (const held of Object.values(tabAffinity.sessionMap())) {
    if (held.tabId === summary.tabId) return false
  }
  cancelLateReconnect(sid)
  followReturns.forget(sid)
  forgetSession(sid, 'rebind')
  resetTabSnapshot(summary.tabId)
  tabAffinity.bindNewSession(sid, summary)
  keepTabAlive(summary.tabId)
  rememberLastPage(sid, summary)
  if (returned) announceReturned(sid, summary)
  else announceReconnect(sid, summary)
  persistTabAffinity()
  broadcastTabAffinity()
  recordDebugEvent('reconnect', `session ${sid} -> tab ${summary.tabId}${returned ? ' (returned page)' : ''}${sameOrigin(summary.url, remembered.url) ? '' : ` (was ${remembered.url})`}`)
  return true
}

/**
 * Keep looking for a page that comes back after the call already refused.
 *
 * The failing call waits {@link RECONNECT_WAIT_MS}; a capture flow can take
 * longer than that. Without this the session stays unbound while the page sits
 * open in front of the user, and the next tool call has to be recovered by hand.
 * The watcher stops as soon as the session is bound some other way, is unbound,
 * the page is found, or {@link RECONNECT_LATE_WINDOW_MS} passes.
 *
 * @param sessionId - the session that just lost its page.
 */
function scheduleLateReconnect(sessionId: string): void {
  const sid = sessionId.trim()
  if (sid === '' || lateReconnectTimers.has(sid) || !pageTrail.has(sid)) return
  const deadline = Date.now() + RECONNECT_LATE_WINDOW_MS
  const tick = (): void => {
    lateReconnectTimers.delete(sid)
    // The worker (or the test harness) may be gone; a tick without the API has
    // nothing to query and must not keep rescheduling itself.
    if (typeof chrome === 'undefined' || chrome.tabs === undefined) return
    if (Date.now() > deadline) return
    if (tabAffinity.hasBinding(sid) || tabAffinity.competingBinding(sid) !== undefined) return
    const trail = pageTrail.get(sid)
    if (trail === undefined || trail.length === 0) return
    void reconnectLastPage(sid, 0).then((bound) => {
      if (!bound) lateReconnectTimers.set(sid, setTimeout(tick, RECONNECT_POLL_MS * 4))
    })
  }
  lateReconnectTimers.set(sid, setTimeout(tick, RECONNECT_POLL_MS * 4))
}

function boundTabsSummary(tabs: AffinityTab[]): string {
  return tabs.map((tab) => `tab ${tab.tabId}: ${tab.title || tab.url}`).join('; ')
}

function tabRequiredAnswer(tabs: AffinityTab[]): ToolAnswer {
  return {
    ok: false,
    error: {
      code: 'tab-required',
      message: `This session has more than one bound tab, so this call must say which one with the "tab" argument. Bound tabs: ${boundTabsSummary(tabs)}.`,
    },
  }
}

function tabNotBoundAnswer(tabs: AffinityTab[], requestedTabId: number): ToolAnswer {
  return {
    ok: false,
    error: {
      code: 'tab-not-bound',
      message: `Tab ${requestedTabId} is not bound to this session. Bound tabs: ${tabs.length === 0 ? 'none' : boundTabsSummary(tabs)}.`,
    },
  }
}

/** Prefix results with their tab only once the session actually holds more than one. */
function withTabContext(answer: ToolAnswer, sessionId: string | undefined, tabId: number | undefined): ToolAnswer {
  if (!answer.ok || sessionId === undefined || tabId === undefined) return answer
  const tabs = tabAffinity.tabsForSession(sessionId)
  if (tabs.length <= 1) return answer
  const line = `Using tab ${tabId} — ${tabs.find((tab) => tab.tabId === tabId)?.url ?? 'bound tab'}.`
  const result = answer.result
  if (typeof result === 'string') return { ok: true, result: `${line}\n${result}` }
  if (typeof result === 'object' && result !== null) {
    const text = (result as { text?: unknown }).text
    if (typeof text === 'string') {
      return { ok: true, result: { ...(result as Record<string, unknown>), text: `${line}\n${text}` } }
    }
  }
  return answer
}

/** Resolve one stable tab target without allowing a manual switch to drift it. */
async function resolveToolTab(sessionId?: string, requestedTabId?: number): Promise<Pick<chrome.tabs.Tab, 'id' | 'url' | 'windowId'> | ToolAnswer> {
  await affinityReady
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const resolution = tabAffinity.resolveTarget(sessionId, requestedTabId)
    if (resolution.kind === 'handoff') return affinityFailureAnswer('handoff')
    if (resolution.kind === 'tab-required') return tabRequiredAnswer(resolution.tabs)
    if (resolution.kind === 'tab-not-bound') return tabNotBoundAnswer(resolution.tabs, resolution.requestedTabId)
    if (resolution.kind === 'lost') {
      // The page may still be open (or reopened by the workflow). Looking for it
      // is silent and self-serving — it only ever finds the session's own page,
      // never whatever the user happens to be looking at. Only when it is not
      // there does the call fail; `lost` carries `needsPageChoice`, so the host
      // asks the user which page to use, and browser_navigate /
      // browser_bind_interactive stay the explicit ways to get one.
      if (await reconnectLastPage(sessionId, RECONNECT_WAIT_MS)) continue
      if (sessionId !== undefined && pageTrail.has(sessionId)) {
        // Its page is on its way back: keep looking and say so, instead of
        // interrupting with a page picker for a recovery already in progress.
        scheduleLateReconnect(sessionId)
        return affinityFailureAnswer('retrying')
      }
      // A session that never held a page (or was unbound) has nothing to find
      // and nothing that was closed: say "no page" instead of "was closed".
      return noPageRefusal('missing', sessionId)
    }
    if (resolution.kind === 'initial') {
      // Nothing is bound and this call names no session (`resolveTarget` answers
      // `initial` only when it is asked without one), so there is no binding to
      // release and no competitor to name — the holder check lives in the `lost`
      // branch above, which is where every session-scoped call with no page
      // lands. Binding the page the user is looking at is the same takeover one
      // step removed; `missing` carries `needsPageChoice`, so the host asks.
      return noPageRefusal('missing', sessionId)
    }
    try {
      const tab = await chrome.tabs.get(resolution.tab.tabId)
      const summary = summarizeTab(tab)
      if (summary === null) return affinityFailureAnswer('missing')
      // A tab bound while it still looked ordinary can navigate to a page no
      // other extension may touch. Saying so beats letting every debugging call
      // fail on it. A tab mid-navigation (empty URL, about:blank) is left alone.
      if (isClearlyUnoperablePage(summary.url)) return affinityFailureAnswer('unsupported', undefined, summary.url)
      keepTabAlive(summary.tabId)
      rememberLastPage(sessionId, summary)
      if (tabAffinity.observeTab(summary)) broadcastTabAffinity()
      const current = tabAffinity.resolveTarget(sessionId, requestedTabId)
      if (current.kind === 'handoff') return affinityFailureAnswer('handoff')
      if (current.kind === 'lost') {
        if (await reconnectLastPage(sessionId, RECONNECT_WAIT_MS)) continue
        if (sessionId !== undefined && pageTrail.has(sessionId)) {
          scheduleLateReconnect(sessionId)
          return affinityFailureAnswer('retrying')
        }
        return affinityFailureAnswer('lost')
      }
      if (current.kind === 'target' && current.tab.tabId === summary.tabId) return tab
    } catch {
      const affectedSessions = tabAffinity.sessionIdsForTab(resolution.tab.tabId)
      for (const sid of affectedSessions) rememberLastPage(sid, resolution.tab)
      if (tabAffinity.removeTab(resolution.tab.tabId)) {
        for (const sid of affectedSessions) forgetTab(sid, resolution.tab.tabId, 'closed')
        persistTabAffinity()
        broadcastTabAffinity()
      }
      if (sessionId !== undefined && tabAffinity.hasBinding(sessionId)) {
        return tabNotBoundAnswer(tabAffinity.tabsForSession(sessionId), resolution.tab.tabId)
      }
      if (await reconnectLastPage(sessionId, RECONNECT_WAIT_MS)) continue
      if (sessionId !== undefined && pageTrail.has(sessionId)) {
        scheduleLateReconnect(sessionId)
        return affinityFailureAnswer('retrying')
      }
      return affinityFailureAnswer('lost')
    }
  }
  return affinityFailureAnswer('handoff')
}

async function authorizeToolCall(
  call: ToolCall,
  prompt: ApprovalPrompt,
  signal: AbortSignal,
  windowId: number,
  sessionId?: string,
  tabId?: number,
): Promise<ApprovalAuthorization> {
  if (signal.aborted) return 'cancelled'
  if (actionCoveredByTrustedOrigins(
    prompt,
    sessionTrustedActionOrigins,
    settings.trustedActionOrigins,
  )) {
    return 'approved'
  }
  const result: ApprovalRequestResult = await approvals.request(prompt, signal, windowId, sessionId, tabId)
  if (signal.aborted) return 'cancelled'
  if (result.status !== 'decision') {
    // The prompt expired with nobody watching. The call has not run and the
    // worker is still alive, so the caller may raise a fresh prompt instead of
    // failing an operation the model already asked for.
    return result.status === 'timed-out' ? 'renew' : result.status
  }
  const { decision } = result
  if (decision === 'always-allow-reads' && prompt.kind === 'read') {
    await persistSettings({ sharePageContent: 'auto' })
    return 'approved'
  }
  // Kept on purpose, offered by nothing (decided 2026-10-14). A session-scoped origin
  // trust is a real middle ground between "once" and "always", and the card is the only
  // thing missing: `decisionButtons` gives `trust-origin` whenever this branch's own
  // conditions hold — the same ones — and never offers both. So this is the fallback for
  // that grant, parked until someone wants a lighter default. Do not wire a button to it
  // and do not delete it without deciding that question; the READMEs say it is not offered.
  if (decision === 'trust-session' && prompt.kind === 'action' && prompt.canTrust && prompt.origins.length === 1) {
    sessionTrustedActionOrigins.add(prompt.origins[0]!)
    return 'approved'
  }
  if (decision === 'trust-origin' && prompt.kind === 'action' && prompt.canTrust && prompt.origins.length === 1) {
    await persistSettings({ trustedActionOrigins: [...settings.trustedActionOrigins, prompt.origins[0]!] })
    return 'approved'
  }
  // The decision itself was only "once": the grant the user actually chose
  // covers the rest of this session, so record it before the action runs.
  if (allowsSessionScope(decision, { kind: prompt.kind, action: prompt.action, sessionId })
    && sessionId !== undefined) {
    // The scope is the site the card named, when there is one: a grant on a
    // test site must not silence the same action on every other site.
    const scope = scopeLabelForCall(call.name, call.args ?? {}, prompt.origins)
    sessionAllowances.remember(sessionId, scopeKeyForCall(call.name, call.args ?? {}, scope), call.name, Date.now(), tabId)
    broadcastSessionGrants(sessionId)
    return 'approved'
  }
  return decision === 'allow-once' ? 'approved' : 'denied'
}

/**
 * Whether this call is already covered by a grant the user gave this session.
 *
 * Every consent gate reads this before it raises anything, so a granted action
 * neither shows a card nor rings a notification for the rest of the session.
 * The gate that forgets it is a gate that keeps asking after the user already
 * answered — which is what this predicate exists to prevent, so treat it as the
 * first line of every new gate rather than an optimization.
 */
function coveredBySessionGrant(call: ToolCall, origins: readonly string[] = [], tabId?: number): boolean {
  const scope = scopeLabelForCall(call.name, call.args ?? {}, origins)
  return sessionAllowances.allows(call.sessionId, scopeKeyForCall(call.name, call.args ?? {}, scope), tabId)
}

/**
 * Consent for one page-tool call: waiting → running as consent settles.
 *
 * A grant this session already holds ends the question before the card is
 * shown, which is the whole point of "Allow in this session": the user answered
 * once, for this session and this action, and is not asked again. The grant
 * short-circuits the *prompt* only — `dispatchToolCall` still re-reads the
 * frames and re-checks the page boundary after this returns, so a granted call
 * is no less fail-closed than a prompted one.
 */
async function authorizeCall(call: ToolCall, prompt: ApprovalPrompt, windowId: number, signal: AbortSignal, tabId?: number): Promise<ApprovalAuthorization> {
  if (coveredBySessionGrant(call, prompt.origins, tabId)) {
    settleOp(call.id, 'running')
    return 'approved'
  }
  settleOp(call.id, 'waiting')
  const authorization = await authorizeToolCall(call, prompt, signal, windowId, call.sessionId, tabId)
  if (authorization === 'approved') settleOp(call.id, 'running')
  return authorization
}

/**
 * The answer for a call whose prompt expired while nobody was looking.
 *
 * The operation never started, so the honest answer is "not approved yet" plus
 * the one action that can fix it: the model asks again, which raises a fresh
 * 60-second prompt in the side panel.
 */
function gatedToolRenewalAnswer(prompt: ApprovalPrompt): ToolAnswer {
  return {
    ok: false,
    error: {
      code: 'timeout',
      message: `The approval prompt for "${prompt.action}" expired before the user answered it. `
        + 'Nothing ran — call the tool again to raise a fresh prompt in the side panel.',
    },
  }
}

/** Window an approval may anchor to when no controlled tab exists yet. */
async function approvalAnchorWindowId(): Promise<number> {
  try {
    const window = await chrome.windows.getLastFocused()
    if (window.id !== undefined) return window.id
  } catch {
    // Fall through to Chrome's own current-window sentinel.
  }
  return chrome.windows.WINDOW_ID_CURRENT
}

/**
 * Consent + open for an unbound session's first navigate.
 *
 * The destination is approved first and the tab is created only after approval,
 * so a denied or unanswered call issues no request at all. Returns undefined
 * when the call is not that case, leaving the bound-tab path to handle it.
 *
 * @param call - the tool call under dispatch.
 * @param authorize - approval bridge supplied by the caller (UI + trust policy).
 * @returns the settled answer when this path handled the call, else undefined.
 */
async function authorizeUnboundNavigate(
  call: ToolCall,
  authorize: (prompt: ApprovalPrompt) => Promise<ApprovalVerdict>,
): Promise<ToolAnswer | undefined> {
  const destination = unboundNavigateDestination(call)
  if (destination === undefined) return undefined
  const sessionId = call.sessionId
  if (sessionId === undefined || sessionId.trim() === '') return undefined
  // A fresh tab is still a binding, so a navigate cannot take the browser away
  // from the session that owns it. Checked before the destination prompt: there
  // is no point approving a URL this call is not allowed to open.
  const holder = tabAffinity.competingBinding(sessionId)
  if (holder !== undefined) return takenBindingAnswer(holder)
  const policyFailure = blockedOriginFailure(destination.href)
  if (policyFailure !== undefined) return policyFailure
  // No session-grant check here on purpose: `browser_navigate` cannot hold one
  // (see SESSION_SCOPABLE_ACTIONS), so this path is always a fresh prompt, and
  // the destination it approves is the destination it opens.
  const prompt = approvalPromptForCall(call, settings.sharePageContent, [])
  if (prompt === undefined) return undefined
  const authorization = await authorize(prompt)
  if (authorization !== 'approved') return approvalFailureAnswer(prompt, authorization)
  const opened = await openBoundTab(sessionId, destination)
  if (!opened) {
    return {
      ok: false,
      error: {
        code: 'no-active-tab',
        message: `Approved navigation to ${destination.href}, but the new tab could not be opened or bound. Retry the call.`,
      },
    }
  }
  return {
    ok: true,
    result: {
      text: `Navigating to ${destination.href} in a new background tab. The new tab has started loading; `
        + 'call browser_snapshot (or browser_wait) to read it once it has rendered. '
        + 'It opened behind the current tab, so the page the user was on keeps focus.',
    },
  }
}

/** 把协商的快照预算下发到受控页（尚未绑定时使用活动页）。 */
async function pushBudgetToControlledTab(negotiated: BridgeCaps): Promise<void> {
  await affinityReady
  const resolution = tabAffinity.resolveTarget()
  const tabId = resolution.kind === 'target'
    ? resolution.tab.tabId
    : resolution.kind === 'initial'
      ? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id
      : undefined
  if (tabId === undefined) return
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_BUDGET',
      budget: { maxItems: negotiated.maxInteractiveItems, maxChars: negotiated.snapshotMaxChars },
    })
  } catch {
    // 页面尚未注入 content script：下一次快照仍用默认预算，可接受。
  }
}

/**
 * A session with no bound tab that asks to navigate gets a brand-new tab
 * (_blank-like: same profile, login state preserved) instead of hijacking
 * whatever page happens to be active — in particular the dsh web chat page.
 * The session is bound to the fresh tab, so later calls operate it even in
 * the background.
 *
 * The tab opens in the background (`active: false`). This is the only call
 * that creates a tab at all — every later navigate reuses the bound one — and
 * creating it active moved the user out of the page they were reading, which
 * is usually the dsh chat driving this session. Nothing about the page needs
 * visibility to be driven: the content script runs in a hidden tab too, and
 * its existing "tab not visible / window not focused" note tells the model
 * when the known background-tab behaviour applies (focus events, screenshot
 * freshness).
 *
 * Consent ordering: the destination is approved BEFORE the tab exists. The
 * earlier shape created the tab first, which meant a denied or unanswered
 * navigate still loaded the URL — a real request the user never authorized.
 */

/** The http(s) destination of an unbound-session navigate, or undefined when this is not that case. */
function unboundNavigateDestination(call: ToolCall): URL | undefined {
  const sessionId = call.sessionId
  // An explicit tab argument is for a bound tab; never let it fall into the
  // unbound-session new-tab path.
  if (call.args?.tab !== undefined) return undefined
  const bound = sessionId === undefined ? undefined : tabAffinity.getSessionTab(sessionId)
  return resolveUnboundNavigateDestination(
    {
      name: call.name,
      ...sessionId === undefined ? {} : { sessionId },
      args: call.args,
      ...bound === undefined ? {} : { boundUrl: bound.url },
    },
    isDshPageUrl,
  )
}

/** Open the destination in a fresh, background tab and bind the session to it. */
async function openBoundTab(sessionId: string, destination: URL): Promise<boolean> {
  const created = await chrome.tabs.create({ url: destination.href, active: false })
  // `create` resolves before the destination commits: binding that snapshot
  // leaves the session pointing at an empty URL, and the next tool call fails
  // with "this page does not support browser operations". Wait for the commit,
  // falling back to the create-time snapshot if the tab is slow or closed.
  const committed = created.id === undefined ? undefined : await waitForTabCommit(created.id)
  const summary = summarizeTab(committed ?? created)
  if (summary === null) return false
  await affinityReady
  if (tabAffinity.hasBinding(sessionId)) {
    // A competing bind landed while this tab was loading; do not leave an
    // unbound orphan behind.
    if (created.id !== undefined) void chrome.tabs.remove(created.id).catch(() => {})
    return true
  }
  if (!tabAffinity.bindNewSession(sessionId, summary)) return true
  cancelLateReconnect(sessionId)
  rememberLastPage(sessionId, summary)
  followReturns.forget(sessionId)
  followCandidates.forget(summary.tabId)
  keepTabAlive(summary.tabId)
  persistTabAffinity()
  broadcastTabAffinity()
  return true
}

/** Read-only activity feed shown in the assistant (operations, not chat). */
const RECENT_OPS_MAX = 30
let recentOps: RecentOp[] = []

/**
 * Tool calls currently waiting for the user's answer, kept apart from the feed.
 *
 * The wait edge is a fact about the call, not about the panel: an op can be
 * cleared or pushed past {@link RECENT_OPS_MAX} while its confirmation card is
 * still up, and the host times its question from this edge. Tracking the state
 * here means a dropped feed entry can never swallow the `waiting: false` that
 * tells the host the wait is over.
 */
const waitingToolCalls = new Set<string>()

/** Operations of the currently focused (bound) session only. */
function activeOps(): RecentOp[] {
  const focused = tabAffinity.focusedSession()
  return focused === null ? [] : recentOps.filter((op) => op.sessionId === focused)
}

/** Whether a single op should reach the UI right now. */
function opVisible(op: RecentOp): boolean {
  const focused = tabAffinity.focusedSession()
  return focused !== null && op.sessionId === focused
}

function recordOpStart(call: ToolCall): void {
  const requestedTab = typeof call.args?.tab === 'number' ? call.args.tab : undefined
  const op: RecentOp = {
    id: call.id,
    name: call.name,
    args: call.args ?? {},
    sessionId: call.sessionId,
    ...(requestedTab === undefined ? {} : { tabId: requestedTab }),
    state: 'running',
    startedAt: Date.now(),
  }
  recentOps = [op, ...recentOps.filter((o) => o.id !== op.id)].slice(0, RECENT_OPS_MAX)
  if (opVisible(op)) sendUiPush({ type: 'push.op', op })
}

/** Attach the resolved target tab to an operation once dispatch knows it. */
function assignOpTab(id: string, tabId: number): void {
  const index = recentOps.findIndex((op) => op.id === id)
  if (index === -1) return
  const current = recentOps[index]!
  if (current.tabId === tabId) return
  const op: RecentOp = { ...current, tabId }
  recentOps = [op, ...recentOps.filter((o) => o.id !== id)].slice(0, RECENT_OPS_MAX)
  if (opVisible(op)) sendUiPush({ type: 'push.op', op })
}

/** Attach what the page resolved for an operation, so the feed can name it. */
function labelOp(id: string, label: string): void {
  const index = recentOps.findIndex((op) => op.id === id)
  if (index === -1) return
  const op = { ...recentOps[index]!, label }
  recentOps = [op, ...recentOps.filter((o) => o.id !== id)].slice(0, RECENT_OPS_MAX)
  if (opVisible(op)) sendUiPush({ type: 'push.op', op })
}

/**
 * Settle one operation, optionally recording that its answer held no content.
 *
 * `noMatch` is only ever consulted for the successful path (see
 * `isEmptyAnswer`), and a settle that does not carry it clears any earlier
 * value, so a state change can never leave a stale mark behind.
 *
 * A settle is also the one place the host can learn that a call is waiting for
 * the user: `waiting` is entered exactly when a confirmation card goes up and
 * left when that card is answered, refused, or expires, so the transition is
 * reported from here (see {@link setToolWaiting}).
 */
function settleOp(id: string, state: RecentOp['state'], noMatch: boolean = false): void {
  const index = recentOps.findIndex((op) => op.id === id)
  if (index === -1) {
    // The op is not in the feed — the panel cleared it, or it aged out while its
    // card was up. The wait edge still belongs to the call, and losing the
    // `false` edge would leave the host asking about a wait that is over.
    setToolWaiting(id, state === 'waiting')
    return
  }
  const op: RecentOp = { ...recentOps[index]!, state, ...(state === 'running' || state === 'waiting' ? {} : { endedAt: Date.now() }) }
  if (noMatch) op.noMatch = true
  else delete op.noMatch
  recentOps = [op, ...recentOps.filter((o) => o.id !== id)].slice(0, RECENT_OPS_MAX)
  setToolWaiting(id, state === 'waiting')
  if (opVisible(op)) sendUiPush({ type: 'push.op', op })
}

/**
 * Drop an operation from the feed entirely, because it never reached the page.
 *
 * A call refused for want of a page (`needsPageChoice`) is a step the host takes
 * over: it picks a page, binds it and runs the call again. Showing the refusal
 * as a failed operation made the panel look like the bridge had just broken —
 * the reported symptom was a red `browser_dom_query` above every "List tabs" /
 * "Bind tab" pair — while the model never saw a failure at all. The feed is the
 * record of what happened *to the page*, and this call never touched one. The
 * refusal still lands in the debug ring, which is where a diagnostic readout
 * looks for it.
 */
function forgetOp(id: string): void {
  const op = recentOps.find((candidate) => candidate.id === id)
  if (op === undefined) return
  const visible = opVisible(op)
  recentOps = recentOps.filter((candidate) => candidate.id !== id)
  if (visible) sendUiPush({ type: 'push.ops', ops: activeOps() })
}

function originOfUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

function hostnameOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.hostname.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/** Refuse an origin the user blocked, whatever operation is about to touch it. */
function blockedOriginFailure(url: string): ToolAnswer | undefined {
  const origin = originOfUrl(url)
  if (origin !== undefined && originMatchesTrusted(origin, settings.blockedOrigins)) {
    return { ok: false, error: { code: 'action-failed', message: `Operations on ${origin} are blocked in Settings (blocked list).` } }
  }
  return undefined
}

function operationGuard(call: ToolCall, tab: { url?: string }): ToolAnswer | undefined {
  if (call.name === 'browser_navigate') {
    const destinationUrl = typeof call.args?.url === 'string' ? call.args.url : ''
    const destinationFailure = blockedOriginFailure(destinationUrl)
    if (destinationFailure !== undefined) return destinationFailure
    // Default policy: stay on the host of the currently bound page. Initial
    // navigation (new-tab binding) and explicit "bind to the page" are the
    // supported ways to switch; same domain with another host (e.g. another
    // environment) counts as different.
    if (!settings.allowCrossDomainNavigation) {
      const currentHost = hostnameOf(tab.url ?? '')
      const destinationHost = hostnameOf(destinationUrl)
      if (currentHost !== undefined && destinationHost !== undefined && currentHost !== destinationHost) {
        return {
          ok: false,
          error: { code: 'action-failed', message: 'Navigation to a different host is blocked by default (the agent may only navigate within the host of the currently bound page). '
            + 'Switch pages with initial navigation or "bind to the page", or enable "Allow cross-domain navigation" in the extension options.' },
        }
      }
    }
    return undefined
  }
  // Reads and actions on the current controlled page.
  const blockedBySettings = blockedOriginFailure(tab.url ?? '')
  if (blockedBySettings !== undefined) return blockedBySettings
  return undefined
}

/** One-shot extension -> host internal RPC calls (options buttons etc.). */
const pendingBridgeRpcs = new Map<string, {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}>()

/**
 * Tell the host which language the user reads.
 *
 * Two of the host's own prompts are shown to the human (the page-choice question
 * and the "is a prompt waiting for you?" nudge), and the host cannot read this
 * extension's settings. It accepts this rpc method and keeps the value for the
 * life of the connection; an older host refuses the method, which is why nothing
 * waits for the answer — the plugin keeps its English wording in that case.
 *
 * Sent once per connection (from the handshake) and again on every settings
 * save, so a language change reaches the host without a reconnect.
 */
function reportUiLanguage(): void {
  const socket = bridge
  if (socket === null) return
  socket.send({
    t: 'rpc',
    id: crypto.randomUUID(),
    method: BRIDGE_UI_LANGUAGE_METHOD,
    payload: { language: getUiLocale() },
  })
}

/** What the last successfully sent bindings report described; see `reportBindings`. */
let reportedBindingsKey: string | null = null

/**
 * Tell the host which sessions hold a controlled tab.
 *
 * The dsh Web GUI marks the session that owns the browser, and only the
 * extension knows the table: a binding is created and released here (a bind
 * call, the panel's Unbind, a closed or replaced tab), and the host learns
 * about it through tool calls alone, which cannot report the releases.
 *
 * Sent once per connection and again whenever the table changes. Two guards
 * make that safe:
 *
 * - Only an authenticated connection may carry the report. A frame sent while
 *   the socket is open but `hello.ok` has not arrived is refused by the host
 *   (`1008 hello first`), and affinity broadcasts do fire in that window — a
 *   worker start restores bindings while the handshake is still in flight.
 * - An unchanged table is skipped, so an ordinary tab switch (which bumps the
 *   controller's revision for the panel's own benefit) sends nothing. The key
 *   is the reported table itself, not the revision, for exactly that reason.
 *
 * Fire-and-forget: a host older than this method refuses it with
 * `method-not-allowed`, and the report is not worth a reconnect — such a host
 * simply shows no indicator. The payload carries ids and tab titles only; page
 * URLs and contents stay here.
 *
 * @param force - report even when the table is unchanged (fresh handshake).
 */
function reportBindings(force = false): void {
  const socket = bridge
  // `connected` is emitted only after hello.ok, so this is the authenticated
  // boundary; `send` alone would also accept a socket still in its handshake.
  if (socket === null || socket.state !== 'connected') return
  const focusedSessionId = tabAffinity.focusedSession()
  const bindings: Array<{ sessionId: string; tabId: number; windowId: number; title: string; current: boolean }> = []
  for (const sessionId of Object.keys(tabAffinity.sessionMap())) {
    const currentTab = tabAffinity.getSessionTab(sessionId)
    for (const tab of tabAffinity.tabsForSession(sessionId)) {
      bindings.push({
        sessionId,
        tabId: tab.tabId,
        windowId: tab.windowId,
        title: tab.title,
        current: currentTab?.tabId === tab.tabId,
      })
    }
  }
  const key = JSON.stringify({ focusedSessionId, bindings })
  if (!force && key === reportedBindingsKey) return
  const sent = socket.send({
    t: 'rpc',
    id: crypto.randomUUID(),
    method: BRIDGE_BINDINGS_METHOD,
    payload: {
      revision: tabAffinity.snapshot().revision,
      focusedSessionId,
      bindings,
    },
  })
  // Only a frame that actually left the worker counts as reported; a send that
  // failed on a closing socket must not suppress the next attempt.
  if (sent) reportedBindingsKey = key
}

/**
 * Record a call's wait state and tell the host when it changes.
 *
 * Kept apart from the op feed on purpose: the feed is a push surface that the
 * user can clear and that keeps only {@link RECENT_OPS_MAX} entries, while the
 * host's question is timed from these edges. Both edges must arrive even for a
 * call whose feed entry is already gone — a lost `false` edge leaves the host
 * waiting on a card that has been answered.
 *
 * @param id - the tool call's own id, the one the host minted in `tool.call`.
 * @param waiting - true while a confirmation card is up, false otherwise.
 */
function setToolWaiting(id: string, waiting: boolean): void {
  if (waitingToolCalls.has(id) === waiting) return
  if (waiting) waitingToolCalls.add(id)
  else waitingToolCalls.delete(id)
  reportToolWaiting(id, waiting)
}

/**
 * Tell the host that a call is (or is no longer) waiting for the user's answer.
 *
 * The host cannot see the approval card — it lives in this extension's own UI —
 * so on its own it can only time how long a call has been silent, which also
 * fires for an action that is merely slow. This report is what lets it ask about
 * the confirmation itself, and only while that confirmation is up.
 *
 * Fire-and-forget, like the language report: a host older than this method
 * refuses it, and its own time-based question is what runs then. That is also
 * why the capability is declared in `hello` (`caps.waitingReport`), so the host
 * can tell "cannot report" from "not waiting".
 *
 * @param id - the tool call's own id, the one the host minted in `tool.call`.
 * @param waiting - true when the card goes up, false when it is answered,
 *   refused, or expires.
 */
function reportToolWaiting(id: string, waiting: boolean): void {
  const socket = bridge
  if (socket === null) return
  socket.send({
    t: 'rpc',
    id: crypto.randomUUID(),
    method: BRIDGE_TOOL_WAITING_METHOD,
    payload: { id, waiting },
  })
}

function bridgeRpc(method: string, payload: unknown): Promise<unknown> {
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const socket = bridge
    if (socket === null) { reject(new Error('Bridge is not connected')); return }
    pendingBridgeRpcs.set(id, { resolve, reject })
    socket.send({ t: 'rpc', id, method, payload })
    setTimeout(() => {
      const pending = pendingBridgeRpcs.get(id)
      if (pending !== undefined) {
        pendingBridgeRpcs.delete(id)
        pending.reject(new Error(`Bridge RPC ${method} timed out`))
      }
    }, 15_000)
  })
}

function settleBridgeRpc(id: string, ok: boolean, result: unknown): void {
  const pending = pendingBridgeRpcs.get(id)
  if (pending === undefined) return
  pendingBridgeRpcs.delete(id)
  if (ok) pending.resolve(result)
  else pending.reject(new Error(bridgeRpcFailureText(result)))
}

/**
 * The reason out of an `rpc.result` failure payload.
 *
 * The host sends `{ code, message }`, and `String()` on that object produced
 * "[object Object]" — a failure every caller could only report as unreadable.
 * Unknown shapes still fall back to their string form rather than throwing.
 *
 * @param result - the frame's error payload.
 * @returns text a caller can show.
 */
function bridgeRpcFailureText(result: unknown): string {
  if (result instanceof Error) return result.message
  if (typeof result === 'object' && result !== null) {
    const { code, message } = result as { code?: unknown; message?: unknown }
    if (typeof message === 'string' && message !== '') {
      return typeof code === 'string' && code !== '' ? `${code}: ${message}` : message
    }
  }
  return String(result)
}

/**
 * Fail every internal RPC still waiting on the socket.
 *
 * Without this, a dropped connection left callers waiting out the 15-second
 * timer and then reporting a *timeout* — a wrong reason for what actually
 * happened, and 15 seconds of a button doing nothing.
 */
function settlePendingBridgeRpcs(reason: string): void {
  if (pendingBridgeRpcs.size === 0) return
  const waiting = [...pendingBridgeRpcs.values()]
  pendingBridgeRpcs.clear()
  for (const pending of waiting) pending.reject(new Error(reason))
}

/** Tools the background answers itself (no page content script involved). */
const VIRTUAL_TOOL_NAMES = new Set(['browser_list_tabs', 'browser_bind_tab'])

/** Chrome-internal or otherwise unbindable pages never enter the list. */
function isBindableTabUrl(url: string | undefined): boolean {
  return url !== undefined && /^https?:/i.test(url) && !isDshPageUrl(url)
}

/**
 * Whether a URL is definitely a page no other extension may operate.
 *
 * Stricter than {@link isBindableTabUrl} in one direction, looser in the other:
 * an empty URL or `about:blank` is *not* judged here, because a tab that has
 * not committed its first document yet (a fresh `browser_navigate` target)
 * reads exactly that way and must not be refused.
 */
function isClearlyUnoperablePage(url: string | undefined): boolean {
  if (url === undefined || url === '') return false
  if (/^https?:/i.test(url)) return false
  if (/^about:blank$/i.test(url)) return false
  return true
}

/**
 * Consent for a background-answered call runs through the same gate as a page
 * action: trust (session or persistent) short-circuits it, and a decision,
 * denial, timeout, or missing panel settles with the standard answer.
 *
 * @returns undefined when the call may proceed, else the settled answer.
 */
async function virtualToolGate(call: ToolCall, controller: AbortController): Promise<ToolAnswer | undefined> {
  // The prompt comes first now: the session grant is keyed by the site it names,
  // so the card's origins are part of the lookup.
  const prompt = approvalPromptForCall(call, settings.sharePageContent, [])
  if (coveredBySessionGrant(call, prompt?.origins ?? [])) return undefined
  if (prompt === undefined) return undefined
  settleOp(call.id, 'waiting')
  const authorization = await authorizeToolCall(call, prompt, controller.signal, await approvalAnchorWindowId(), call.sessionId)
  if (authorization === 'approved') {
    settleOp(call.id, 'running')
    return undefined
  }
  // `renew` is not a refusal: the prompt expired, so tell the model to ask again.
  if (authorization === 'renew') {
    return gatedToolRenewalAnswer(prompt)
  }
  return approvalFailureAnswer(prompt, authorization)
}

/**
 * Answer a virtual tool call. browser_list_tabs returns the open web tabs as
 * stable "ID=<n> | <title> | <url>" lines for the model to present through
 * ask_user_question; browser_bind_tab binds this session to the chosen tab
 * and broadcasts the affinity change so the assistant refreshes.
 */
async function handleVirtualTool(call: ToolCall, signal: AbortSignal): Promise<ToolAnswer> {
  if (call.name === 'browser_list_tabs') {
    const tabs = await chrome.tabs.query({})
    const lines: string[] = []
    for (const tab of tabs) {
      if (tab.id === undefined || !isBindableTabUrl(tab.url)) continue
      // The line format is a contract with the host: `parseBindableTabs` reads
      // exactly `ID=<n> | <title> | <url>` back. Anything appended here — even a
      // useful note like a failed load — makes the host drop the whole entry,
      // so the failed page would vanish from the binding question instead of
      // being explained. That reason travels in the bind answer instead.
      lines.push(formatBindableTab({ id: tab.id, title: tab.title ?? '', url: tab.url ?? '' }))
      if (lines.length >= MAX_BINDABLE_TABS) break
    }
    if (signal.aborted) return { ok: false, error: { code: 'bridge-closed', message: 'Tool call was cancelled' } }
    const text = lines.length === 0
      ? 'No bindable web tabs are open (open a page first).'
      : lines.join('\n')
    return { ok: true, result: { text } }
  }
  if (call.name === 'browser_bind_tab') {
    const sessionId = call.sessionId
    if (sessionId === undefined || sessionId.trim() === '') {
      return { ok: false, error: { code: 'action-failed', message: 'No session is attached to this call' } }
    }
    // Binding is how a session takes the browser, so it is the one call that
    // has to lose when another session already owns the controlled tab. Failing
    // here — rather than rebinding — is what keeps it to one session at a time.
    const holder = tabAffinity.competingBinding(sessionId)
    if (holder !== undefined) return takenBindingAnswer(holder)
    const rawId = (call.args as { tabId?: unknown }).tabId
    if (typeof rawId !== 'number' || !Number.isInteger(rawId) || rawId < 0) {
      return { ok: false, error: { code: 'bad-args', message: 'tabId must be a tab ID from browser_list_tabs' } }
    }
    const tab = await chrome.tabs.get(rawId)
    const summary = summarizeTab(tab)
    if (summary === null || !isBindableTabUrl(summary.url)) {
      return { ok: false, error: { code: 'no-active-tab', message: 'That tab is not a bindable web page' } }
    }
    const policyBlocked = blockedOriginFailure(summary.url)
    if (policyBlocked !== undefined) return policyBlocked
    await affinityReady
    if (signal.aborted) return { ok: false, error: { code: 'bridge-closed', message: 'Tool call was cancelled' } }
    const additional = (call.args as { additional?: unknown }).additional === true
    if (additional) {
      // The user explicitly asked for an extra tab. Keep the existing binding
      // and its grants/approvals intact; the new tab becomes the current one.
      const added = tabAffinity.addSessionTab(sessionId, summary)
      if (added === 'full') {
        return {
          ok: false,
          error: {
            code: 'tab-limit',
            message: `This session already holds the maximum of ${tabAffinity.maxTabs()} tabs. Unbind one from the dsh browser panel before adding another.`,
          },
        }
      }
      rememberLastPage(sessionId, summary)
      followCandidates.forget(summary.tabId)
      keepTabAlive(summary.tabId)
      persistTabAffinity()
      broadcastTabAffinity()
      assignOpTab(call.id, summary.tabId)
      labelOp(call.id, summary.url)
      const tabs = tabAffinity.tabsForSession(sessionId)
      const failure = recordedNavigationFailure(summary.tabId)
      if (failure !== undefined) {
        return {
          ok: true,
          result: {
            text: `Bound session to tab ${summary.tabId}: ${summary.title} — but that page failed to load (${failure.error}), so no browser tool can operate it. `
              + `Bound tabs: ${boundTabsSummary(tabs)}.`,
          },
        }
      }
      return {
        ok: true,
        result: {
          text: `Bound session to tab ${summary.tabId}: ${summary.title} (current). Bound tabs: ${boundTabsSummary(tabs)}. Pass the desired tab id as the "tab" argument on page tools.`,
        },
      }
    }
    // The session is being pointed at another tab: its grants named the old one.
    for (const old of tabAffinity.tabsForSession(sessionId)) abortCallsOnTab(old.tabId)
    followReturns.forget(sessionId)
    forgetSession(sessionId, 'rebind')
    resetTabSnapshot(summary.tabId)
    cancelLateReconnect(sessionId)
    tabAffinity.bindNewSession(sessionId, summary)
    rememberLastPage(sessionId, summary)
    followCandidates.forget(summary.tabId)
    keepTabAlive(summary.tabId)
    persistTabAffinity()
    broadcastTabAffinity()
    assignOpTab(call.id, summary.tabId)
    // The feed names the page, not just the number: "bound tab 42" tells a user nothing about
    // which page the session now operates, and the URL is what makes a wrong pick obvious.
    // The URL alone, not `42 — <url>`: the row truncates at 48 characters, and the id spent
    // twelve of them on a number the user never asked about. Hovering the row shows it all.
    labelOp(call.id, summary.url)
    // A bound page that never loaded is not usable by any subsequent call. Say
    // that in the answer that made it the target — the alternative is a model
    // that walks into "no content script" and reads it as a protected page.
    const failure = recordedNavigationFailure(summary.tabId)
    if (failure !== undefined) {
      return {
        ok: true,
        result: {
          text: `Bound session to tab ${summary.tabId}: ${summary.title} — but that page failed to load (${failure.error}), so no browser tool can operate it. `
            + 'Call browser_bind_interactive and bind another page, or ask the user to Unbind this tab so browser_navigate can open an address that works.',
        },
      }
    }
    return { ok: true, result: { text: `Bound session to tab ${summary.tabId}: ${summary.title}` } }
  }
  return { ok: false, error: { code: 'action-failed', message: `Unknown virtual tool ${call.name}` } }
}

/** Route one tool.call frame to the user-approved controlled tab. */
/**
 * Keep one refusal in the diagnostic ring.
 *
 * The tool result is gone as soon as the conversation moves on, and the machine
 * that hit the failure is usually not the one reading it — this is the trace
 * that survives both.
 */
function recordToolFailure(call: ToolCall, answer: ToolAnswer): void {
  if (answer.ok || answer.error === undefined) return
  recordDebugEvent('tool-error', `${call.name}: ${answer.error.message}`)
}

/**
 * Lead an answer with the "this session moved" line, when one is queued.
 *
 * The move happens between calls, inside a Chrome event; a call that ran on the
 * new page must not read like an answer about the old one. Only a successful
 * answer consumes the notice — a refusal never ran on a page, so the line is
 * still owed to the next real answer.
 *
 * @param answer - the answer the extension produced.
 * @param sessionId - the session the call belongs to, when it has one.
 * @returns the same answer, with the notice in front of its text.
 */
function withFollowNotice(answer: ToolAnswer, sessionId: string | undefined): ToolAnswer {
  if (!answer.ok) return answer
  const notice = takeFollowNotice(sessionId)
  if (notice === undefined) return answer
  const result = answer.result
  if (typeof result === 'string') return { ok: true, result: `${notice}\n${result}` }
  if (typeof result === 'object' && result !== null) {
    const text = (result as { text?: unknown }).text
    if (typeof text === 'string') {
      return { ok: true, result: { ...(result as Record<string, unknown>), text: `${notice}\n${text}` } }
    }
  }
  return answer
}

function routeToolCall(call: ToolCall): void {
  if (bridge === null) return
  // Answered here, ahead of the op feed and of every gate: this readout is what
  // someone runs *because* the debugging tools fail, so it may not depend on a
  // bound tab, an approval, or a live debugging session.
  if (call.name === 'browser_debug_log') {
    void readDebugEvents().then((events) => {
      bridge?.send({ t: 'tool.result', id: call.id, ok: true, result: { text: renderDebugEvents(events) } })
    }, (error: unknown) => {
      bridge?.send({
        t: 'tool.result',
        id: call.id,
        ok: false,
        error: { code: 'action-failed', message: error instanceof Error ? error.message : String(error) },
      })
    })
    return
  }
  activeToolCalls.get(call.id)?.abort()
  const controller = new AbortController()
  activeToolCalls.set(call.id, controller)
  const expiryTimer = call.expiresAt === undefined
    ? undefined
    : setTimeout(() => {
        console.warn('[dsh-browser] tool call expired before approval:', call.id, call.name)
        controller.abort()
      }, Math.max(0, call.expiresAt - Date.now()))
  const budget = caps === null
    ? undefined
    : { maxItems: caps.maxInteractiveItems, maxChars: caps.snapshotMaxChars }
  recordOpStart(call)
  if (VIRTUAL_TOOL_NAMES.has(call.name)) {
    void (async () => {
      let answer: ToolAnswer
      try {
        // A virtual action can still need consent; trust short-circuits it
        // exactly as it does for a page action.
        answer = await virtualToolGate(call, controller) ?? await handleVirtualTool(call, controller.signal)
      } catch (error: unknown) {
        answer = { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } }
      }
      if (controller.signal.aborted) {
        if (activeToolCalls.get(call.id) === controller) {
          settleOp(call.id, 'cancelled')
          bridge?.send({ t: 'tool.result', id: call.id, ok: false, error: { code: 'action-failed', message: 'Tool call was cancelled' } })
        }
        return
      }
      const socket = bridge
      if (socket === null) return
      recordToolFailure(call, answer)
      if (answer.ok) {
        settleOp(call.id, 'done', isEmptyAnswer(call.name, answer.result, call.args))
        socket.send({ t: 'tool.result', id: call.id, ok: true, result: answer.result })
      } else {
        settleOp(call.id, 'error')
        socket.send({ t: 'tool.result', id: call.id, ok: false, error: answer.error! })
      }
    })().finally(() => {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer)
      if (activeToolCalls.get(call.id) === controller) activeToolCalls.delete(call.id)
    })
    return
  }
  const rawTab = call.args?.tab
  const requestedTabId = typeof rawTab === 'number' && Number.isInteger(rawTab) && rawTab >= 0 ? rawTab : undefined
  const tabArgError: ToolAnswer | undefined = rawTab !== undefined && requestedTabId === undefined
    ? { ok: false, error: { code: 'bad-args', message: 'tab must be a non-negative integer tab id of a tab bound to this session.' } }
    : undefined
  void Promise.resolve()
    // Consent comes before any request leaves the browser: an unapproved
    // first navigate must not load its destination.
    .then(() => authorizeUnboundNavigate(call, async (prompt): Promise<ApprovalVerdict> => {
      settleOp(call.id, 'waiting')
      // A navigate is never renewable, so nothing here has to be asked twice.
      const authorization = await authorizeToolCall(call, prompt, controller.signal, await approvalAnchorWindowId(), call.sessionId)
      if (authorization === 'approved') {
        settleOp(call.id, 'running')
        return 'approved'
      }
      return authorization === 'renew' ? 'timed-out' : authorization
    }))
    .then((early) => early ?? tabArgError ?? debugToolRefusal(call.name, settings.allowExtensionDebug) ?? resolveToolTab(call.sessionId, requestedTabId))
    .then((target) => {
      if ('ok' in target) return target
      // Remember which page this call runs against, so a rebinding can
      // withdraw it while it is in flight.
      if (target.id !== undefined) {
        callTargets.set(call.id, target.id)
        assignOpTab(call.id, target.id)
      }
      return operationGuard(call, target as { url?: string }) ?? dispatchToolCall(
        call,
        settings.sharePageContent,
        budget,
        (prompt) => authorizeCall(call, prompt, target.windowId, controller.signal, target.id),
        controller.signal,
        target,
        () => target.id !== undefined && tabAffinity.allowsTarget(target.id, call.sessionId),
      )
    }).then(async (answer) => {
      // A tab can close between the target lookup and the content-script
      // delivery: `tabs.get` succeeded, so this is not the affinity "lost"
      // path, and the call fails with "the content script could not be loaded"
      // even though the tab is gone. The capture flow closes its page under
      // exactly that timing. Reconnect to the page the workflow returned to and
      // tell the model to retry, instead of leaving the user to rebind by hand.
      if (answer.ok || call.sessionId === undefined) return answer
      if (answer.error?.code !== 'content-unavailable'
        || !answer.error.message.startsWith('The content script could not be loaded')) return answer
      const targetTabId = callTargets.get(call.id)
      const held = tabAffinity.getSessionTab(call.sessionId)
      const target = targetTabId === undefined ? undefined : tabAffinity.tabsForSession(call.sessionId).find((tab) => tab.tabId === targetTabId)
      if (target === undefined && held === undefined) return answer
      const goneTab = target ?? held!
      const alive = await chrome.tabs.get(goneTab.tabId).then(() => true, () => false)
      if (alive) return answer
      // The tab is gone but the binding still names it: prune first, or the
      // reconnect below would see the session as already bound.
      const affected = tabAffinity.sessionIdsForTab(goneTab.tabId)
      if (tabAffinity.removeTab(goneTab.tabId)) {
        for (const sid of affected) forgetTab(sid, goneTab.tabId, 'closed')
        persistTabAffinity()
        broadcastTabAffinity()
      }
      if (tabAffinity.hasBinding(call.sessionId)) {
        const closed: ToolAnswer = {
          ok: false,
          error: {
            code: 'content-unavailable',
            message: `Tab ${goneTab.tabId} was closed while the call was in flight. Still bound: ${boundTabsSummary(tabAffinity.tabsForSession(call.sessionId))}; retry naming the tab you want.`,
          },
        }
        return closed
      }
      if (!(await reconnectLastPage(call.sessionId, RECONNECT_WAIT_MS))) {
        scheduleLateReconnect(call.sessionId)
        return affinityFailureAnswer('retrying')
      }
      const rebound = tabAffinity.getSessionTab(call.sessionId)
      if (rebound === undefined) return answer
      const moved: ToolAnswer = {
        ok: false,
        error: {
          code: 'content-unavailable',
          message: `The page this call ran on was closed while the call was in flight. This session is now bound to tab ${rebound.tabId} — ${rebound.url}; retry the call.`,
        },
      }
      return moved
    }).then(
    (answer) => {
      if (controller.signal.aborted) {
        if (activeToolCalls.get(call.id) === controller) {
          settleOp(call.id, 'cancelled')
          bridge?.send({
            t: 'tool.result',
            id: call.id,
            ok: false,
            error: { code: 'action-failed', message: 'Tool call was cancelled' },
          })
        }
        return
      }
      const socket = bridge
      if (socket === null) return
      answer = withTabContext(withFollowNotice(answer, call.sessionId), call.sessionId, callTargets.get(call.id))
      recordToolFailure(call, answer)
      if (answer.ok) {
        if (typeof answer.result === 'object' && answer.result !== null) {
          const label = (answer.result as { label?: unknown }).label
          if (typeof label === 'string' && label.trim() !== '') labelOp(call.id, label)
        }
        settleOp(call.id, 'done', isEmptyAnswer(call.name, answer.result, call.args))
        socket.send({ t: 'tool.result', id: call.id, ok: true, result: answer.result })
      } else if (answer.error?.needsPageChoice === true) {
        // The host resolves this one itself — it lists the open pages, binds
        // one and runs the call again — so the feed shows those steps and not
        // this refusal, which never reached a page.
        forgetOp(call.id)
        socket.send({ t: 'tool.result', id: call.id, ok: false, error: answer.error })
      } else {
        settleOp(call.id, 'error')
        socket.send({ t: 'tool.result', id: call.id, ok: false, error: answer.error! })
      }
    },
    (error: unknown) => {
      if (controller.signal.aborted) {
        if (activeToolCalls.get(call.id) === controller) {
          settleOp(call.id, 'cancelled')
          bridge?.send({
            t: 'tool.result',
            id: call.id,
            ok: false,
            error: { code: 'action-failed', message: 'Tool call was cancelled' },
          })
        }
        return
      }
      settleOp(call.id, 'error')
      recordDebugEvent('tool-error', `${call.name}: ${error instanceof Error ? error.message : String(error)}`)
      bridge?.send({
        t: 'tool.result',
        id: call.id,
        ok: false,
        error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
      })
    },
  ).finally(() => {
    if (expiryTimer !== undefined) clearTimeout(expiryTimer)
    callTargets.delete(call.id)
    if (activeToolCalls.get(call.id) === controller) activeToolCalls.delete(call.id)
  })
}

function cancelToolCall(id: string): void {
  console.warn('[dsh-browser] host cancelled tool call:', id)
  activeToolCalls.get(id)?.abort()
}

function cancelAllToolCalls(): void {
  for (const controller of activeToolCalls.values()) controller.abort()
  activeToolCalls.clear()
}

/** (Re)start the bridge with the current settings. 零配置：地址留空时自动探测；回环连接无需 token。 */
async function startBridge(): Promise<void> {
  let url = settings.bridgeUrl
  if (url.trim() === '') {
    const discovered = await discoverBridge()
    if (discovered === undefined) return
    url = discovered
  }
  // 手动填的地址常只有主机部分（如 ws://127.0.0.1:3080）；桥接路径是协议
  // 常量，缺省时自动补全，避免连到根路径失败。
  try {
    const parsed = new URL(url)
    if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = BRIDGE_PATH
    url = parsed.toString()
    const origin = new URL(url)
    bridgeOrigin = `${origin.protocol === 'wss:' ? 'https:' : 'http:'}//${origin.host}`
    bridgeHostPort = normalizedHostPort(new URL(bridgeOrigin))
  } catch {
    // 非法 URL 原样交给 WebSocket 构造函数报错。
  }
  if (bridge === null) {
    // What the UI was last told. `onStateChange` fires on every emit, including
    // the ones a restart produces on its way back up; acting on each one logged
    // a reconnect storm and threw away in-flight work for no reason.
    let reportedState: BridgeState | 'initial' = 'initial'
    const client = new BridgeClient({
      onStateChange: (state) => {
        if (state !== reportedState) {
          if (state === 'connected') {
            console.info('[dsh-browser] bridge state', reportedState, '-> connected')
          } else if (state !== 'connecting') {
            // `connecting` is the ordinary first step of every attempt, including
            // a restart's; only a state the user would notice is worth a warning.
            console.warn(`[dsh-browser] bridge state ${state} -> cancelling in-flight tool calls`)
            cancelAllToolCalls()
            settlePendingBridgeRpcs(`Bridge RPC failed: the bridge is ${state}.`)
          }
          reportedState = state
        }
        broadcastStatus()
      },
      onFrame: (frame) => {
        if (frame.t === 'tool.call') routeToolCall(frame)
        else if (frame.t === 'tool.cancel') cancelToolCall(frame.id)
        else if (frame.t === 'rpc.result') settleBridgeRpc(frame.id, frame.ok, frame.ok ? frame.result : frame.error)
      },
      onHelloOk: (negotiated) => {
        caps = negotiated
        // Every connection starts the host from nothing, so the language is
        // reported once per handshake rather than once per worker.
        reportUiLanguage()
        broadcastStatus()
        // One full bindings table per connection. The table is restored from
        // session storage asynchronously, so the first report waits for it;
        // otherwise the host would be told "nothing bound" and only corrected
        // on the next change.
        void affinityReady.then(() => reportBindings(true))
        void pushBudgetToControlledTab(negotiated)
      },
      onNotice: (notice) => {
        handshakeNotice = notice
        broadcastStatus()
      },
    },
    probeBridge,
    // Read at handshake time, so flipping the setting reaches the host on the
    // reconnect the settings handler triggers.
    () => settings.allowExtensionDebug)
    bridge = client
  }
  bridge.start(url, settings.token)
}

// ---- UI messages (status side panel / options / action popup) ----

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (typeof message !== 'object' || message === null) return
  // Every request below is privileged: `settings.set` can repoint the bridge and
  // rewrite the token, and `approval.response` is the user's consent. Only this
  // extension's own pages may send them — a content script runs in a page's
  // origin and must never be able to answer an approval or widen a setting.
  if (!isExtensionPageSender(sender, `chrome-extension://${chrome.runtime.id}/`)) return
  const request = message as { type?: unknown }
  switch (request.type) {
    case 'ui.state':
      sendResponse(uiState())
      return
    case 'settings.get':
      sendResponse(settings)
      return
    case 'settings.set': {
      const patch = (message as { patch?: unknown }).patch
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return
      void settingsReady.then(async () => {
        const previousConnection = {
          bridgeUrl: settings.bridgeUrl,
          token: settings.token,
          allowExtensionDebug: settings.allowExtensionDebug,
        }
        const next = await persistSettings(patch as Partial<Settings>)
        const connectionChanged = settings.bridgeUrl !== previousConnection.bridgeUrl
          || settings.token !== previousConnection.token
          // The capability travels in `hello`, so a flip needs a fresh handshake.
          || settings.allowExtensionDebug !== previousConnection.allowExtensionDebug
        if (connectionChanged) restartBridge()
        // Turning debugging off must release the eager sessions it allowed.
        queueDevtoolsPriming()
        sendResponse(next)
      }, (error: unknown) => {
        // A save that cannot complete must still answer, or the settings page
        // waits on a port that will never close cleanly.
        console.warn('[dsh-browser] settings save failed', error)
        sendResponse(settings)
      })
      return true
    }
    case 'approval.response': {
      const approval = message as { id?: unknown; decision?: unknown }
      if (typeof approval.id === 'string' && isApprovalDecision(approval.decision)) {
        approvals.respond(approval.id, approval.decision)
      }
      sendResponse({ accepted: true })
      return
    }
    case 'ops.clear':
      recentOps = []
      sendUiPush({ type: 'push.ops', ops: [] })
      sendUiPush({ type: 'push.ops-cleared' })
      sendResponse({ accepted: true })
      return
    case 'debug.log':
      // The panel's Log button: the same ring `browser_status` reads, clipped so
      // a paste stays readable. Answered from memory plus storage.session, so it
      // works with nothing bound and with the debugging tools broken — which is
      // exactly when someone presses it.
      void recentDebugEventsText(PANEL_LOG_EVENTS).then(
        (log) => sendResponse({ log }),
        () => sendResponse({ log: '' }),
      )
      return true
    case 'session.unbind': {
      const sessionId = tabAffinity.focusedSession()
      if (sessionId !== null && tabAffinity.unbindSession(sessionId)) {
        followCandidates.forgetSession(sessionId)
        followReturns.forget(sessionId)
        cancelLateReconnect(sessionId)
        pageTrail.delete(sessionId)
        forgetSession(sessionId, 'unbound')
        persistTabAffinity()
        broadcastTabAffinity()
        sendResponse({ accepted: true })
      } else {
        sendResponse({ accepted: false })
      }
      return
    }
    case 'update-command':
      // The panel's Update button: ask the host for this install's command and
      // pass it through. Nothing is run here — the command only ever reaches the
      // user's clipboard, and every failure is answered as `error` so the panel
      // cannot mistake it for a copied command.
      void fetchUpdateCommand(bridgeRpc).then((answer) => { sendResponse(answer) })
      return true
    case 'reconnect': {
      // The answer depends on work that can fail; the UI must hear about that
      // failure instead of waiting for a port that will never answer.
      void settingsReady.then(() => startBridge()).then(
        () => sendResponse({ accepted: true }),
        (error: unknown) => {
          console.warn('[dsh-browser] reconnect failed', error)
          sendResponse({ accepted: false })
        },
      )
      return true
    }
    case 'open-options':
      void chrome.runtime.openOptionsPage().catch(() => {})
      sendResponse({ accepted: true })
      return
    default:
      return
  }
})

/** Drop a healthy socket authenticated with stale connection settings and reconnect. */
function restartBridge(): void {
  bridge?.stop()
  bridge = null
  caps = null
  cancelAllToolCalls()
  // A deliberate reconnect also invalidates anything waiting on the old socket.
  settlePendingBridgeRpcs('Bridge RPC failed: the connection was restarted.')
  broadcastStatus()
  void startBridge()
}

// ---- Notifications ----

/**
 * Bring the approval surface forward from a notification click.
 *
 * A notification click is an extension user gesture, and `chrome.sidePanel.open`
 * only works on that synchronous stack: any `await` or `.then` before it drops
 * the gesture and Chrome rejects the call. So the panel is opened first, and
 * focusing the window — which needs no gesture — follows as the fallback.
 */
function revealApprovalSurface(windowId: number | undefined): void {
  if (windowId !== undefined && settings.statusMode === 'panel') {
    void chrome.sidePanel.open({ windowId })
      .then(() => chrome.windows.update(windowId, { focused: true }))
      .catch(() => {
        void Promise.resolve(chrome.windows.update(windowId, { focused: true })).catch(() => {})
      })
    return
  }
  if (windowId !== undefined) {
    openStatusSurface(windowId)
    return
  }
  // No window on record: an approval that predates this worker. The click is
  // still a gesture, so the ask keeps working — it just costs one round trip.
  void chrome.windows.getLastFocused().then((win) => {
    if (win.id === undefined) return
    revealApprovalSurface(win.id)
  }).catch(() => {})
}

chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId.startsWith(APPROVAL_NOTIFICATION_PREFIX)) return
  const id = notificationId.slice(APPROVAL_NOTIFICATION_PREFIX.length)
  // An expired approval left the pending map; its window travelled with the note.
  const windowId = approvals.windowId(id) ?? expiredApprovalNotifications.get(id)
  expiredApprovalNotifications.delete(id)
  clearApprovalNotification(id)
  revealApprovalSurface(windowId)
})

// ---- Page load failures ----

/**
 * Track failed top-frame loads.
 *
 * A failed page is Chrome's error document under the address that was
 * requested: `tab.url` still looks like an ordinary https page, so the only
 * place that knows the tab cannot be operated is here. Nothing is persisted —
 * the record describes the current document, not history.
 */
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  recordNavigationFailure(details.tabId, details.frameId, details.url, details.error)
})
chrome.webNavigation.onCommitted.addListener((details) => {
  clearNavigationFailure(details.tabId)
})
chrome.tabs.onRemoved.addListener((tabId) => { clearNavigationFailure(tabId) })

// ---- Tab affinity ----

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  void affinityReady.then(() => {
    const activationRevision = focusedWindow.acceptActivation(windowId)
    if (activationRevision === null) return
    // Mark the switch before awaiting metadata so an already-running trusted
    // action cannot slip through the handoff boundary.
    observeActiveSummary({ tabId, windowId, title: '', url: '' })
    return chrome.tabs.get(tabId).then((tab) => {
      if (focusedWindow.isCurrent(activationRevision)) observeActiveTab(tab)
    }).catch(() => {})
  })
})

chrome.tabs.onCreated.addListener((tab) => {
  void affinityReady.then(() => {
    const tabId = tab.id
    if (tabId === undefined) return
    const sessionId = tabAffinity.focusedSession()
    if (sessionId === null || !tabAffinity.hasBinding(sessionId)) return
    // The URL is often still pending here; the update event below retries.
    followCandidates.note(tabId, sessionId)
    maybeFollowTab(tab)
  })
})

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  void affinityReady.then(() => {
    maybeFollowTab(tab)
    if (!tabAffinity.tracks(tabId)) return
    const summary = summarizeTab(tab)
    if (summary !== null && tabAffinity.observeTab(summary)) broadcastTabAffinity()
  })
})

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  void affinityReady.then(() => {
    const affectedSessions = tabAffinity.sessionIdsForTab(removedTabId)
    followReturns.forgetTab(removedTabId)
    if (!tabAffinity.replaceTab(removedTabId, addedTabId)) return
    for (const sid of affectedSessions) forgetTab(sid, removedTabId, 'replaced')
    resetTabSnapshot(removedTabId)
    resetTabSnapshot(addedTabId)
    persistTabAffinity()
    broadcastTabAffinity()
    return chrome.tabs.get(addedTabId).then((tab) => {
      const summary = summarizeTab(tab)
      if (summary !== null && tabAffinity.observeTab(summary)) broadcastTabAffinity()
    }).catch(() => {})
  })
})

chrome.tabs.onRemoved.addListener((tabId) => {
  // Debugging sessions and their rules belong to the tab; drop both with it.
  followCandidates.forget(tabId)
  if (followPrompt?.tabId === tabId) {
    followPrompt.controller.abort()
    followPrompt = undefined
  }
  primedTabs.delete(tabId)
  void detachDevtoolsSession(tabId)
  void clearTabRules(tabId).catch(() => undefined)
  void affinityReady.then(async () => {
    const affectedSessions = tabAffinity.sessionIdsForTab(tabId)
    // A session that followed onto this tab gets the page it came from back.
    // The closed tab is the workflow's helper, not the page the user was
    // working on, and "the controlled tab was closed" would describe the popup
    // to someone whose own page never moved. Read the hand-over before
    // `removeTab` prunes the session, then drop every record that named a tab
    // Chrome just removed so a return can never target one.
    const returning = affectedSessions
      .map((sid) => ({ sessionId: sid, back: followReturns.take(sid, tabId) }))
      .filter((entry): entry is { sessionId: string; back: AffinityTab } => entry.back !== undefined)
    // What closed may have been re-opened through the capture flow; keep the
    // page's identity so the next call can look for it instead of refusing.
    for (const sid of affectedSessions) {
      const closing = tabAffinity.tabsForSession(sid).find((tab) => tab.tabId === tabId)
      if (closing !== undefined) rememberLastPage(sid, closing)
    }
    followReturns.forgetTab(tabId)
    if (!tabAffinity.removeTab(tabId)) return
    for (const sid of affectedSessions) forgetTab(sid, tabId, 'closed')
    for (const { sessionId, back } of returning) {
      const live = await followReturnTarget(sessionId, back)
      if (live === undefined) continue
      forgetSession(sessionId, 'rebind')
      resetTabSnapshot(live.tabId)
      cancelLateReconnect(sessionId)
      tabAffinity.bindNewSession(sessionId, live)
      keepTabAlive(live.tabId)
      rememberLastPage(sessionId, live)
      announceFollowBack(sessionId, live)
      recordDebugEvent('follow-back', `session ${sessionId} -> tab ${live.tabId}`)
    }
    persistTabAffinity()
    broadcastTabAffinity()
  })
})

/** A navigation the content script handed to the browser process. */
type ContentNavigation =
  | { type: 'DSH_CONTENT_NAVIGATE'; url?: unknown }
  | { type: 'DSH_CONTENT_HISTORY'; delta?: unknown }
  | { type: 'DSH_CONTENT_RELOAD' }

/**
 * Drive a navigation the content script asked for.
 *
 * The content script answers its tool first and then hands the navigation here
 * (see `navigateFromBackground` in `content/actions.ts`). Doing it from the
 * browser process keeps Chrome's blocked-beforeunload intervention out of this
 * extension's error list: the renderer blames the (extension) script that
 * assigned `location` even though the navigation proceeds.
 *
 * Only the top frame of a tab this extension currently controls may ask. A
 * content script runs in a page's origin, so the page must not be able to steer
 * tabs it does not own.
 */
chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (typeof message !== 'object' || message === null) return
  const type = (message as { type?: unknown }).type
  if (type !== 'DSH_CONTENT_NAVIGATE' && type !== 'DSH_CONTENT_HISTORY' && type !== 'DSH_CONTENT_RELOAD') return
  if (sender.id !== chrome.runtime.id) return
  const tabId = sender.tab?.id
  if (tabId === undefined || (sender.frameId ?? 0) !== 0) return
  // At least one session must hold this tab: `tracks` also covers the merely
  // observed active tab, which is not ours to steer.
  if (tabAffinity.sessionIdsForTab(tabId).length === 0) return
  void navigateControlledTab(tabId, message as ContentNavigation).catch((error: unknown) => {
    console.warn('[dsh-browser] content navigation failed', error)
  })
})

/**
 * Apply one validated {@link ContentNavigation}.
 *
 * @param tabId - the controlled tab the navigation belongs to.
 * @param request - the navigation request.
 */
async function navigateControlledTab(tabId: number, request: ContentNavigation): Promise<void> {
  if (request.type === 'DSH_CONTENT_NAVIGATE') {
    const url = typeof request.url === 'string' ? request.url : ''
    // The content script checked this too; this is the trust boundary, so it
    // checks again rather than trusting a page-influenced message.
    if (!/^https?:\/\//i.test(url)) throw new Error(`refusing to navigate to ${url}`)
    await chrome.tabs.update(tabId, { url })
    return
  }
  if (request.type === 'DSH_CONTENT_HISTORY') {
    if (request.delta === -1) await chrome.tabs.goBack(tabId)
    else if (request.delta === 1) await chrome.tabs.goForward(tabId)
    else throw new Error('history delta must be 1 or -1')
    return
  }
  await chrome.tabs.reload(tabId)
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return
  focusedWindow.markFocused(windowId)
  void affinityReady.then(() => syncActiveTab())
})

chrome.windows.onRemoved.addListener((windowId) => {
  if (floatingWindowId === windowId) floatingWindowId = undefined
})

// ---- Keepalive ----

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== BRIDGE_KEEPALIVE_ALARM) return
  // `stopped` is intentionally terminal until an explicit popup reconnect or a
  // worker restart. In particular, code 4000 means another browser owns the
  // single bridge slot and the keepalive must not reclaim it.
  if (bridge === null) {
    void settingsReady.then(() => startBridge())
    return
  }
  // A client that exists but is not connected still needs the wake-up: the
  // previous condition only rebuilt a client that was `null`, which is exactly
  // the case that cannot happen after the first attempt — so this path was dead
  // and a stalled client could never be revived.
  if (bridge.state === 'reconnecting') bridge.retry()
})

// ---- Boot ----

/** The floating status window we last opened, re-focused when still alive. */
let floatingWindowId: number | undefined

/** Open the persistent status surface chosen in Settings (side panel or floating popup). */
function openStatusSurface(windowId?: number): void {
  if (settings.statusMode === 'panel') {
    // chrome.sidePanel.open must run synchronously inside the user gesture;
    // any await before it drops the gesture and the open is rejected. The
    // action click gives us the window id synchronously, so open right away.
    if (windowId !== undefined) {
      void chrome.sidePanel.open({ windowId }).catch(() => {})
      return
    }
    void Promise.resolve(chrome.windows.getLastFocused()).then((win) => {
      if (win.id !== undefined) {
        void chrome.sidePanel.open({ windowId: win.id }).catch(() => {})
      }
    }).catch(() => {})
    return
  }
  // Floating popup: refocus the window we opened if it still exists.
  void Promise.resolve(
    floatingWindowId === undefined
      ? Promise.resolve(false)
      : chrome.windows.get(floatingWindowId).then((win) => win !== undefined).catch(() => false),
  ).then((alive) => {
    if (alive && floatingWindowId !== undefined) {
      void chrome.windows.update(floatingWindowId, { focused: true }).catch(() => {})
      return
    }
    void chrome.windows.create({
      url: chrome.runtime.getURL('panel/index.html'),
      type: 'popup',
      width: 380,
      height: 560,
    }).then((win) => {
      if (win.id !== undefined) floatingWindowId = win.id
    }).catch(() => {})
  })
}

// The toolbar icon opens the whole assistant in the configured form
// (floating window by default, or the side panel). Approvals live inside
// the assistant, so there is no separate action popup.
chrome.action.onClicked.addListener((tab) => {
  void openStatusSurface(tab?.windowId)
})

// Pre-rewrite builds set openPanelOnActionClick so the icon opened the side
// panel; that behavior persists in Chrome and would swallow onClicked.
// Clear it explicitly so the icon click reaches the handler above.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {})

armBridgeKeepalive()

// Eager connection: the pure-tool bridge claims its slot on load so a
// dsh session can drive this Chrome without any panel interaction.
void settingsReady.then(() => { startBridge() })
