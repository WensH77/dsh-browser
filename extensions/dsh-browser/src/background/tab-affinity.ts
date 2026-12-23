/**
 * Pure state machine for binding browser tools to a session's controlled tabs.
 *
 * A session normally holds one tab, and may be given a second one only when
 * the user explicitly asks for it. The data model is a set of tabs per session
 * with a current tab, so raising {@link DEFAULT_MAX_TABS_PER_SESSION} (or
 * removing the cap) needs no model change.
 *
 * The controller deliberately separates Chrome event handling from the
 * affinity rules so transitions can be tested without a browser runtime. A
 * manual tab switch never silently changes the tool target: it creates a
 * handoff decision, and tool dispatch remains blocked until the user chooses.
 * `keep-always` is the one way out of that per-switch prompt: it pins the
 * controlled tab so later switches resolve straight to `background` instead of
 * asking again, and `ask-again` reverses it without disturbing the binding.
 * Pinning never widens what the tools may touch — the target is still exactly
 * the tab the user already approved — and any change of binding clears it.
 *
 * @module
 */

/** Minimal, panel-safe metadata for one Chrome tab. */
export interface AffinityTab {
  tabId: number
  windowId: number
  title: string
  url: string
}

export type TabAffinityStatus = 'unbound' | 'following' | 'handoff' | 'background' | 'lost'
export type TabAffinityDecision = 'keep' | 'follow' | 'keep-always' | 'ask-again'

/**
 * Default number of tabs one session may hold.
 *
 * Kept as a constructor option on the controller, not as a shape assumption:
 * the stored model is a set, so a larger limit or no limit is a policy change.
 */
export const DEFAULT_MAX_TABS_PER_SESSION = 2

/** Serializable state sent from the service worker to every side panel. */
export interface TabAffinityState {
  revision: number
  status: TabAffinityStatus
  controlled: AffinityTab | null
  active: AffinityTab | null
  /** True once the user chose `keep-always`; tab switches stop prompting. */
  pinned: boolean
  /** Tabs bound to the focused session, in binding order. Empty when none. */
  tabs: AffinityTab[]
  /** The focused session's current tab id, or null when it holds none. */
  currentTabId: number | null
}

export type TabTargetResolution =
  | { kind: 'initial' }
  | { kind: 'target'; tab: AffinityTab }
  | { kind: 'handoff' }
  | { kind: 'lost' }
  /** The session holds more than one tab and the call did not name one. */
  | { kind: 'tab-required'; tabs: AffinityTab[] }
  /** The call named a tab that is not bound to this session. */
  | { kind: 'tab-not-bound'; tabs: AffinityTab[]; requestedTabId: number }

function sameTab(left: AffinityTab | null, right: AffinityTab | null): boolean {
  return left?.tabId === right?.tabId
    && left?.windowId === right?.windowId
    && left?.title === right?.title
    && left?.url === right?.url
}

/** Owns the controlled-tab lifecycle for one extension/bridge connection. */
export class TabAffinityController {
  private controlled: AffinityTab | null = null
  private active: AffinityTab | null = null
  private keptActiveTabId: number | null = null
  private pinned = false
  private hasBound = false
  private lost = false
  private revision = 0
  /** session id -> (tab id -> tab metadata). */
  private sessionTabs = new Map<string, Map<number, AffinityTab>>()
  /** session id -> current (last bound/promoted) tab id. */
  private currentTabIds = new Map<string, number>()
  private focusedSessionId: string | null = null

  constructor(private readonly maxTabsPerSession = DEFAULT_MAX_TABS_PER_SESSION) {}

  /** How many tabs one session may hold; `Infinity` means no cap. */
  maxTabs(): number {
    return this.maxTabsPerSession
  }

  private currentOf(sessionId: string): AffinityTab | undefined {
    const tabs = this.sessionTabs.get(sessionId)
    if (tabs === undefined || tabs.size === 0) return undefined
    const currentId = this.currentTabIds.get(sessionId)
    return currentId === undefined ? tabs.values().next().value : tabs.get(currentId) ?? tabs.values().next().value
  }

  snapshot(): TabAffinityState {
    const focused = this.focusedSession()
    return {
      revision: this.revision,
      status: this.status(),
      controlled: this.controlled === null ? null : { ...this.controlled },
      active: this.active === null ? null : { ...this.active },
      pinned: this.pinned,
      tabs: focused === null ? [] : this.tabsForSession(focused),
      currentTabId: focused === null ? null : this.currentTabIds.get(focused) ?? null,
    }
  }

