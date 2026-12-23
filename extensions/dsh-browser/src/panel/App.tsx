import { useEffect, useState, type ReactElement } from 'react'
import { localeFromUiState, type UiLocale } from '../i18n.ts'
import { opLabel, type OpCopy } from './op-label.ts'
import { noMatchLabel } from './no-match-chip.ts'
import { sendUiRequest, type SessionGrantsPush, type UiState } from '../shared/messages.ts'
import { noticeText } from '../shared/notice-copy.ts'
import { decisionButtons } from './approval-buttons.ts'
import { applySessionGrantsPush, grantsLine, revocationLine, type SessionGrantsView } from './session-grants.ts'
import { showsReconnect } from './reconnect-visibility.ts'
import { requestUpdateCommand, updateButtonView, type UpdateOutcome } from './update-command.ts'
import { approvalsForTab, grantsForTab, opsForTab, pendingTabIds, revocationForTab, tabLabel } from './tab-view.ts'

/**
 * The panel's strings, one object per language.
 *
 * Exported so a test can check the two sides carry the same keys: a missing
 * translation renders as `undefined` in the panel, which reads as a missing
 * button rather than as a missing string.
 */
export const zh = {
  appName: 'AI 浏览器助手',
  connecting: '连接中…',
  connected: '已连接',
  reconnecting: '重连中…',
  stopped: '未连接',
  idle: '当前没有受控标签页。让 dsh 打开一个网址(首次导航会自动新开标签页并绑定本会话)，或在会话中发送“绑定网页”指定某个标签页。',
  operating: '受控标签页',
  session: '会话',
  settings: '设置',
  log: '日志',
  logCopied: '已复制',
  logFailed: '复制失败',
  update: '更新',
  updateHint: '把更新命令复制到剪贴板（只复制，不执行；跑完请在 chrome://extensions 手动 Reload）',
  updateCopied: '已复制',
  updateFailed: '复制失败',
  updateNeedsBridge: '需要先连上桥接（后台未连接 dsh）',
  updateUnavailable: '宿主没有返回更新命令（插件版本可能过旧，或该方法被拒绝）',
  reconnect: '重连',
  pendingApprovals: '等待确认的浏览器操作',
  allowOnce: '允许一次',
  deny: '拒绝',
  alwaysAllowReads: '始终允许读取',
  trustOrigin: '信任此网站',
  allowInSession: '本会话内允许',
  followPage: '自动跟随新页面',
  followOnce: '跟随这次',
  followAlways: '总是跟随此站点',
  denyFollow: '不跟随',
  sessionGrants: '本会话已授予：',
  sessionGrantsNone: '无',
  grantSeparator: '、',
  revokedRebind: '受控标签页已更换，本会话授权已失效——再调用会重新询问',
  revokedClosed: '受控标签页已关闭，本会话授权已失效——再调用会重新询问',
  revokedReplaced: '受控标签页被替换，本会话授权已失效——再调用会重新询问',
  revokedUnbound: '本会话已解除关联，授权已失效——再调用会重新询问',
  revokedCountBefore: '（',
  revokedCountAfter: ' 项授权）',
  read: '读取',
  action: '操作',
  tabSelector: '查看标签页',
  pendingOnTab: '该标签页有待审批的授权',
  operations: '最近操作',
  opRunning: '执行中',
  opWaiting: '等待中',
  opFailed: '失败',
  opCancelled: '已取消',
  opNoMatch: '无匹配',
  opNavigate: '导航到',
  opClick: '点击',
  opType: '输入',
  opEval: '执行 JS',
  opBlock: '阻断请求',
  opHeaders: '改写请求头',
  opCookies: '读写 Cookie',
  opCapture: '页面截图',
  opConsole: '查看控制台',
  opNetwork: '查看网络请求',
  opDialog: '回应页面弹窗',
  opElement: '元素',
  opPress: '按键',
  opScroll: '滚动',
  opSnapshot: '读取页面快照',
  opGetText: '读取文本',
  opWait: '等待',
  opBack: '后退',
  opForward: '前进',
  opReload: '刷新',
  opListTabs: '列出标签页',
  opBindTab: '绑定标签页',
  opDomQuery: '查询元素',
  opClickPointer: '按压点击',
  opImage: '读取图片',
  opDebug: '调试页面',
  opStatus: '查看桥接状态',
  opSetup: '准备扩展文件',
  opUpdate: '打印更新命令',
  opBindInteractive: '选择要绑定的页面',
  opChars: '个字符',
  clear: '清除操作',
  unbind: '解除关联',
  bound: '当前页面',
}
/** The English side of the same key set; see {@link zh}. */
export const en = {
  appName: 'AI Browser Assistant',
  connecting: 'Connecting…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
  stopped: 'Disconnected',
  idle: 'No tab is under this session\'s control. Ask dsh to open a URL (the first navigation opens a new tab and binds this session to it), or send "bind to the page" in the session to choose a tab.',
  operating: 'Controlled tab',
  session: 'Session',
  settings: 'Settings',
  log: 'Log',
  logCopied: 'Copied',
  logFailed: 'Copy failed',
  update: 'Update',
  updateHint: 'Copy the update command to the clipboard (copies only — it does not update; reload the extension in chrome://extensions afterwards)',
  updateCopied: 'Copied',
  updateFailed: 'Copy failed',
  updateNeedsBridge: 'Connect the bridge first (dsh is not connected to this extension)',
  updateUnavailable: 'The host returned no update command (the plugin may be too old, or it refused the request)',
  reconnect: 'Reconnect',
  pendingApprovals: 'Browser actions awaiting approval',
  allowOnce: 'Allow once',
  deny: 'Deny',
  alwaysAllowReads: 'Always allow reads',
  trustOrigin: 'Trust this site',
  allowInSession: 'Allow in this session',
  followPage: 'Follow the new page?',
  followOnce: 'Follow this time',
  followAlways: 'Always follow this site',
  denyFollow: 'Do not follow',
  sessionGrants: 'Session grants: ',
  sessionGrantsNone: 'none',
  grantSeparator: ', ',
  revokedRebind: 'The controlled tab changed, so this session\'s grants were dropped — the next call asks again',
  revokedClosed: 'The controlled tab closed, so this session\'s grants were dropped — the next call asks again',
  revokedReplaced: 'The controlled tab was replaced, so this session\'s grants were dropped — the next call asks again',
  revokedUnbound: 'The session was unbound, so its grants were dropped — the next call asks again',
  revokedCountBefore: ' (',
  // `(s)` follows the message `browser_network` already uses for "1 rule(s)": a count of
  // one is common here, and “(1 grants)” would read as a bug.
  revokedCountAfter: ' grant(s))',
  read: 'Read',
  action: 'Action',
  tabSelector: 'View tab',
  pendingOnTab: 'This tab has a pending approval',
  operations: 'Operations',
  opRunning: 'Running',
  opWaiting: 'Waiting',
  opFailed: 'Failed',
  opCancelled: 'Cancelled',
  opNoMatch: 'No match',
  opNavigate: 'Navigate to',
  opClick: 'Click',
  opType: 'Type',
  opEval: 'Run JS',
  opBlock: 'Block requests',
  opHeaders: 'Rewrite headers',
  opCookies: 'Manage cookies',
  opCapture: 'Screenshot page',
  opConsole: 'View console',
  opNetwork: 'View network requests',
  opDialog: 'Answer page dialog',
  opElement: 'element',
  opPress: 'Press',
  opScroll: 'Scroll',
  opSnapshot: 'Read page snapshot',
  opGetText: 'Read text',
  opWait: 'Wait',
  opBack: 'Go back',
  opForward: 'Go forward',
  opReload: 'Reload',
  opListTabs: 'List tabs',
  opBindTab: 'Bind tab',
  opDomQuery: 'Query elements',
  opClickPointer: 'Press-sequence click',
  opImage: 'Read image',
  opDebug: 'Debug page',
  opStatus: 'Check bridge status',
  opSetup: 'Prepare extension files',
  opUpdate: 'Print update command',
  opBindInteractive: 'Choose a page to bind',
  opChars: ' chars',
  clear: 'Clear operations',
  unbind: 'Unbind',
  bound: 'Bound page',
}

