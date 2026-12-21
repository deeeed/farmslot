/** A run of one tier; `scope` limits it to one machine. */
interface Run {
  scope?: string;
  done: Promise<void>;
}

/**
 * Runs that never overlap. A request the current run already covers joins it; any other waits for
 * one run after it, shared by everyone who asked meanwhile. `start` must not reject.
 */
export class SerialRuns {
  private active: Run | undefined;
  private next: Run | undefined;

  constructor(private readonly start: (scope?: string) => Promise<void>) {}

  /** A scheduled run; skipped while another one is running. */
  tick(): void {
    if (!this.active && !this.next) void this.request();
  }

  /** `fresh`: what changed must be seen by a run that starts from now on, not by the current one. */
  request(scope?: string, fresh = false): Promise<void> {
    const { active, next } = this;
    if (!active && !next) return this.begin(scope);
    if (active && !fresh && (active.scope === undefined || active.scope === scope))
      return active.done;
    if (next) {
      if (next.scope !== scope) next.scope = undefined;
      return next.done;
    }
    const queued: Run = { scope, done: Promise.resolve() };
    queued.done = (active?.done ?? Promise.resolve()).then(() => {
      this.next = undefined;
      return this.begin(queued.scope);
    });
    this.next = queued;
    return queued.done;
  }

  private begin(scope?: string): Promise<void> {
    const run: Run = { scope, done: Promise.resolve() };
    this.active = run;
    run.done = this.start(scope).finally(() => {
      this.active = undefined;
    });
    return run.done;
  }
}
