/**
 * Coordinates pre-open async authentication/token prep with a WebSocket's `open`/`close` events.
 * Waiters are only allocated when auth actually needs to write to a still-connecting socket, so
 * closing an unopened socket never produces an unhandled rejection.
 */
export class SocketOpenGate {
  private opened = false;
  private closedError: Error | null = null;
  private waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  markOpen(): void {
    if (this.opened || this.closedError) return;
    this.opened = true;
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) waiter.resolve();
  }

  markClosed(reason = 'Connection closed'): void {
    if (this.closedError) return;
    this.closedError = new Error(reason);
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) waiter.reject(this.closedError);
  }

  /** Returns null synchronously once open; otherwise a promise settling on open or close. */
  wait(): Promise<void> | null {
    if (this.closedError) return Promise.reject(this.closedError);
    if (this.opened) return null;
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}
