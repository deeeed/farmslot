import { realpathSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import {
  resolveRetainedRunBundleRef,
  runBundleRecordPaths,
  runBundleRefs,
} from '@farmslot/run-bundle';

import { runNeedsExecutionStorage } from '../review-workspaces/storage-use.js';

import { isTaskDirectoryAdmitting, runTaskDirectories } from './store.js';
import { taskDirKey, taskPinRelease } from './task-pin-owners.js';
import { readTaskPins, retiredTaskPinsOf as retiredPins, type TaskPinEntry } from './task-pins.cjs';
export { readTaskPins, type TaskPinEntry };

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The one tag that keeps a run's storage in place. Archiving moves storage with a restore
 * manifest, so other tags (unsteered, perps, release, ...) no longer pin it: 222 runs were
 * held on the gateway's disk by an arbitrary tag (ADR-039 Amendment 3).
 */
export const RUN_RETENTION_KEEP_TAG = 'keep';

export type RunRetentionStore =
  | 'session-archives'
  | 'task-dirs'
  | 'task-pins'
  | 'review-workspaces'
  | 'native-sessions'
  | 'run-bundles';

export const retentionStoreAction = (store: string): 'deleted' | 'archived' =>
  store === 'task-pins' || store === 'review-workspaces' ? 'deleted' : 'archived';

export interface RunRetentionRoots {
  archiveRoot: string;
  runsDir: string;
  sessionArchive: (runId: string) => string;
  /** Farm-owned task roots; task directories elsewhere (slot checkouts) are never removed. */
  taskRoots: string[];
  taskPins: string;
  /** This gateway's own native and review-workspace roots; other nodes own theirs. */
  nativeSessions: string;
  reviewWorkspaces: string;
  bundles?: { id: string; root: string };
}

export type RunRetentionPaths = Record<RunRetentionStore, string[]>;

export interface RunRetentionPlan {
  runs: string[];
  /** Why the other runs keep their storage, counted per reason. */
  held: Record<string, number>;
  paths: RunRetentionPaths;
  stores: Record<RunRetentionStore, { entries: number; bytes: number }>;
}

/** `none`: no PR. `settled`: merged or closed. `unknown`: its state could not be read. */
export type RunPrState = 'none' | 'settled' | 'open' | 'unknown';

export interface RunRetentionContext {
  now: number;
  /** How long a settled run keeps its storage: `runBundleRetention.runRetentionDays` (ADR-039 Amendment 8). */
  ageMs: number;
  prState: (run: Run) => RunPrState;
  /** Why an unsettled run still reads this run's storage, if one does. */
  activeSource: (run: Run) => string | undefined;
}

const time = (value: string | undefined) => (value ? Date.parse(value) || 0 : 0);

export const runIsSettled = (run: Run) =>
  Boolean(run.archivedAt) || run.status === 'done' || run.status === 'cancelled';

/** Periodic bookkeeping (e.g. resource posture) keeps touching settled runs' updatedAt. */
export const runSettledAt = (run: Run) =>
  Math.max(time(run.completedAt), time(run.archivedAt)) || time(run.updatedAt);

function retentionAge(ageMs: number): string {
  const days = Number((ageMs / DAY_MS).toFixed(2));
  return days === 1 ? '1 day' : `${days} days`;
}

/** Why a run keeps its storage, or undefined when retention may remove it. */
export function runRetentionHold(
  run: Run,
  { now, ageMs, prState, activeSource }: RunRetentionContext,
): string | undefined {
  if (!runIsSettled(run)) return 'not done, cancelled or archived';
  if (run.tags?.includes(RUN_RETENTION_KEEP_TAG)) return 'tagged keep';
  if (runNeedsExecutionStorage(run)) return 'still needs its execution storage';
  if (run.backlogReconcilePending) return 'backlog reconciliation pending';
  const active = activeSource(run);
  if (active) return active;
  // Every run on an open PR keeps its storage, whatever its age (ADR-039 Amendment 8).
  const pr = prState(run);
  if (pr === 'open') return 'PR open';
  if (pr === 'unknown') return 'PR state unknown';
  if (now - runSettledAt(run) < ageMs) return `settled less than ${retentionAge(ageMs)} ago`;
  return undefined;
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** This node's review-workspace directory, at `<root>/<owner>/runs/<workspace>`. */
const reviewWorkspaceDirs = (run: Run) =>
  run.reviewWorkspace?.executionNodeId === 'local'
    ? [path.resolve(path.dirname(run.reviewWorkspace.checkoutPath))]
    : [];

/** Native worker state on this node: its agents' sessions and its review workspace's own. */
function nativeDirs(run: Run, nativeRoot: string): string[] {
  const sessions = (run.agentContexts ?? [])
    .flatMap((context) => [context.nativeSession, ...(context.nativeSessionHistory ?? [])])
    .flatMap((session) =>
      session?.executionNodeId === 'local' && session.stateDirectory
        ? [path.resolve(session.stateDirectory)]
        : [],
    );
  const workspace = reviewWorkspaceDirs(run)[0];
  if (workspace) {
    const owner = path.basename(path.dirname(path.dirname(workspace)));
    sessions.push(path.join(nativeRoot, 'workers', owner, path.basename(workspace)));
  }
  return sessions;
}

const bundleDigests = (run: Run, storeId: string) =>
  runBundleRefs(run).flatMap(({ ref }) => {
    const resolved = resolveRetainedRunBundleRef(run, ref);
    return resolved.storeId === storeId ? [resolved.bundleDigest] : [];
  });

/** Storage kinds a run references by path; session archives and task pins are found otherwise. */
type OwnedPathKind = Exclude<RunRetentionStore, 'session-archives' | 'task-pins'>;
const OWNED_PATH_KINDS: readonly OwnedPathKind[] = [
  'task-dirs',
  'review-workspaces',
  'native-sessions',
  'run-bundles',
];

/** The paths (bundle digests for run bundles) one run references, of one kind. */
function runPaths(kind: OwnedPathKind, run: Run, roots: RunRetentionRoots): string[] {
  if (kind === 'task-dirs') return runTaskDirectories(run);
  if (kind === 'review-workspaces') return reviewWorkspaceDirs(run);
  if (kind === 'native-sessions') return nativeDirs(run, roots.nativeSessions);
  return roots.bundles ? bundleDigests(run, roots.bundles.id) : [];
}

/** Whether retention may remove `file` of `kind` at all: only inside this gateway's own roots. */
function removablePath(kind: OwnedPathKind, file: string, roots: RunRetentionRoots): boolean {
  if (kind === 'task-dirs') return roots.taskRoots.some((root) => inside(root, file));
  if (kind === 'review-workspaces') return inside(roots.reviewWorkspaces, file);
  if (kind === 'native-sessions') return inside(path.join(roots.nativeSessions, 'workers'), file);
  return true;
}

type RunOwnedPaths = Omit<RunRetentionPaths, 'task-pins'>;

/**
 * The paths of `removed` that are removable, `wanted` and that `isKept` does not claim, in their
 * order. `isKept` may read every live run, so it is asked last.
 */
function ownedPaths(
  removed: Run[],
  isKept: (kind: OwnedPathKind, file: string) => boolean,
  roots: RunRetentionRoots,
  wanted: (file: string) => boolean = () => true,
): RunOwnedPaths {
  const owned = (kind: OwnedPathKind, pathsOf = (file: string) => [file]) =>
    [...new Set(removed.flatMap((run) => runPaths(kind, run, roots)))].flatMap((file) => {
      if (!removablePath(kind, file, roots)) return [];
      const paths = pathsOf(file).filter(wanted);
      return paths.length && !isKept(kind, file) ? paths : [];
    });
  const bundles = roots.bundles;
  return {
    'session-archives': removed.map((run) => roots.sessionArchive(run.id)).filter(wanted),
    'task-dirs': owned('task-dirs'),
    'review-workspaces': owned('review-workspaces'),
    'native-sessions': owned('native-sessions'),
    'run-bundles': bundles
      ? // The directory before its records; housekeeping archives records a crash leaves behind.
        owned('run-bundles', (digest) => [
          path.join(bundles.root, 'sha256', digest),
          ...runBundleRecordPaths(bundles.root, digest),
        ])
      : [],
  };
}

/** The run-owned paths of `removed` runs that no `kept` run references. */
export function runOwnedPaths(
  removed: Run[],
  kept: Run[],
  roots: RunRetentionRoots,
): RunOwnedPaths {
  const keep = new Map(
    OWNED_PATH_KINDS.map((kind) => [
      kind,
      new Set(kept.flatMap((run) => runPaths(kind, run, roots))),
    ]),
  );
  return ownedPaths(removed, (kind, file) => keep.get(kind)!.has(file), roots);
}

type OwnerIndex = Map<OwnedPathKind, Map<string, Run[]>>;

function indexOwners(runs: readonly Run[], roots: RunRetentionRoots): OwnerIndex {
  return new Map(
    OWNED_PATH_KINDS.map((kind) => {
      const owners = new Map<string, Run[]>();
      for (const run of runs)
        for (const file of new Set(runPaths(kind, run, roots))) {
          const list = owners.get(file);
          if (list) list.push(run);
          else owners.set(file, [run]);
        }
      return [kind, owners];
    }),
  );
}

/**
 * Which other runs reference a candidate's storage, for one retention pass, without recomputing
 * every run's paths for every candidate. Archived records are never changed in place (the store
 * replaces the object on each write), so their paths are indexed once. Live runs are changed in
 * place, so no path is reported unreferenced before every live run's paths are read again.
 *
 * `view(current, keeps).owned(run)` equals
 * `runOwnedPaths([run], [...stable, ...liveAtStart, ...current()].filter(keeps), roots)`.
 */
export class RetentionPathOwners {
  private readonly stable: OwnerIndex;
  /** Where to look first for a live owner; each hit is checked against the run as it is now. */
  private readonly hints: OwnerIndex;

  constructor(
    private readonly roots: RunRetentionRoots,
    stable: readonly Run[],
    private readonly liveAtStart: readonly Run[],
  ) {
    this.stable = indexOwners(stable, roots);
    this.hints = indexOwners(liveAtStart, roots);
  }

  /**
   * The kept runs: those of the pass and of `current` for which `keeps` holds. The live runs'
   * paths of a kind are read once, at the first question they decide, so take a new view after
   * anything may have changed them.
   */
  view(current: () => readonly Run[], keeps: (other: Run) => boolean): RetentionOwnersView {
    const liveFiles = new Map<OwnedPathKind, Set<string>>();
    const readLive = (kind: OwnedPathKind) => {
      const files = new Set<string>();
      for (const run of new Set([...this.liveAtStart, ...current()]))
        if (keeps(run)) for (const file of runPaths(kind, run, this.roots)) files.add(file);
      liveFiles.set(kind, files);
      return files;
    };
    const indexed = (kind: OwnedPathKind, file: string) =>
      Boolean(this.stable.get(kind)!.get(file)?.some(keeps)) ||
      Boolean(
        this.hints
          .get(kind)!
          .get(file)
          ?.some((run) => keeps(run) && runPaths(kind, run, this.roots).includes(file)),
      );
    const isKept = (kind: OwnedPathKind, file: string) =>
      indexed(kind, file) || (liveFiles.get(kind) ?? readLive(kind)).has(file);
    return {
      owned: (run, wanted) => ownedPaths([run], isKept, this.roots, wanted),
      keepsTaskDirectory: (dir) => isKept('task-dirs', dir),
      hasIndexedTaskOwner: (dir) => indexed('task-dirs', dir),
    };
  }
}

/** What kept runs reference, at one moment of a retention pass. */
export interface RetentionOwnersView {
  /**
   * The `wanted` paths (all by default) of `runOwnedPaths([run], kept, roots)` for the view's
   * kept runs. With none wanted, no live run is read.
   */
  owned(run: Run, wanted?: (file: string) => boolean): RunOwnedPaths;
  /** Whether a kept run references task directory `dir`. */
  keepsTaskDirectory(dir: string): boolean;
  /** True proves a kept run references `dir`; false proves nothing. Reads no other live run. */
  hasIndexedTaskOwner(dir: string): boolean;
}

/** Shared node-local eligibility, with this gateway's in-flight task admission guard. */
export function retiredTaskPinsOf(
  entries: readonly TaskPinEntry[],
  removedTaskDirs: ReadonlySet<string>,
  context: Pick<RunRetentionContext, 'now' | 'ageMs'>,
  pending: (dir: string) => boolean,
  present?: (pin: string) => Promise<boolean>,
  releasedTaskDirs?: ReadonlySet<string>,
): Promise<string[]> {
  return retiredPins(
    entries,
    removedTaskDirs,
    context,
    (dir) => pending(dir) || isTaskDirectoryAdmitting(dir),
    present,
    releasedTaskDirs,
  );
}

/**
 * A task pin serves one task directory for its lifetime and follows its run's retention
 * (ADR-039 Amendment 12): it goes once its run is released, even while the task directory still
 * exists, and a pin no run references goes once that directory is gone.
 */
export async function retiredTaskPins(
  pinRoot: string,
  removedTaskDirs: ReadonlySet<string>,
  context: Pick<RunRetentionContext, 'now' | 'ageMs'>,
  pendingTaskDirs: ReadonlySet<string> = new Set(),
  releasedTaskDirs: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const entries = await readTaskPins(pinRoot);
  if (!entries.length) return [];
  // Released dirs grow with run history; only those that could name one of these pins are
  // resolved, and dropping one only keeps a pin longer. Kept dirs are bounded by held runs and
  // are all resolved, so no symlinked form of a held dir is ever missed.
  const keys = new Set(entries.map((entry) => taskDirKey(entry.taskDir)));
  const realPaths = new Map<string, TaskPinPathResolution>();
  const pending = await withRealPaths(pendingTaskDirs, realPaths);
  // A held directory that cannot be resolved could alias any pin on this gateway.
  if (pending.unresolved) return [];
  const released = await withRealPaths(
    [...releasedTaskDirs].filter((dir) => keys.has(taskDirKey(dir))),
    realPaths,
  );
  return retiredTaskPinsOf(
    entries,
    removedTaskDirs,
    context,
    (dir) => pending.paths.has(dir) || realPaths.get(dir) === UNRESOLVED_TASK_PIN_PATH,
    undefined,
    released.paths,
  );
}

export const UNRESOLVED_TASK_PIN_PATH = Symbol('unresolved task pin path');
export type TaskPinPathResolution = string | null | typeof UNRESOLVED_TASK_PIN_PATH;

function hasPathErrorCode(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}

function failedTaskPinPath(error: unknown): TaskPinPathResolution {
  if (!hasPathErrorCode(error)) throw error;
  // A missing alias has no target now. Other filesystem errors leave its target unknown.
  return error.code === 'ENOENT' ? null : UNRESOLVED_TASK_PIN_PATH;
}

/** Read a live owner's path in the same turn as the staging decision. */
export function readTaskPinPathNow(dir: string): TaskPinPathResolution {
  try {
    return realpathSync.native(dir);
  } catch (error) {
    return failedTaskPinPath(error);
  }
}

/**
 * A pin records its task directory's real path; a run may record it through a symlink. `cache`
 * resolves each directory once per pass however many candidates ask.
 */
export async function withRealPaths(
  dirs: Iterable<string>,
  cache: Map<string, TaskPinPathResolution>,
): Promise<{ paths: Set<string>; unresolved: boolean }> {
  const paths = new Set<string>();
  let unresolved = false;
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (!cache.has(resolved)) {
      try {
        cache.set(resolved, await realpath(resolved));
      } catch (error) {
        cache.set(resolved, failedTaskPinPath(error));
      }
    }
    const real = cache.get(resolved);
    if (real === UNRESOLVED_TASK_PIN_PATH) {
      unresolved = true;
      continue;
    }
    paths.add(resolved);
    if (real) paths.add(real);
  }
  return { paths, unresolved };
}

/** Whether `file` exists, without following a final symlink. */
export async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Allocated bytes under a path, as `du` counts them; symlinks are not followed. */
export async function diskBytes(file: string): Promise<number> {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let bytes = info.blocks * 512;
  if (info.isDirectory())
    for (const name of await readdir(file)) bytes += await diskBytes(path.join(file, name));
  return bytes;
}

/** Whether `file` counts as an entry of `store`: a run bundle's records travel with it. */
export const countsAsRetentionEntry = (store: RunRetentionStore, file: string): boolean =>
  store !== 'run-bundles' || path.basename(path.dirname(file)) === 'sha256';

/** Keep the paths that exist and count their entries and bytes per store. */
export async function measureRetention(
  runs: Run[],
  held: Record<string, number>,
  candidates: RunRetentionPaths,
): Promise<RunRetentionPlan> {
  const paths = {} as RunRetentionPaths;
  const stores = {} as RunRetentionPlan['stores'];
  for (const [store, files] of Object.entries(candidates) as [RunRetentionStore, string[]][]) {
    const present: string[] = [];
    let bytes = 0;
    for (const file of files) {
      try {
        if (!(await exists(file))) continue;
        bytes += await diskBytes(file);
        present.push(file);
      } catch (error) {
        // Historical task paths can be stale or inaccessible. Do not count them as reclaimable.
        if (store !== 'task-dirs' || !hasPathErrorCode(error)) throw error;
      }
    }
    paths[store] = present;
    stores[store] = {
      entries: present.filter((file) => countsAsRetentionEntry(store, file)).length,
      bytes,
    };
  }
  return { runs: runs.map((run) => run.id), held, paths, stores };
}

/** Split runs into removable and held, then list the existing storage only removable runs own. */
export async function planRunRetention(
  runs: Run[],
  context: RunRetentionContext,
  roots: RunRetentionRoots,
  holdsSlot: (run: Run) => Promise<boolean>,
): Promise<{ plan: RunRetentionPlan; removable: Run[] }> {
  const held: Record<string, number> = {};
  const removable: Run[] = [];
  const kept: Run[] = [];
  for (const run of runs) {
    const reason =
      runRetentionHold(run, context) ?? ((await holdsSlot(run)) ? 'holds its slot' : '');
    if (reason) {
      held[reason] = (held[reason] ?? 0) + 1;
      kept.push(run);
    } else removable.push(run);
  }
  const owned = runOwnedPaths(removable, kept, roots);
  // The node pin pass's own rule (ADR-039 Amendment 12), on the gateway's pin root.
  const pins = taskPinRelease(kept, removable);
  const candidates: RunRetentionPaths = {
    ...owned,
    'task-pins': await retiredTaskPins(
      roots.taskPins,
      new Set(owned['task-dirs']),
      context,
      pins.keptDirs,
      pins.releasedDirs,
    ),
  };
  return { plan: await measureRetention(removable, held, candidates), removable };
}
