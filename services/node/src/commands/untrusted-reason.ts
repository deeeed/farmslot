/** A geometry event follows its frames within milliseconds, unless the helper is gone. */
const EVENT_WAIT_MS = 250;

/**
 * Why a picture is untrusted, for one geometry generation. Frames and the events that explain
 * them come through different pipes, so either may be first.
 */
export class UntrustedReason {
  private readonly waiting = new Set<() => void>();

  constructor(
    private geomGen: number,
    private reason: string | undefined,
  ) {}

  /** Returns true when the reason changed. */
  report(geomGen: number, reason: string | undefined): boolean {
    const changed = reason !== this.reason;
    this.geomGen = geomGen;
    this.reason = reason;
    for (const wake of [...this.waiting]) wake();
    return changed;
  }

  /** The reason for the picture `source` shows now; undefined when the helper gave none. */
  async of(source: { readonly geomGen: number }): Promise<string | undefined> {
    if (source.geomGen !== this.geomGen) await this.nextReport();
    return source.geomGen === this.geomGen ? this.reason : undefined;
  }

  private nextReport(): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, EVENT_WAIT_MS);
      this.waiting.add(wake);
    });
  }
}
