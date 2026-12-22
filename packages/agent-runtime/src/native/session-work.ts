// Follows the Observable Work unit of each live chat's worktree, so its row can show progress
// without the agent being asked. It only watches and reads: the unit's owner is its one writer.
import { existsSync, type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

import type { NativeSessionInfo, NativeSessionObservableWork } from '@farmslot/protocol';

import { SNAPSHOT_FILE, WORK_ID } from '../observable-work/index.js';

import { worktreeIdentity, WorktreeUnits } from './session-work-unit.js';

/** One write renames several files into place; clients are told once. */
const SETTLE_MS = 150;
/** A watch can miss events, so a list re-reads a worktree this long after its last read. */
const TTL_MS = 15_000;
const MAX_WORKTREES = 256;
/** Open units watched per worktree; a session works on one, or a few when it splits its task. */
const MAX_UNIT_WATCHES = 16;

const ROOT = 'root';
const TARGET = 'target';
const COMMITS = 'commits';
const CONFIG = 'config';

type WorkRow = Pick<
  NativeSessionInfo,
  'cwd' | 'state' | 'startedAt' | 'workerManaged' | 'observableWorkElsewhere'
>;

/** A run worker already reports its own checklist, and an ended session has no current work. */
const isLive = ({ cwd, state, workerManaged, observableWorkElsewhere }: WorkRow) =>
  !workerManaged &&
  !observableWorkElsewhere &&
  state !== 'closed' &&
  state !== 'failed' &&
  path.isAbsolute(cwd);

/** One directory's units, their watches, and the owners whose lists show it. */
class WatchedWorktree {
  readonly scopes = new Set<string>();
  units?: WorktreeUnits;
  private readonly watchers = new Map<string, { target: string; watcher: FSWatcher }>();
  /** What to read next: `ROOT`, `TARGET`, or the unit ids whose files changed. */
  private due = new Set<string>([ROOT, TARGET]);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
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

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.keepWatches(() => false);
  }

  private refresh(): Promise<void> {
    this.pending ??= this.read()
      .catch((error: unknown) => {
        // The chat's row must not depend on its units. The next event or list reads them again.
        console.warn(`[session-work] units not read: ${String(error)}`);
      })
      .finally(() => {
        this.checkedAt = Date.now();
        this.pending = undefined;
        if (this.due.size) this.schedule();
      });
    return this.pending;
  }

  private async read(): Promise<void> {
    const { due } = this;
    this.due = new Set();
    const first = this.checkedAt === -Infinity;
    const before = this.units?.signature();
    if (!this.units) {
      const identity = await worktreeIdentity(this.cwd);
      if (!identity || this.closed) return;
      this.units = new WorktreeUnits(identity);
    }
    const { units } = this;
    this.watchRoot(units.identity.root);
    if (due.has(ROOT)) await units.discover();
    await units.read([...due].filter((key) => WORK_ID.test(key)));
    await this.watchUnits(units);
    await units.verify(this.watchProofs(units) || due.has(TARGET));
    if (this.closed) this.keepWatches(() => false);
    else if (!first && units.signature() !== before) this.changed();
  }

  /**
   * Watches the units that can still change, then reads those just watched: a unit's directory
   * exists before its first snapshot, whose arrival the root's watch does not report.
   */
  private async watchUnits(units: WorktreeUnits): Promise<void> {
    const { root } = units.identity;
    const wanted = () => units.openIds().slice(0, MAX_UNIT_WATCHES);
    await units.read(wanted().filter((id) => this.watch(id, path.join(root, id), SNAPSHOT_FILE)));
    const open = new Set(wanted());
    this.keepWatches((key) => !WORK_ID.test(key) || open.has(key));
  }

  /** Watches what a shown proof has to match. True when a watch on its target is new. */
  private watchProofs(units: WorktreeUnits): boolean {
    const { gitDir, commonDir } = units.identity;
    const evidence = units.evidenceDirectories();
    this.keepWatches((key) =>
      key === COMMITS || key === CONFIG
        ? evidence.length > 0
        : !path.isAbsolute(key) || evidence.includes(key),
    );
    if (!evidence.length) return false;
    for (const directory of evidence) this.watch(directory, directory);
    const commits = this.watch(COMMITS, path.join(gitDir, 'logs'), 'HEAD');
    return this.watch(CONFIG, commonDir, 'config') || commits;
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
    const subject = key === COMMITS || key === CONFIG ? TARGET : key;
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
    const live = new Set(rows.filter(isLive).map(({ cwd }) => cwd));
    for (const [cwd, worktree] of this.worktrees) {
      if (live.has(cwd) || !worktree.scopes.delete(scope) || worktree.scopes.size) continue;
      this.release(cwd, worktree);
    }
    return Promise.all(rows.map((row) => this.row(row, scope)));
  }

  /** One session's row, as `list` gives it. */
  async row<T extends WorkRow>(
    row: T,
    scope: string,
  ): Promise<T & { observableWork?: NativeSessionObservableWork }> {
    if (!isLive(row)) return row;
    const units = await this.follow(row.cwd, scope).current();
    const observableWork = units?.summary(Date.parse(row.startedAt ?? '') || 0);
    return observableWork ? { ...row, observableWork } : row;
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