  /** Current tab per session, kept for single-tab callers and old restores. */
  sessionMap(): Record<string, AffinityTab> {
    const result: Record<string, AffinityTab> = {}
    for (const sid of this.sessionTabs.keys()) {
      const tab = this.currentOf(sid)
      if (tab !== undefined) result[sid] = { ...tab }
    }
    return result
  }

  /** Every tab bound to one session, in binding order. */
  tabsForSession(sessionId: string): AffinityTab[] {
    const tabs = this.sessionTabs.get(sessionId.trim())
    return tabs === undefined ? [] : [...tabs.values()].map((tab) => ({ ...tab }))
  }

  /** Every bound tab across every session. */
  allBoundTabs(): AffinityTab[] {
    const all: AffinityTab[] = []
    for (const tabs of this.sessionTabs.values()) {
      for (const tab of tabs.values()) all.push({ ...tab })
    }
    return all
  }

  /**
   * Restore old single-tab records (one tab per session) and v2 tab arrays.
   * Current tab ids are restored separately by {@link restoreCurrentTabs}.
   */
  restoreSessionTabs(sessions: Record<string, AffinityTab | AffinityTab[]>): void {
    for (const [sid, stored] of Object.entries(sessions)) {
      const list = Array.isArray(stored) ? stored : [stored]
      const map = new Map<number, AffinityTab>()
      for (const tab of list) map.set(tab.tabId, { ...tab })
      if (map.size === 0) continue
      this.sessionTabs.set(sid, map)
      if (!this.currentTabIds.has(sid)) this.currentTabIds.set(sid, map.keys().next().value!)
    }
  }

  /** Apply persisted current-tab choices after {@link restoreSessionTabs}. */
  restoreCurrentTabs(current: Record<string, number>): void {
    for (const [sid, tabId] of Object.entries(current)) {
      if (this.sessionTabs.get(sid)?.has(tabId) === true) this.currentTabIds.set(sid, tabId)
    }
  }

  restoreFocusedSession(sessionId: string | null): void {
    this.focusedSessionId = sessionId
  }

  /** The session's current tab (or its first tab when only one exists). */
  getSessionTab(sessionId: string): AffinityTab | undefined {
    const tab = this.currentOf(sessionId.trim())
    return tab === undefined ? undefined : { ...tab }
  }

  /**
   * The binding held by a session other than this one, when there is one.
   *
   * One session owns the browser: a caller that gets an answer here must not
   * bind, because binding anyway would leave two sessions driving the same
   * browser. Handing the browser over is the user's decision, and the panel's
   * Unbind is where they make it.
   *
   * @param sessionId - the session asking to bind.
   * @returns the current holder, or undefined when the browser is free.
   */
  competingBinding(sessionId: string): { sessionId: string; tab: AffinityTab } | undefined {
    const sid = sessionId.trim()
    if (sid === '') return undefined
    for (const heldBy of this.sessionTabs.keys()) {
      if (heldBy !== sid) {
        const tab = this.currentOf(heldBy)
        if (tab !== undefined) return { sessionId: heldBy, tab: { ...tab } }
      }
    }
    return undefined
  }

  /** Whether a session already owns at least one controlled tab. */
  hasBinding(sessionId: string): boolean {
    const sid = sessionId.trim()
    return sid !== '' && (this.sessionTabs.get(sid)?.size ?? 0) > 0
  }

  /** Release every tab binding the session holds and drop it as the focus. */
  unbindSession(sessionId: string): boolean {
    const had = this.sessionTabs.delete(sessionId)
    this.currentTabIds.delete(sessionId)
    const wasFocused = this.focusedSessionId === sessionId
    if (wasFocused) this.focusedSessionId = null
    if (had || wasFocused) this.revision += 1
    return had || wasFocused
  }

  focusedSession(): string | null {
    // Focus is what the panel reads to answer "what is being operated". A focus
    // that names no bound session re-derives from a bound session, and reports
    // none only when there is genuinely nothing bound.
    if (this.focusedSessionId === null || !this.hasBinding(this.focusedSessionId)) {
      this.focusedSessionId = this.firstBoundSession()
    }
    return this.focusedSessionId
  }

  /** A session that still holds a tab, oldest binding first. */
  private firstBoundSession(): string | null {
    for (const [sid, tabs] of this.sessionTabs.entries()) {
      if (tabs.size > 0) return sid
    }
    return null
  }

