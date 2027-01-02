// Follows the Observable Work units of each live chat, so its row can show progress
// without the agent being asked. It only watches and reads: the unit's owner is its one writer.
import { existsSync, type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

import type {
  NativeSessionInfo,
  NativeSessionObservableWork,
  NativeSessionWorkReadResult,
} from '@farmslot/protocol';

import {
  sessionWorkRoot,
  SNAPSHOT_FILE,
  WORK_ID,
  workStoreId,
  worktreeStoreId,
} from '../observable-work/index.js';

import { readWorkDetail, type WorkReadRequest } from './session-work-detail.js';
import { WorktreeUnits } from './session-work-unit.js';
import { worktreeIdentity } from './session-work-worktree.js';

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
  'id' | 'cwd' | 'state' | 'startedAt' | 'workerManaged' | 'observableWorkStore' | 'lastTurnEndedAt'
>;

/** Where one live session's units are. */
interface WorkSource {
  key: string;
  cwd: string;
  /** Absent for a session launched before each had its own: it reports to its worktree's root. */
  sessionRoot?: string;
  /** In a shared root, what was last touched before this session is another one's. */
  since: number;
}

/**
 * Undefined for a run worker, which already reports its own checklist, for an ended session, which
 * has no current work, and for one launched with a root or state directory that is not known here.
 */
function sourceOf(row: WorkRow, ownStore: string): WorkSource | undefined {
  const { id, cwd, state, startedAt, workerManaged, observableWorkStore: reported } = row;
  if (workerManaged || state === 'closed' || state === 'failed' || !path.isAbsolute(cwd))
    return undefined;
  if (reported === undefined || reported === ownStore)
    return { key: cwd, cwd, since: Date.parse(startedAt ?? '') || 0 };
  const sessionRoot = sessionWorkRoot(id);
  return reported === workStoreId({ OBSERVABLE_WORK_ROOT: sessionRoot })
    ? { key: JSON.stringify([cwd, sessionRoot]), cwd, sessionRoot, since: 0 }
    : undefined;
}

/** One root's units, their watches, and the owners whose lists show it. */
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
  /** When the last complete read of the root began: it has all that was written before. */
  private rootReadAt = -Infinity;
  private closed = false;

  constructor(
    private readonly source: Pick<WorkSource, 'cwd' | 'sessionRoot'>,
    private readonly changed: () => void,
  ) {}

  /**
   * Waits only for the first read, and for one that has all that was written before `since`; any
   * other answers at once and refreshes behind.
   */
  async current(since?: number): Promise<WorktreeUnits | undefined> {
    if (this.checkedAt === -Infinity) await this.refresh();
    if (since !== undefined && this.rootReadAt <= since) await this.recheck(ROOT);
    else if (Date.now() - this.checkedAt > TTL_MS) {
      this.due.add(ROOT).add(TARGET);
      void this.refresh();
    }
    return this.units;
  }

  /** Reads HEAD again, for a caller that saw another one than the proofs were checked against. */
  recheckTarget(): Promise<void> {
    return this.recheck(TARGET);
  }

  private async recheck(key: string): Promise<void> {
    this.due.add(key);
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
    const startedAt = Date.now();
    this.pending = this.read(due)
      .then(() => {
        if (due.has(ROOT)) this.rootReadAt = startedAt;
      })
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
      const { cwd, sessionRoot } = this.source;
      // Most sessions never open a unit: Git is asked once this one's root is there.
      if (sessionRoot && !existsSync(sessionRoot)) return this.watchRoot(sessionRoot);
      const identity = await worktreeIdentity(cwd, sessionRoot);
      if (!identity || this.closed) return;
      this.units = new WorktreeUnits(identity);
    }
    const { units } = this;
    this.watchRoot(units.identity.root);
    if (due.has(ROOT) && (await units.discover())) this.schedule(ROOT);
    await units.read([...due].filter((key) => WORK_ID.test(key)));
    await this.watchUnits(units);
    await this.findCheckout(units);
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

  /** The directory of a session's own root can become a checkout later, or Git timed out before. */
  private async findCheckout(units: WorktreeUnits): Promise<void> {
    const { cwd, sessionRoot } = this.source;
    if (units.identity.git || !sessionRoot) return;
    units.identity = (await worktreeIdentity(cwd, sessionRoot)) ?? units.identity;
  }

  /** Watches what a shown proof has to match, and the commit a past one was made for. */
  private watchProofs(units: WorktreeUnits): void {
    const { git } = units.identity;
    const evidence = units.evidenceDirectories();
    const proven = units.hasProof();
    this.keepWatches((key) =>
      TARGET_WATCHES.has(key) ? proven : !path.isAbsolute(key) || evidence.includes(key),
    );
    if (!proven) return;
    for (const directory of evidence) this.watch(directory, directory);
    if (!git) return;
    this.watch(COMMITS, path.join(git.gitDir, 'logs'), 'HEAD');
    this.watch(CONFIG, git.commonDir, 'config');
    this.watch(OWN_CONFIG, git.gitDir, 'config.worktree');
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
   * The complete list of one owner's sessions, each live one with its current unit. Roots the
   * owner no longer has a live session for are let go.
   */
  async list<T extends WorkRow>(
    rows: readonly T[],
    scope: string,
  ): Promise<(T & { observableWork?: NativeSessionObservableWork })[]> {
    const ownStore = worktreeStoreId();
    const live = new Set(rows.map((row) => sourceOf(row, ownStore)?.key));
    for (const [key, worktree] of this.worktrees) {
      if (live.has(key) || !worktree.scopes.delete(scope) || worktree.scopes.size) continue;
      this.release(key, worktree);
    }
    return Promise.all(rows.map((row) => this.withWork(row, scope, ownStore)));
  }

  /**
   * One session's row, as `list` gives it. Between turns it has all the last turn wrote: what a
   * parent hears about that turn depends on it. Only the first read after a turn waits for that.
   */
  async row<T extends WorkRow>(
    row: T,
    scope: string,
  ): Promise<T & { observableWork?: NativeSessionObservableWork }> {
    const ended = row.state === 'idle' && row.lastTurnEndedAt;
    return this.withWork(row, scope, worktreeStoreId(), ended ? Date.parse(ended) : undefined);
  }

  private async withWork<T extends WorkRow>(
    row: T,
    scope: string,
    ownStore: string,
    since?: number,
  ): Promise<T & { observableWork?: NativeSessionObservableWork }> {
    const source = sourceOf(row, ownStore);
    if (!source) return row;
    const units = await this.follow(source, scope).current(since);
    const observableWork = units?.summary(source.since);
    return observableWork ? { ...row, observableWork } : row;
  }

  /** Everything about the unit `row` shows, or another one, and one of its artifacts when named. */
  async detail(
    row: WorkRow,
    scope: string,
    request: WorkReadRequest = {},
  ): Promise<NativeSessionWorkReadResult> {
    const source = sourceOf(row, worktreeStoreId());
    if (!source) return { work: null };
    const worktree = this.follow(source, scope);
    const units = await worktree.current();
    if (!units) return { work: null };
    return readWorkDetail(units, source.since, () => worktree.recheckTarget(), request);
  }

  private follow(source: WorkSource, scope: string): WatchedWorktree {
    const { key } = source;
    const worktree =
      this.worktrees.get(key) ??
      new WatchedWorktree(source, () => {
        for (const listener of [...this.listeners]) listener();
      });
    worktree.scopes.add(scope);
    // Map order is recency order, so the least recently listed root is let go first.
    this.worktrees.delete(key);
    this.worktrees.set(key, worktree);
    const [oldest] = this.worktrees;
    if (this.worktrees.size > MAX_WORKTREES && oldest) this.release(...oldest);
    return worktree;
  }

  private release(key: string, worktree: WatchedWorktree): void {
    worktree.close();
    this.worktrees.delete(key);
  }
}

/** Shared by every observation and read in this process, so a worktree is followed once. */
export const sessionWork = new SessionWorkObserver();
