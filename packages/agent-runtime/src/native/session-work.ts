// Follows the Observable Work unit of each live chat's worktree, so its row can show progress
// without the agent being asked. It only watches and reads: the unit's owner is its one writer.
import { existsSync, type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

import type {
  NativeSessionInfo,
  NativeSessionObservableWork,
  NativeSessionWorkReadResult,
} from '@farmslot/protocol';

import { SNAPSHOT_FILE, WORK_ID, worktreeStoreId } from '../observable-work/index.js';

import { readWorkDetail, type WorkReadRequest } from './session-work-detail.js';
import { worktreeIdentity, WorktreeUnits } from './session-work-unit.js';

/** One write renames several files into place; clients are told once. */
const SETTLE_MS = 150;
/** A watch can miss events, so a list re-reads a worktree this long after its last read. */
const TTL_MS = 15_000;
const MAX_WORKTREES = 256;

const ROOT = 'root';
const TARGET = 'target';
const COMMITS = 'commits';
const CONFIG = 'config';
const OWN_CONFIG = 'own-config';
/** What decides the repository and commit a proof has to match. */
const TARGET_WATCHES = new Set([COMMITS, CONFIG, OWN_CONFIG]);

type WorkRow = Pick<
  NativeSessionInfo,
  'cwd' | 'state' | 'startedAt' | 'workerManaged' | 'observableWorkStore'
>;

/** A run worker already reports its own checklist, and an ended session has no current work. */
const isLive = ({ cwd, state, workerManaged, observableWorkStore }: WorkRow, ownStore: string) =>
  !workerManaged &&
  // Launched with a root or state directory of its own: no unit read here is known to be its.
  (observableWorkStore === undefined || observableWorkStore === ownStore) &&
  state !== 'closed' &&
  state !== 'failed' &&
  path.isAbsolute(cwd);

const startOf = ({ startedAt }: WorkRow) => Date.parse(startedAt ?? '') || 0;

/** One directory's units, their watches, and the owners whose lists show it. */
class WatchedWorktree {
  readonly scopes = new Set<string>();
  units?: WorktreeUnits;
  private readonly watchers = new Map<string, { target: string; watcher: FSWatcher }>();
  /** What to read next: `ROOT`, `TARGET`, or the unit ids whose files changed. */
  private due = new Set<string>([ROOT, TARGET]);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  /** When everything was last read; a single unit's change does not count. */
  private checkedAt = -Infinity;
  private closed = false;

  constructor(
    private readonly cwd: string,
    private readonly changed: () => void,
  ) {}

  /** Waits only for the first read; later ones answer at once and refresh behind. */
  async current(): Promise<WorktreeUnits | undefined> {
    if (this.checkedAt === -Infinity) await this.refresh();
    else if (Date.now() - this.checkedAt > TTL_MS) {
      this.due.add(ROOT).add(TARGET);
      void this.refresh();
    }
    return this.units;
  }

  /** Reads HEAD again, for a caller that saw another one than the proofs were checked against. */
  async recheckTarget(): Promise<void> {
    this.due.add(TARGET);
    // A read under way took its list of what to read before this.
    if (this.pending) await this.pending;
    await this.refresh();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.keepWatches(() => false);
  }

  private refresh(): Promise<void> {
    if (this.pending) return this.pending;
    const { due } = this;
    this.due = new Set();
    this.pending = this.read(due)
      .catch((error: unknown) => {
        // The chat's row must not depend on its units. The next event or list reads them again.
        console.warn(`[session-work] units not read: ${String(error)}`);
      })
      .finally(() => {
        if (due.has(ROOT) && due.has(TARGET)) this.checkedAt = Date.now();
        this.pending = undefined;
        if (this.due.size) this.schedule();
      });
    return this.pending;
  }

  private async read(due: ReadonlySet<string>): Promise<void> {
    const first = this.checkedAt === -Infinity;
    const before = this.units?.signature();
    if (!this.units) {
      const identity = await worktreeIdentity(this.cwd);
      if (!identity || this.closed) return;
      this.units = new WorktreeUnits(identity);
    }
    const { units } = this;
    this.watchRoot(units.identity.root);
    if (due.has(ROOT) && (await units.discover())) this.schedule(ROOT);
    await units.read([...due].filter((key) => WORK_ID.test(key)));
    await this.watchUnits(units);
    this.watchProofs(units);
    await units.verify({
      target: due.has(TARGET),
      evidence: due.has(TARGET) || [...due].some((key) => path.isAbsolute(key)),
    });
    if (this.closed) this.keepWatches(() => false);
    else if (!first && units.signature() !== before) this.changed();
  }

  /**
   * Watches the units a session can show, then reads those just watched: a unit's directory
   * exists before its first snapshot, whose arrival the root's watch does not report.
   */
  private async watchUnits(units: WorktreeUnits): Promise<void> {
    const { root } = units.identity;
    const added = units
      .watchedIds()
      .filter((id) => this.watch(id, path.join(root, id), SNAPSHOT_FILE));
    await units.read(added);
    const watched = new Set(units.watchedIds());
    this.keepWatches((key) => !WORK_ID.test(key) || watched.has(key));
  }

  /** Watches what a shown proof has to match. */
  private watchProofs(units: WorktreeUnits): void {
    const { gitDir, commonDir } = units.identity;
    const evidence = units.evidenceDirectories();
    this.keepWatches((key) =>
      TARGET_WATCHES.has(key)
        ? evidence.length > 0
        : !path.isAbsolute(key) || evidence.includes(key),
    );
    if (!evidence.length) return;
    for (const directory of evidence) this.watch(directory, directory);
    this.watch(COMMITS, path.join(gitDir, 'logs'), 'HEAD');
    this.watch(CONFIG, commonDir, 'config');
    this.watch(OWN_CONFIG, gitDir, 'config.worktree');
  }

  /** The root appears with the first unit; until then its closest existing parent is watched. */
  private watchRoot(root: string): void {
    for (;;) {
      let target = root;
      let awaited: string | undefined;
      while (!existsSync(target)) {
        awaited = path.basename(target);
        target = path.dirname(target);
      }
      this.watch(ROOT, target, awaited);
      // Created between the check and the watch: no event will say so, look again.
      if (!awaited || !existsSync(path.join(target, awaited))) return;
    }
  }

  /**
   * Watches one directory, for one entry's name when given. True when the watch is new; an equal
   * one is kept.
   */
  private watch(key: string, target: string, name?: string): boolean {
    if (this.closed || this.watchers.get(key)?.target === target) return false;
    this.unwatch(key);
    const subject = TARGET_WATCHES.has(key) ? TARGET : key;
    try {
      const watcher = watch(target, { persistent: false }, (_event, file) => {
        if (!name || !file || file === name) this.schedule(subject);
      });
      watcher.on('error', () => this.unwatch(key));
      this.watchers.set(key, { target, watcher });
      // macOS delivers events only some time after this returns: look once more for a missed one.
      this.schedule(subject);
      return true;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The directory is gone or cannot be watched: the next list past the TTL reads it instead.
      this.unwatch(key);
      return false;
    }
  }

  private unwatch(key: string): void {
    this.watchers.get(key)?.watcher.close();
    this.watchers.delete(key);
  }

  private keepWatches(keep: (key: string) => boolean): void {
    for (const key of [...this.watchers.keys()]) if (!keep(key)) this.unwatch(key);
  }

  private schedule(key?: string): void {
    if (key) this.due.add(key);
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, SETTLE_MS).unref();
  }
}