  /**
   * Drop every binding but one session, so a restored record cannot keep two
   * sessions on the browser. Additional tabs *within* the kept session survive.
   */
  dropCompetingBindings(keep?: string | null): string[] {
    const wanted = keep ?? null
    const keeper = wanted !== null && this.hasBinding(wanted) ? wanted : this.firstBoundSession()
    if (keeper === null) return []
    const dropped: string[] = []
    for (const sessionId of [...this.sessionTabs.keys()]) {
      if (sessionId === keeper) continue
      this.sessionTabs.delete(sessionId)
      this.currentTabIds.delete(sessionId)
      dropped.push(sessionId)
      if (this.focusedSessionId === sessionId) this.focusedSessionId = keeper
    }
    if (dropped.length > 0) this.revision += 1
    return dropped
  }

  /** Observe the active tab after a user tab/window focus change. */
  observeActive(tab: AffinityTab): boolean {
    const previousActive = this.active
    const previousControlled = this.controlled
    const previousKept = this.keptActiveTabId
    this.active = { ...tab }
    if (this.controlled?.tabId === tab.tabId) {
      this.controlled = { ...tab }
      this.keptActiveTabId = null
    } else if (previousActive?.tabId !== tab.tabId) {
      this.keptActiveTabId = null
    }
    return this.bumpIfChanged(previousActive, previousControlled, previousKept)
  }

  /** Refresh title/URL metadata without interpreting it as a tab switch. */
  observeTab(tab: AffinityTab): boolean {
    const previousActive = this.active
    const previousControlled = this.controlled
    const previousKept = this.keptActiveTabId
    if (this.active?.tabId === tab.tabId) this.active = { ...tab }
    if (this.controlled?.tabId === tab.tabId) this.controlled = { ...tab }
    for (const tabs of this.sessionTabs.values()) {
      if (tabs.has(tab.tabId)) tabs.set(tab.tabId, { ...tab })
    }
    return this.bumpIfChanged(previousActive, previousControlled, previousKept)
  }

  /** Bind the first prompt/direct browser call to the then-active tab. */
  bindInitial(tab: AffinityTab, sessionId?: string): boolean {
    const sid = sessionId?.trim()
    if (sid !== undefined && sid !== '') {
      if (this.hasBinding(sid)) return false
      this.sessionTabs.set(sid, new Map([[tab.tabId, { ...tab }]]))
      this.currentTabIds.set(sid, tab.tabId)
      // The first session to bind owns the panel until another one binds
      // explicitly — but a focus left over from a session whose tab is gone is
      // not an owner, and keeping it would leave the panel on an empty view.
      if (this.focusedSessionId === null || !this.hasBinding(this.focusedSessionId)) {
        this.focusedSessionId = sid
      }
      if (this.focusedSessionId === sid) {
        this.active = { ...tab }
        this.controlled = { ...tab }
        this.hasBound = true
        this.lost = false
        this.keptActiveTabId = null
        this.pinned = false
      }
      this.revision += 1
      return true
    }
    if (this.controlled !== null || this.hasBound || this.lost) return false
    this.active = { ...tab }
    this.controlled = { ...tab }
    this.hasBound = true
    this.keptActiveTabId = null
    this.pinned = false
    this.revision += 1
    return true
  }

  /** Replace a session's tabs with one tab (a normal bind/rebind). */
  bindNewSession(sessionId: string, tab: AffinityTab): boolean {
    const sid = sessionId.trim()
    if (sid === '') return false
    const previous = this.currentOf(sid) ?? null
    this.sessionTabs.set(sid, new Map([[tab.tabId, { ...tab }]]))
    this.currentTabIds.set(sid, tab.tabId)
    this.focusedSessionId = sid
    this.active = { ...tab }
    this.controlled = { ...tab }
    this.keptActiveTabId = null
    this.pinned = false
    this.hasBound = true
    this.lost = false
    if (!sameTab(previous, tab)) this.revision += 1
    return true
  }

