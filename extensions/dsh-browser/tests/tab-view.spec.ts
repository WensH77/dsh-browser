import { describe, expect, it } from 'vitest'
import { approvalsForTab, grantsForTab, opsForTab, pendingTabIds, revocationForTab, tabLabel } from '../src/panel/tab-view.ts'
import type { RecentOp } from '../src/shared/messages.ts'
import type { ApprovalRequest } from '../src/security/approval.ts'
import type { SessionGrant } from '../src/security/session-allowance.ts'

const tab = (tabId: number, title: string) => ({ tabId, windowId: 1, title, url: `https://example.com/${tabId}` })
const labels = [tab(1, 'Orders'), tab(2, 'Orders')]
const approval = (tabId?: number): ApprovalRequest => ({ id: `a-${tabId}`, kind: 'action', action: 'browser_eval', summary: 'eval', origins: [], canTrust: false, tabId })
const op = (tabId?: number): RecentOp => ({ id: `o-${tabId}`, name: 'browser_eval', args: {}, state: 'done', startedAt: 1, tabId })
const grant = (tabId?: number): SessionGrant => ({ action: 'browser_eval', key: 'browser_eval', grantedAt: 1, tabId })

describe('panel tab view', () => {
  it('disambiguates duplicate tab titles with the tab id', () => {
    expect(tabLabel(labels[0]!, labels)).toBe('Orders #1')
    expect(tabLabel(tab(3, 'Unique'), [...labels, tab(3, 'Unique')])).toBe('Unique')
  })

  it('lights every tab that has a pending approval', () => {
    expect([...pendingTabIds([approval(1), approval(2), approval()])]).toEqual([1, 2])
  })

  it('filters approvals, operations and grants by selected tab in multi-tab mode', () => {
    expect(approvalsForTab([approval(1), approval(2), approval()], true, 1).map((item) => item.id)).toEqual(['a-1', 'a-undefined'])
    expect(opsForTab([op(1), op(2), op()], true, 2).map((item) => item.id)).toEqual(['o-2'])
    expect(grantsForTab([grant(1), grant(2), grant()], true, 1).map((item) => item.key)).toHaveLength(2)
  })

  it('keeps the single-tab view unchanged', () => {
    expect(approvalsForTab([approval(1), approval(2)], false, 1)).toHaveLength(2)
    expect(opsForTab([op(1), op(2)], false, 1)).toHaveLength(2)
    expect(grantsForTab([grant(1), grant(2)], false, 1)).toHaveLength(2)
  })

  it('shows a revocation only under the tab it belongs to', () => {
    const revocation = { reason: 'closed' as const, count: 1, tabId: 1 }
    expect(revocationForTab(revocation, true, 1)).toEqual(revocation)
    expect(revocationForTab(revocation, true, 2)).toBeNull()
    expect(revocationForTab(revocation, false, 2)).toEqual(revocation)
  })
})
