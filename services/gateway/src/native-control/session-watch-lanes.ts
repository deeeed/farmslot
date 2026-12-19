// Per-watch serialization and tracked retry timers for the session watch engine.

/**
 * Runs each watch's operations one at a time, in arrival order, so a fire, a delivery, a cancel
 * and a prune of the same watch never interleave across their awaits.
 */
export class WatchLanes {
  private readonly lanes = new Map<string, Promise<unknown>>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Set<Promise<unknown>>();

  /** The operation's own result or failure; the lane itself always moves on. */
  run<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(id) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = Promise.allSettled([result]);
    this.lanes.set(id, settled);
    this.pending.add(settled);
    void settled.then(() => {
      this.pending.delete(settled);
      if (this.lanes.get(id) === settled) this.lanes.delete(id);
    });
    return result;
  }

  /** Counts background work (a read before it enters a lane) toward `idle()`. */
  track(work: Promise<unknown>): void {
    const settled = Promise.allSettled([work]);
    this.pending.add(settled);
    void settled.then(() => this.pending.delete(settled));
  }

  /** Resolves once every operation queued so far, and any it queued in turn, has finished. */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** One retry timer per watch; arming again replaces it. */
  retry(id: string, delayMs: number, again: () => void): void {
    this.clearRetry(id);
    const timer = setTimeout(() => {
      this.retries.delete(id);
      again();
    }, delayMs);
    timer.unref();
    this.retries.set(id, timer);
  }

  clearRetry(id: string): void {
    const timer = this.retries.get(id);
    if (timer) clearTimeout(timer);
    this.retries.delete(id);
  }

  clearAllRetries(): void {
    for (const id of [...this.retries.keys()]) this.clearRetry(id);
  }

  hasRetry(id: string): boolean {
    return this.retries.has(id);
  }
}