  /**
   * Add one tab to a session and promote it as current.
   *
   * @returns `'added'`, `'updated'` when the tab was already bound, or `'full'`
   *   when the policy cap would be exceeded.
   */
  addSessionTab(sessionId: string, tab: AffinityTab): 'added' | 'updated' | 'full' {
    const sid = sessionId.trim()
    if (sid === '') return 'full'
    const tabs = this.sessionTabs.get(sid) ?? new Map<number, AffinityTab>()
    const existed = tabs.has(tab.tabId)
    if (!existed && tabs.size >= this.maxTabsPerSession) return 'full'
    tabs.set(tab.tabId, { ...tab })
    this.sessionTabs.set(sid, tabs)
    this.currentTabIds.set(sid, tab.tabId)
    this.focusedSessionId = sid
    this.active = { ...tab }
    this.controlled = { ...tab }
    this.keptActiveTabId = null
    this.pinned = false
    this.hasBound = true
    this.lost = false
    this.revision += 1
    return existed ? 'updated' : 'added'
  }

  /** Promote an already-bound tab as the session's current tab. */
  promoteTab(sessionId: string, tabId: number): boolean {
    const sid = sessionId.trim()
    const tab = this.sessionTabs.get(sid)?.get(tabId)
    if (tab === undefined) return false
    if (this.currentTabIds.get(sid) === tabId) return false
    this.currentTabIds.set(sid, tabId)
    if (this.focusedSessionId === sid) {
      this.controlled = { ...tab }
      this.keptActiveTabId = null
      this.pinned = false
    }
    this.revision += 1
    return true
  }

  /** Rehydrate a still-live controlled tab after an MV3 worker restart. */
  restoreControlled(tab: AffinityTab): boolean {
    if (this.controlled !== null || this.hasBound || this.lost) return false
    this.controlled = { ...tab }
    this.hasBound = true
    this.revision += 1
    return true
  }

  /**
   * Rehydrate a `keep-always` choice after an MV3 worker restart.
   *
   * Only valid once a controlled tab exists, so a stale pin can never suppress
   * the handoff prompt for a binding the user has not approved.
   */
  restorePinned(): boolean {
    if (this.controlled === null || this.pinned) return false
    this.pinned = true
    this.revision += 1
    return true
  }

  /** Rehydrate the fail-closed state when the prior controlled tab was lost. */
  restoreLost(): boolean {
    if (this.controlled !== null || this.hasBound || this.lost) return false
    this.hasBound = true
    this.lost = true
    this.revision += 1
    return true
  }

  sessionIdsForTab(tabId: number): string[] {
    const result: string[] = []
    for (const [sid, tabs] of this.sessionTabs.entries()) {
      if (tabs.has(tabId)) result.push(sid)
    }
    return result
  }

  /** Remove stale state when Chrome closes a tracked tab. */
  removeTab(tabId: number): boolean {
    let removedAny = false
    for (const [sid, tabs] of [...this.sessionTabs.entries()]) {
      if (!tabs.delete(tabId)) continue
      removedAny = true
      if (this.currentTabIds.get(sid) === tabId) {
        const next = tabs.values().next().value as AffinityTab | undefined
        if (next === undefined) {
          this.sessionTabs.delete(sid)
          this.currentTabIds.delete(sid)
          if (this.focusedSessionId === sid) this.focusedSessionId = null
        } else {
          this.currentTabIds.set(sid, next.tabId)
        }
      }
    }
    if (this.controlled?.tabId !== tabId && this.active?.tabId !== tabId) {
      if (removedAny) this.revision += 1
      return removedAny
    }
    const previousActive = this.active
    const previousControlled = this.controlled
    const previousKept = this.keptActiveTabId
    if (this.controlled?.tabId === tabId) {
      const focused = this.focusedSession()
      const next = focused === null ? undefined : this.currentOf(focused)
      if (next !== undefined && this.hasBinding(focused!)) {
        this.controlled = { ...next }
      } else {
        this.controlled = null
        this.keptActiveTabId = null
        this.pinned = false
        this.hasBound = true
        this.lost = true
      }
    }
    if (this.active?.tabId === tabId) this.active = null
    return this.bumpIfChanged(previousActive, previousControlled, previousKept) || removedAny
  }

