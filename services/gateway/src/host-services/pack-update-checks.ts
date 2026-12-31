// pack-update-checks.ts: ask pack remotes for updates on a schedule. It only looks: an update is
// installed by a person, or by the pack's own `auto_update` hook once that is allowed.
import { checksPackUpdates, type PackCheck } from '@farmslot/protocol';
import { isGitPackSource } from '@farmslot/protocol/node/farmslot-home';
import { readPackChecks } from '@farmslot/slot-config';

import { type InstalledPack, installedPacks } from './installed-packs.js';
import type { ProjectOperations } from './project-operations.js';

const MINUTE = 60_000;
const CHECK_EVERY_MS = 6 * 60 * MINUTE;
const LOOK_EVERY_MS = 15 * MINUTE;
/** Per pack: ten seconds per remote, two at a time, at most 21 remotes. */
const CHECK_TIMEOUT_MS = 5 * MINUTE;

/** One project of each pack whose last attempt is older than `everyMs`. */
export function projectsDueForCheck(
  packs: Readonly<Record<string, InstalledPack>>,
  checks: Readonly<Record<string, PackCheck>>,
  now: number,
  everyMs = CHECK_EVERY_MS,
): string[] {
  return Object.entries(packs).flatMap(([name, { source, origin, preferences, projects }]) => {
    const remote = origin ? origin.kind === 'git' : isGitPackSource(source);
    const last = Date.parse(checks[name]?.lastAttemptAt ?? '');
    const waiting = Number.isFinite(last) && now - last < everyMs;
    return remote && checksPackUpdates(preferences) && !waiting ? projects.slice(0, 1) : [];
  });
}

export class PackUpdateChecks {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Two checks at once would each write the results file from an old copy. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Keeps the farms of one team from asking the same host at the same moment. */
  private readonly everyMs = CHECK_EVERY_MS + Math.random() * 30 * MINUTE;

  constructor(
    private readonly operations: ProjectOperations,
    private readonly onChecked: () => void,
  ) {}

  start(): void {
    this.arm(MINUTE + Math.random() * 4 * MINUTE);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(ms: number): void {
    this.timer = setTimeout(() => {
      this.arm(LOOK_EVERY_MS);
      this.checkDue().catch((error: unknown) =>
        console.error('[pack-update-checks] scheduled check failed:', error),
      );
    }, ms);
    this.timer.unref();
  }

  private async checkDue(): Promise<void> {
    const asked = new Set<string>();
    // Read again each time: checks of a slow pack take minutes, and a switch may turn off meanwhile.
    const next = () =>
      projectsDueForCheck(installedPacks(), readPackChecks(), Date.now(), this.everyMs).find(
        (project) => !asked.has(project),
      );
    // One child per pack: a slow pack costs its own answer, not those of the others.
    for (let project = next(); project; project = next()) {
      asked.add(project);
      await this.check(project).catch((error: unknown) =>
        console.error(`[pack-update-checks] check of ${project} failed:`, error),
      );
    }
  }

  /** Ask now. A check of the same project already on its way answers both callers. */
  check(project: string): Promise<void> {
    const known = this.inFlight.get(project);
    if (known) return known;
    const run = () =>
      this.operations.run(
        () => ({ kind: 'check', projects: [project] }),
        CHECK_TIMEOUT_MS,
        () => this.onChecked(),
      );
    const checked = this.tail.then(run, run).finally(() => this.inFlight.delete(project));
    // The next check starts whether this one succeeded or not; its callers see a failure.
    this.tail = checked;
    this.inFlight.set(project, checked);
    return checked;
  }
}
