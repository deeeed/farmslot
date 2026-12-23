/** A geometry event follows its frames within milliseconds, unless the helper is gone. */
const EVENT_WAIT_MS = 250;
/** Frames still on their way are of the last geometries only. */
const REMEMBERED = 8;

/**
 * Why pictures are untrusted, by geometry generation. Frames and the events that explain them
 * come through different pipes, so either may be first, and a reason is only ever given for the
 * generation it was reported for.
 */
export class UntrustedReasons {
  private readonly reasons = new Map<number, string | undefined>();
  private readonly waiting = new Map<() => void, number>();
  private latest: string | undefined;

  /** Returns true when the reason differs from that of the geometry before. */
  report(geomGen: number, reason: string | undefined): boolean {
    const changed = reason !== this.latest;
    this.latest = reason;
    this.reasons.delete(geomGen);
    this.reasons.set(geomGen, reason);
    const [oldest] = this.reasons.keys();
    if (oldest !== undefined && this.reasons.size > REMEMBERED) this.reasons.delete(oldest);
    for (const [wake, wanted] of [...this.waiting]) if (wanted === geomGen) wake();
    return changed;
  }

  /** Undefined when the helper gave no reason for this geometry. */
  async of(geomGen: number): Promise<string | undefined> {
    if (!this.reasons.has(geomGen)) await this.reported(geomGen);
    return this.reasons.get(geomGen);
  }

  private reported(geomGen: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, EVENT_WAIT_MS);
      this.waiting.set(wake, geomGen);
    });
  }
}
