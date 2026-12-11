import { randomUUID } from 'node:crypto';

interface PendingInterrupt {
  requestId: string;
  turn: number;
  resolve(): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * Claude's interrupt control request, at most one in flight. Each request is bound to the
 * adapter's turn number rather than a host command, because Claude also runs turns it starts
 * itself (a background task or teammate message wakes it) and those have no command.
 */
export function createClaudeInterruptControl(write: (message: unknown) => void) {
  let pending: PendingInterrupt | undefined;
  return {
    /** Sends the interrupt and settles on Claude's control acknowledgement. */
    request(turn: number): Promise<void> {
      if (pending) return Promise.reject(new Error('Claude interrupt acknowledgement is pending'));
      return new Promise<void>((resolve, reject) => {
        const requestId = `farmslot-interrupt:${randomUUID()}`;
        const timer = setTimeout(() => {
          pending = undefined;
          reject(new Error('Claude interrupt acknowledgement timed out'));
        }, 30_000);
        pending = { requestId, turn, resolve, reject, timer };
        try {
          write({
            type: 'control_request',
            request_id: requestId,
            request: { subtype: 'interrupt' },
          });
        } catch (error) {
          clearTimeout(timer);
          pending = undefined;
          reject(error);
        }
      });
    },
    /**
     * Settles the pending interrupt when `response` acknowledges it, calling `acknowledged` with
     * the turn it was sent for. Returns false for any other control response.
     */
    settle(response: Record<string, unknown>, acknowledged: (turn: number) => void): boolean {
      if (!pending || response.request_id !== pending.requestId) return false;
      const settled = pending;
      pending = undefined;
      clearTimeout(settled.timer);
      if (response.subtype !== 'success')
        settled.reject(new Error('Claude rejected the interrupt request'));
      else {
        acknowledged(settled.turn);
        settled.resolve();
      }
      return true;
    },
    /** Fails a pending interrupt when the process closes before acknowledging it. */
    close(error: Error): void {
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.reject(error);
      pending = undefined;
    },
  };
}