/** The panel's own name, for the document title behind the panel. */
export function appName(locale: UiLocale): string {
  return locale === 'zh' ? zh.appName : en.appName
}

/** The strings of one language; the panel reads the language from `ui.state`. */
function copyFor(locale: UiLocale): typeof en {
  return locale === 'zh' ? zh : en
}

function statusLabel(state: string, copy: typeof en): string {
  switch (state) {
    case 'connected': return copy.connected
    case 'connecting': return copy.connecting
    case 'reconnecting': return copy.reconnecting
    default: return copy.stopped
  }
}

function fmtClock(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function opTitle(op: import('../shared/messages.ts').RecentOp): string {
  const started = fmtClock(op.startedAt)
  const span = op.endedAt === undefined ? `started ${started}` : `started ${started} · ended ${fmtClock(op.endedAt)}`
  let args = ''
  try {
    args = JSON.stringify(op.args)
  } catch {
    args = '(unserializable arguments)'
  }
  return `${op.name}${op.label === undefined ? '' : ` · ${op.label}`}\n${span}\n${args}`
}

/**
 * The code an operation ran, when it ran code.
 *
 * `browser_eval` carries a whole expression. Crammed onto one line after its
 * label it was cut to the first few characters with no sign that anything was
 * missing — `执行 JS (() => { const f = document.forms.mainform; i…` — so the
 * feed could not be scanned and the code could not be read. It gets its own
 * line, wrapping, and the full text; the row's tooltip still carries every
 * argument as JSON.
 */
function opCode(op: import('../shared/messages.ts').RecentOp): string | undefined {
  if (op.name !== 'browser_eval') return undefined
  const expression = op.args?.expression
  return typeof expression === 'string' && expression.trim() !== '' ? expression.trim() : undefined
}

function opStateLabel(state: string, copy: typeof en): string | undefined {
  switch (state) {
    case 'running': return copy.opRunning
    case 'waiting': return copy.opWaiting
    case 'error': return copy.opFailed
    case 'cancelled': return copy.opCancelled
    default: return undefined
  }
}

export function App(): ReactElement {
  const [ui, setUi] = useState<UiState | null>(null)
  /** Feedback for the Log button: it copies, so it has to say whether it did. */
  const [logCopy, setLogCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  /** Feedback for the Update button, the same shape for the same reason. */
  const [updateOutcome, setUpdateOutcome] = useState<UpdateOutcome>('idle')
  /** Tab currently shown in the panel; independent of what the agent operates. */
  const [selectedTabId, setSelectedTabId] = useState<number | null>(null)

  /**
   * Copy the host's update command.
   *
   * It is copied and never run: the installer writes into the user's dsh home
   * and the extension still needs a manual reload, so running it is the user's
   * call. Nothing here says "updated" — the outcomes are copied and failed.
   */
  const copyUpdateCommand = async (): Promise<void> => {
    const attempt = await requestUpdateCommand({ send: sendUiRequest, copy: copyTextToClipboard })
    // The button says copied or failed; the reason itself (an old host refusing
    // the method, a background that never answered) goes to the debug ring the
    // Log button copies.
    if (attempt.reason !== null) console.warn(`[dsh-browser] update command not copied: ${attempt.reason}`)
    setUpdateOutcome(attempt.outcome)
    window.setTimeout(() => setUpdateOutcome('idle'), 2_000)
  }

  /** Copy the extension's recent debugging events for a bug report. */
  const copyLog = async (): Promise<void> => {
    let log = ''
    try {
      const answer = await sendUiRequest({ type: 'debug.log' })
      log = typeof (answer as { log?: unknown } | undefined)?.log === 'string' ? (answer as { log: string }).log : ''
    } catch {
      // The failure state below is the answer; nothing else to do with it.
    }
    const copied = log !== '' && await copyTextToClipboard(log)
    setLogCopy(copied ? 'copied' : 'failed')
    window.setTimeout(() => setLogCopy('idle'), 2_000)
  }

  useEffect(() => {
    let active = true
    const refresh = (): void => {
      void sendUiRequest({ type: 'ui.state' }).then((state) => {
        if (active && state !== undefined) setUi(state as UiState)
      }).catch(() => {})
    }
    refresh()
    const onMessage = (message: unknown): void => {
      if (typeof message !== 'object' || message === null) return
      const type = (message as { type?: string }).type
      if (type === 'push.approval' || type === 'push.approval-resolved') {
        refresh()
      } else if (type === 'push.ops-cleared') {
        setUi((prev) => prev === null ? prev : { ...prev, recentOps: [] })
      } else if (type === 'push.ops') {
        const push = message as { ops: import('../shared/messages.ts').RecentOp[] }
        setUi((prev) => prev === null ? prev : { ...prev, recentOps: push.ops })
      } else if (type === 'push.op') {
        const push = message as { op: import('../shared/messages.ts').RecentOp }
        setUi((prev) => prev === null
          ? prev
          : {
              ...prev,
              recentOps: [push.op, ...(prev.recentOps ?? []).filter((o) => o.id !== push.op.id)].slice(0, 30),
            })
      } else if (type === 'push.status') {
        const push = message as { state: UiState['bridgeState']; caps: UiState['caps']; notice: UiState['notice'] }
        setUi((prev) => prev === null ? null : { ...prev, bridgeState: push.state, caps: push.caps, notice: push.notice })
      } else if (type === 'push.affinity') {
        // Affinity changes (bind/unbind/focus) also affect controlled and the
        // ops list; reload the full ui.state so the UI follows immediately.
        refresh()
      } else if (type === 'push.session-grants') {
        const push = message as SessionGrantsPush
        setUi((prev) => {
          if (prev === null) return prev
          const view = applySessionGrantsPush(push, prev.controlled?.sessionId, {
            grants: prev.sessionGrants,
            grantRevocation: prev.grantRevocation,
          })
          return { ...prev, sessionGrants: view.grants, grantRevocation: view.grantRevocation }
        })
      }
    }
    chrome.runtime.onMessage.addListener(onMessage)
    return () => {
      active = false
      chrome.runtime.onMessage.removeListener(onMessage)
    }
  }, [])

  const state = ui?.bridgeState ?? 'stopped'
  const connected = state === 'connected'
  const locale = localeFromUiState(ui)
  const copy = copyFor(locale)
  const controlled = ui?.controlled ?? null
  const operating = connected && controlled !== null
  const boundTabs = ui?.affinity?.tabs ?? []
  const multiTab = boundTabs.length > 1
  const selectedTab = boundTabs.find((tab) => tab.tabId === selectedTabId)
    ?? boundTabs.find((tab) => tab.tabId === ui?.affinity?.currentTabId)
    ?? boundTabs[0]
  const selectedTabKey = selectedTab?.tabId
  const pendingOnTabs = pendingTabIds(ui?.pendingApprovals ?? [])
  const pending = approvalsForTab(ui?.pendingApprovals ?? [], multiTab, selectedTabKey)
  const ops = opsForTab(ui?.recentOps ?? [], multiTab, selectedTabKey)
  const grantsView: SessionGrantsView = {
    grants: grantsForTab(ui?.sessionGrants ?? [], multiTab, selectedTabKey),
    grantRevocation: revocationForTab(ui?.grantRevocation ?? null, multiTab, selectedTabKey),
  }
  const showsGrants = grantsView.grants.length > 0 || grantsView.grantRevocation !== null
  const updateButton = updateButtonView(state, updateOutcome, copy)

  return (
    <div className="panel">
      <header className="panel__header">
        <span className={`dot ${connected ? 'dot--on' : 'dot--off'}`} />
        <span className="panel__state">{statusLabel(state, copy)}</span>
        <span className="panel__header-fill" />
        {multiTab && selectedTab !== undefined && (
          <span className="tab-picker">
            <select
              className="tab-picker__select"
              aria-label={copy.tabSelector}
              title={copy.tabSelector}
              value={selectedTab.tabId}
              onChange={(event) => setSelectedTabId(Number(event.target.value))}
            >
              {boundTabs.map((tab) => (
                <option key={tab.tabId} value={tab.tabId}>
                  {pendingOnTabs.has(tab.tabId) ? '● ' : ''}{tabLabel(tab, boundTabs)}
                </option>
              ))}
            </select>
            {pendingOnTabs.has(selectedTab.tabId) && (
              <span className="tab-picker__pending" role="img" aria-label={copy.pendingOnTab} title={copy.pendingOnTab} />
            )}
          </span>
        )}
        {/* Only the terminal state gets it: see `reconnect-visibility.ts` for
            why a healthy or already-retrying connection must not. */}
        {showsReconnect(state) && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            title={copy.reconnect}
            onClick={() => { void sendUiRequest({ type: 'reconnect' }) }}
          >
            {copy.reconnect}
          </button>
        )}
      </header>

      {ui?.notice != null && (
        <p className="panel__notice" role="status">{noticeText(ui.notice, locale)}</p>
      )}

      <main className="panel__body">
        {pending.length > 0 && (
          <section className="approvals">
            <div className="approvals__label">{copy.pendingApprovals}</div>
            {pending.map((request) => (
              <article className="approvals__card" key={request.id}>
                <div className="approvals__head">
                  <strong>
                    {request.action === 'follow-page'
                      ? copy.followPage
                      : `${request.kind === 'read' ? copy.read : copy.action}: ${request.action}`}
                  </strong>
                </div>
                <div className="approvals__body">
                  {request.summary}
                  {request.origins.length > 0 && <span className="approvals__origins">{request.origins.join(', ')}</span>}
                </div>
                <div className="approvals__actions">
                  {decisionButtons(request, copy).map((button) => (
                    <button
                      type="button"
                      key={button.id}
                      className={button.id === 'allow-once' ? 'btn btn--sm btn--primary' : 'btn btn--sm btn--ghost'}
                      onClick={() => { void sendUiRequest({ type: 'approval.response', id: request.id, decision: button.id }) }}
                    >
                      {button.label}
                    </button>
                  ))}
                </div>
              </article>
            ))}
          </section>
        )}

        {showsGrants && (
          <section className="grants">
            {/* Keys, not tool names: `browser_network#mock` and `browser_network`
                are separate grants, and listing both as `browser_network` would
                hide which of them a later call is still allowed to make. */}
            <p className="grants__line">{grantsLine(grantsView, copy)}</p>
            {grantsView.grantRevocation !== null && (
              <p className="grants__revoked" role="status">{revocationLine(grantsView.grantRevocation, copy)}</p>
            )}
          </section>
        )}

        {ops.length > 0 && (
          <section className="ops">
            <div className="ops__label">{copy.operations}</div>
            <ol className="ops__list">
              {/* Newest first, and no `reverse()`: the store already keeps the
                  newest operation at index 0. Reversing put the newest at the
                  BOTTOM of the list, so with a long feed the entry that just
                  happened landed below the fold and the only way to find it was
                  to scroll -- while the oldest entry sat at the top.
                  The whole feed is rendered now, not the newest 15: the store already
                  caps it at 30, and dropping everything older made the earliest
                  operations unreachable rather than merely off-screen. */}
              {ops.map((op) => {
                const stateText = opStateLabel(op.state, copy)
                const noMatchText = noMatchLabel(op, copy)
                const code = opCode(op)
                return (
                  <li className="ops__row" key={op.id} title={opTitle(op)}>
                    <time className="ops__time">{fmtClock(op.startedAt)}</time>
                    <span className={`ops__dot ops__dot--${op.state}`} />
                    <span className="ops__content">
                      <span className="ops__text">{opLabel(op, copy as OpCopy)}</span>
                      {code !== undefined && <code className="ops__code">{code}</code>}
                      <span className="ops__meta">
                        {/* The chip would just repeat a label that already fell back to the tool name. */}
                        {opLabel(op, copy as OpCopy) !== op.name && <span className="ops__tool">{op.name}</span>}
                        {/* One right-aligned column, so the mark of a read that found
                            nothing lands where the state chip would. */}
                        <span className="ops__chips">
                          {noMatchText !== undefined && <span className="ops__no-match">{noMatchText}</span>}
                          {stateText !== undefined && <span className={`ops__state ops__state--${op.state}`}>{stateText}</span>}
                        </span>
                      </span>
                    </span>
                  </li>
                )
              })}
            </ol>
          </section>
        )}

      </main>

      {/* What the panel is operating is status, not feed: it sits above the footer and
          outside the scrolling body, so a long operation list cannot push it out of view
          and it always lands in the same place instead of floating under the feed with
          empty space beneath it. */}
      <div className="panel__status">
        {operating
          ? (
            <section className="operating">
              <div className="operating__label">{copy.operating}</div>
              <div className="operating__title" title={controlled.title || controlled.url}>
                {controlled.title || controlled.url}
              </div>
              <div className="operating__url" title={controlled.url}>{controlled.url}</div>
              <div className="operating__session">
                {copy.session}: <span className="operating__session-value">{controlled.sessionId}</span>
              </div>
            </section>
          )
          : (connected && ops.length === 0 ? <p className="panel__idle">{copy.idle}</p> : <span />)}
      </div>

      <footer className="panel__footer">
        <span className="panel__footer-actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={ops.length === 0}
            onClick={() => { void sendUiRequest({ type: 'ops.clear' }) }}
          >
            {copy.clear}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={controlled === null}
            onClick={() => { void sendUiRequest({ type: 'session.unbind' }) }}
          >
            {copy.unbind}
          </button>
        </span>
        <span className="panel__footer-actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={updateButton.disabled}
            title={updateButton.title}
            /* The reason is the accessible name too: a disabled button that
               only showed "Update" would leave a screen reader with no way to
               learn why it cannot be pressed. */
            aria-label={updateButton.reason ?? undefined}
            onClick={() => { void copyUpdateCommand() }}
          >
            {updateButton.label}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => { void copyLog() }}
          >
            {logCopy === 'copied' ? copy.logCopied : logCopy === 'failed' ? copy.logFailed : copy.log}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => { void sendUiRequest({ type: 'open-options' }) }}
          >
            {copy.settings}
          </button>
        </span>
      </footer>
    </div>
  )
}

/**
 * Put text on the clipboard from a panel button.
 *
 * `navigator.clipboard` is the path Chrome supports; the textarea fallback
 * covers a side panel whose document Chrome does not treat as focused. Both run
 * from the click, so the user gesture the write needs is never lost.
 *
 * @param text - what to copy.
 * @returns whether the clipboard took it.
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  } catch {
    return false
  }
}