  /** Transfer tracked identity when Chrome replaces a tab without a user switch. */
  replaceTab(removedTabId: number, addedTabId: number): boolean {
    if (removedTabId === addedTabId) return false
    let sessionReplaced = false
    for (const [sid, tabs] of this.sessionTabs.entries()) {
      const tab = tabs.get(removedTabId)
      if (tab === undefined) continue
      // Rebuild in place so the replacement keeps the closed tab's binding position.
      const rebuilt = new Map<number, AffinityTab>()
      for (const [id, entry] of tabs.entries()) {
        if (id === removedTabId) rebuilt.set(addedTabId, { ...entry, tabId: addedTabId })
        else rebuilt.set(id, entry)
      }
      this.sessionTabs.set(sid, rebuilt)
      if (this.currentTabIds.get(sid) === removedTabId) this.currentTabIds.set(sid, addedTabId)
      sessionReplaced = true
    }
    if (this.controlled?.tabId !== removedTabId
      && this.active?.tabId !== removedTabId
      && this.keptActiveTabId !== removedTabId) {
      if (sessionReplaced) this.revision += 1
      return sessionReplaced
    }
    const previousActive = this.active
    const previousControlled = this.controlled
    const previousKept = this.keptActiveTabId
    if (this.controlled?.tabId === removedTabId) {
      this.controlled = { ...this.controlled, tabId: addedTabId }
    }
    if (this.active?.tabId === removedTabId) {
      this.active = { ...this.active, tabId: addedTabId }
    }
    if (this.keptActiveTabId === removedTabId) this.keptActiveTabId = addedTabId
    return this.bumpIfChanged(previousActive, previousControlled, previousKept) || sessionReplaced
  }

  /** Apply a panel choice only if it still describes the visible revision. */
  decide(decision: TabAffinityDecision, revision: number, sessionId?: string): boolean {
    if (revision !== this.revision) return false
    const currentStatus = this.status()
    if (decision === 'ask-again') {
      if (!this.pinned) return false
      this.pinned = false
      this.keptActiveTabId = null
      this.revision += 1
      return true
    }
    if (decision === 'keep' || decision === 'keep-always') {
      if (currentStatus !== 'handoff' || this.active === null) return false
      this.keptActiveTabId = this.active.tabId
      if (decision === 'keep-always') this.pinned = true
      this.revision += 1
      return true
    }
    if (this.active === null || (currentStatus !== 'background' && currentStatus !== 'lost' && currentStatus !== 'handoff')) {
      return false
    }
    this.controlled = { ...this.active }
    this.keptActiveTabId = null
    this.pinned = false
    this.hasBound = true
    this.lost = false
    if (sessionId !== undefined && sessionId.trim() !== '') {
      this.bindNewSession(sessionId, this.active)
      return true
    }
    this.revision += 1
    return true
  }

  /** Resolve whether a tool may run and, if so, which tab owns it. */
  resolveTarget(sessionId?: string, requestedTabId?: number): TabTargetResolution {
    if (sessionId !== undefined) {
      const tabs = this.tabsForSession(sessionId)
      if (requestedTabId !== undefined) {
        const tab = tabs.find((candidate) => candidate.tabId === requestedTabId)
        return tab === undefined
          ? { kind: 'tab-not-bound', tabs, requestedTabId }
          : { kind: 'target', tab }
      }
      if (tabs.length === 0) return { kind: 'lost' }
      if (tabs.length > 1) return { kind: 'tab-required', tabs }
      return { kind: 'target', tab: tabs[0]! }
    }
    switch (this.status()) {
      case 'unbound': return { kind: 'initial' }
      case 'lost': return { kind: 'lost' }
      case 'handoff': return { kind: 'handoff' }
      case 'following':
      case 'background':
        return { kind: 'target', tab: { ...this.controlled! } }
    }
  }

  tracks(tabId: number): boolean {
    if (this.controlled?.tabId === tabId || this.active?.tabId === tabId) return true
    for (const tabs of this.sessionTabs.values()) {
      if (tabs.has(tabId)) return true
    }
    return false
  }

  /** Final dispatch guard for async calls: the target must still be bound. */
  allowsTarget(tabId: number, sessionId?: string): boolean {
    if (sessionId !== undefined) {
      return this.sessionTabs.get(sessionId.trim())?.has(tabId) === true
    }
    const resolution = this.resolveTarget()
    return resolution.kind === 'target' && resolution.tab.tabId === tabId
  }

  private status(): TabAffinityStatus {
    if (this.controlled === null) return this.lost ? 'lost' : 'unbound'
    if (this.active?.tabId === this.controlled.tabId) return 'following'
    if (this.active !== null && !this.pinned && this.keptActiveTabId !== this.active.tabId) return 'handoff'
    return 'background'
  }

  private bumpIfChanged(
    previousActive: AffinityTab | null,
    previousControlled: AffinityTab | null,
    previousKept: number | null,
  ): boolean {
    const changed = !sameTab(previousActive, this.active)
      || !sameTab(previousControlled, this.controlled)
      || previousKept !== this.keptActiveTabId
    if (changed) this.revision += 1
    return changed
  }
}
