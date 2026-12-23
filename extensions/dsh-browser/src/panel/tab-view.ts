/**
 * Pure view helpers for the panel's multi-tab selector.
 *
 * Kept apart from App.tsx so the filtering rules can be tested without
 * rendering React: a single-tab panel shows the old unfiltered view, while a
 * multi-tab panel shows only what belongs to the selected tab.
 *
 * @module
 */

import type { RecentOp, UiState } from '../shared/messages.ts'
import type { ApprovalRequest } from '../security/approval.ts'
import type { SessionGrant, SessionGrantRevocation } from '../security/session-allowance.ts'

export type PanelTab = UiState['affinity']['tabs'][number]

/** Label one tab in the selector; duplicate titles get the tab id appended. */
export function tabLabel(tab: PanelTab, tabs: PanelTab[]): string {
  const base = tab.title.trim() || tab.url || `Tab ${tab.tabId}`
  const sameLabel = tabs.some((other) => other.tabId !== tab.tabId
    && (other.title.trim() || other.url || `Tab ${other.tabId}`) === base)
  return sameLabel ? `${base} #${tab.tabId}` : base
}

/** Tabs whose selector entry needs a pending-approval indicator. */
export function pendingTabIds(requests: ApprovalRequest[]): Set<number> {
  const ids = new Set<number>()
  for (const request of requests) {
    if (request.tabId !== undefined) ids.add(request.tabId)
  }
  return ids
}

/** Approvals shown under one tab: unbound prompts stay visible everywhere. */
export function approvalsForTab(requests: ApprovalRequest[], multiTab: boolean, selectedTabId?: number): ApprovalRequest[] {
  return !multiTab ? requests : requests.filter((request) => request.tabId === undefined || request.tabId === selectedTabId)
}

/** Operations shown under one tab. */
export function opsForTab(ops: RecentOp[], multiTab: boolean, selectedTabId?: number): RecentOp[] {
  return !multiTab ? ops : ops.filter((op) => op.tabId === selectedTabId)
}

/** Grants shown under one tab; session-wide grants (follow) remain visible. */
export function grantsForTab(grants: SessionGrant[], multiTab: boolean, selectedTabId?: number): SessionGrant[] {
  return !multiTab ? grants : grants.filter((grant) => grant.tabId === undefined || grant.tabId === selectedTabId)
}

/** A revocation for another tab is not shown under this one. */
export function revocationForTab(
  revocation: SessionGrantRevocation | null,
  multiTab: boolean,
  selectedTabId?: number,
): SessionGrantRevocation | null {
  if (revocation === null) return null
  if (!multiTab || revocation.tabId === undefined) return revocation
  return revocation.tabId === selectedTabId ? revocation : null
}