export class SessionWorkObserver {
  private readonly worktrees = new Map<string, WatchedWorktree>();
  private readonly listeners = new Set<() => void>();

  /** Called when a followed unit changed. The last listener to leave ends every watch. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      if (this.listeners.delete(listener) && this.listeners.size === 0) this.close();
    };
  }

  close(): void {
    for (const worktree of this.worktrees.values()) worktree.close();
    this.worktrees.clear();
  }

  /**
   * The complete list of one owner's sessions, each live one with its worktree's current unit.
   * Directories the owner no longer has a live session in are let go.
   */
  async list<T extends WorkRow>(
    rows: readonly T[],
    scope: string,
  ): Promise<(T & { observableWork?: NativeSessionObservableWork })[]> {
    const ownStore = worktreeStoreId();
    const live = new Set(rows.filter((row) => isLive(row, ownStore)).map(({ cwd }) => cwd));
    for (const [cwd, worktree] of this.worktrees) {
      if (live.has(cwd) || !worktree.scopes.delete(scope) || worktree.scopes.size) continue;
      this.release(cwd, worktree);
    }
    return Promise.all(rows.map((row) => this.row(row, scope, ownStore)));
  }

  /** One session's row, as `list` gives it. */
  async row<T extends WorkRow>(
    row: T,
    scope: string,
    ownStore = worktreeStoreId(),
  ): Promise<T & { observableWork?: NativeSessionObservableWork }> {
    if (!isLive(row, ownStore)) return row;
    const units = await this.follow(row.cwd, scope).current();
    const observableWork = units?.shown(startOf(row))?.summary;
    return observableWork ? { ...row, observableWork } : row;
  }

  /** Everything about the unit `row` shows, and one of its artifacts when named. */
  async detail(
    row: WorkRow,
    scope: string,
    request: WorkReadRequest = {},
  ): Promise<NativeSessionWorkReadResult> {
    if (!isLive(row, worktreeStoreId())) return { work: null };
    const worktree = this.follow(row.cwd, scope);
    const units = await worktree.current();
    if (!units) return { work: null };
    return readWorkDetail(units, startOf(row), () => worktree.recheckTarget(), request);
  }

  private follow(cwd: string, scope: string): WatchedWorktree {
    const worktree =
      this.worktrees.get(cwd) ??
      new WatchedWorktree(cwd, () => {
        for (const listener of [...this.listeners]) listener();
      });
    worktree.scopes.add(scope);
    // Map order is recency order, so the least recently listed directory is let go first.
    this.worktrees.delete(cwd);
    this.worktrees.set(cwd, worktree);
    const [oldest] = this.worktrees;
    if (this.worktrees.size > MAX_WORKTREES && oldest) this.release(...oldest);
    return worktree;
  }

  private release(cwd: string, worktree: WatchedWorktree): void {
    worktree.close();
    this.worktrees.delete(cwd);
  }
}

/** Shared by every observation and read in this process, so a worktree is followed once. */
export const sessionWork = new SessionWorkObserver();
