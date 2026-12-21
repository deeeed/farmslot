/** One run of a tier: of everything, or of these machines only. */
interface Run {
  machines?: Set<string>;
  done: Promise<void>;
}

const covers = (run: Run, machine?: string) =>
  run.machines === undefined || (machine !== undefined && run.machines.has(machine));

/**
 * Runs that never overlap, with at most one waiting. A request joins the current run when that one
 * covers it, and the waiting run otherwise, which grows by exactly what was asked. So nobody waits
 * for more than two runs, and asking for one machine never checks the others. `start` must not
 * reject.
 */
export class SerialRuns {
  private active: Run | undefined;
  private next: Run | undefined;
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly start: (machines?: readonly string[]) => Promise<void>) {}

  /** A scheduled run of everything; skipped while one is running or waiting. */
  tick(): void {
    void this.request();
  }

  /** `fresh`: what changed must be seen by a run that starts from now on, not by the current one. */
  request(machine?: string, fresh = false): Promise<void> {
    if (this.active && !fresh && covers(this.active, machine)) return this.active.done;
    if (this.next) {
      if (machine === undefined) this.next.machines = undefined;
      else this.next.machines?.add(machine);
      return this.next.done;
    }
    const run: Run = {
      machines: machine === undefined ? undefined : new Set([machine]),
      done: Promise.resolve(),
    };
    this.next = run;
    run.done = this.last.then(async () => {
      this.next = undefined;
      this.active = run;
      try {
        await this.start(run.machines && [...run.machines]);
      } finally {
        this.active = undefined;
      }
    });
    this.last = run.done;
    return run.done;
  }
}
