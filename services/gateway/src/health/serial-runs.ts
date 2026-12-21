/** A run of one tier; `scope` limits it to one machine. */
interface Run {
  scope?: string;
  done: Promise<void>;
}

const covers = (run: Run, scope?: string) => run.scope === undefined || run.scope === scope;

/**
 * Runs that never overlap. A request joins a run that covers it: the current one, or one still
 * waiting. Otherwise it waits for a run of its own scope, so asking for one machine never checks
 * the others. `start` must not reject.
 */
export class SerialRuns {
  private active: Run | undefined;
  private readonly waiting: Run[] = [];
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly start: (scope?: string) => Promise<void>) {}

  /** A scheduled run of everything; skipped while one is running or waiting. */
  tick(): void {
    void this.request();
  }

  /** `fresh`: what changed must be seen by a run that starts from now on, not by the current one. */
  request(scope?: string, fresh = false): Promise<void> {
    if (this.active && !fresh && covers(this.active, scope)) return this.active.done;
    const joined = this.waiting.find((run) => covers(run, scope));
    if (joined) return joined.done;
    const run: Run = { scope, done: Promise.resolve() };
    this.waiting.push(run);
    run.done = this.last.then(async () => {
      this.waiting.shift();
      this.active = run;
      try {
        await this.start(scope);
      } finally {
        this.active = undefined;
      }
    });
    this.last = run.done;
    return run.done;
  }
}
