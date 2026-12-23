import type { ApprovalDecision, ApprovalPrompt, ApprovalRequest } from '../security/approval.ts'

export type ApprovalRequestResult =
  | { status: 'decision'; decision: ApprovalDecision }
  | { status: 'unavailable' | 'timed-out' | 'cancelled' }

interface PendingApproval {
  request: ApprovalRequest
  windowId: number
  resolve: (result: ApprovalRequestResult) => void
  timer: ReturnType<typeof setTimeout>
}

interface ApprovalCoordinatorCallbacks {
  /**
   * Render the card. The boolean is "a card is now visible", not "the request
   * was handled": `false` is what makes {@link ApprovalCoordinatorCallbacks.notify}
   * the reminder instead of a duplicate of the card.
   */
  deliver: (request: ApprovalRequest) => boolean
  notify: (request: ApprovalRequest, windowId: number) => void
  clearNotification: (id: string) => void
  /**
   * Called instead of {@link ApprovalCoordinatorCallbacks.clearNotification}
   * when the window elapsed with no answer, so the reminder can be turned into
   * a "this expired" note rather than disappearing without a trace. The window
   * id travels with it: the pending entry is gone, and a click on that note
   * must still be able to bring the right window forward.
   */
  expired?: (request: ApprovalRequest, windowId: number) => void
  resolved: (id: string) => void
}

/** Time allowed for a user to reopen the panel and decide. */
export const APPROVAL_TIMEOUT_MS = 60_000

/** Own pending approvals independently of the side panel's lifetime. */
export class ApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>()

  constructor(
    private readonly callbacks: ApprovalCoordinatorCallbacks,
    private readonly timeoutMs = APPROVAL_TIMEOUT_MS,
  ) {}

  request(
    prompt: ApprovalPrompt,
    signal: AbortSignal,
    windowId: number,
    sessionId?: string,
    tabId?: number,
  ): Promise<ApprovalRequestResult> {
    if (signal.aborted) return Promise.resolve({ status: 'cancelled' })
    const request: ApprovalRequest = {
      ...prompt,
      id: crypto.randomUUID(),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(tabId === undefined ? {} : { tabId }),
    }
    return new Promise((resolve) => {
      const onAbort = (): void => { this.settle(request.id, { status: 'cancelled' }) }
      const resolveWithCleanup = (result: ApprovalRequestResult): void => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const timer = setTimeout(() => { this.settle(request.id, { status: 'timed-out' }) }, this.timeoutMs)
      this.pending.set(request.id, { request, windowId, resolve: resolveWithCleanup, timer })
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        this.settle(request.id, { status: 'cancelled' })
        return
      }
      if (!this.callbacks.deliver(request)) this.callbacks.notify(request, windowId)
    })
  }

  respond(id: string, decision: ApprovalDecision): void {
    this.settle(id, { status: 'decision', decision })
  }

  cancelAll(sessionId?: string, tabId?: number): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if ((sessionId === undefined || pending.request.sessionId === sessionId)
        && (tabId === undefined || pending.request.tabId === tabId)) {
        this.settle(id, { status: 'cancelled' })
      }
    }
  }

  windowId(id: string): number | undefined {
    return this.pending.get(id)?.windowId
  }

  private settle(id: string, result: ApprovalRequestResult): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (result.status !== 'decision') {
      console.warn('[dsh-browser] approval', id, 'settled', result.status)
    }
    pending.resolve(result)
    if (result.status === 'timed-out' && this.callbacks.expired !== undefined) {
      this.callbacks.expired(pending.request, pending.windowId)
    } else {
      this.callbacks.clearNotification(id)
    }
    this.callbacks.resolved(id)
  }
}
