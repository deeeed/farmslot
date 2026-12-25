import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import { resolveFamilyIdentity } from '../../family-observability/context.js';
import {
  exists,
  type RetentionOwnersView,
  retiredTaskPinsOf,
  runIsSettled,
  type RunRetentionContext,
  type TaskPinEntry,
} from '../../runs/retention.js';
import {
  getAllRuns,
  getCachedRunWithArchived,
  getRun,
  isTaskDirectoryAdmitting,
} from '../../runs/store.js';
import {
  readTaskPinPathNow,
  type TaskPinPathResolution,
  UNRESOLVED_TASK_PIN_PATH,
  withRealPaths,
} from '../../runs/task-dir-paths.js';
import { pinTaskDirs, taskPinRelease } from '../../runs/task-pin-owners.js';

type PinDirs = Awaited<ReturnType<typeof withRealPaths>>;

/**
 * The pins that go with `run` (ADR-039 Amendment 12, the plan's and the node pass's rule): even
 * while its task dir exists, unless a run held at the pass start (live or archived) or an
 * unsettled run now reads that dir through any path, compared by real path. The checks that read
 * every live run come last, and only when a pin would otherwise go.
 */
export async function releasablePins(
  run: Run,
  pass: {
    taskPins: readonly TaskPinEntry[];
    removedTaskDirs: ReadonlySet<string>;
    context: Pick<RunRetentionContext, 'now' | 'ageMs'>;
    heldPinDirs: PinDirs;
    realPaths: Map<string, TaskPinPathResolution>;
    others: () => RetentionOwnersView;
  },
): Promise<{
  pins: string[];
  /** Whether a held or unsettled run's pins serve `dir`. */
  pinHeld: (dir: string) => boolean;
  /** Whether `run` releases the pins of `dir` and no other run keeps them. */
  pinReleased: (dir: string) => boolean;
}> {
  const { taskPins, heldPinDirs, realPaths } = pass;
  const none = { pins: [], pinHeld: heldPinDirs.paths.has.bind(heldPinDirs.paths) };
  // Unknown held ownership prevents pin deletion only. Other storage is still appraisable.
  if (!taskPins.length || heldPinDirs.unresolved) return { ...none, pinReleased: () => false };
  const released = await withRealPaths(taskPinRelease([], [run]).releasedDirs, realPaths);
  const known = pass.others();
  const retired = new Set(
    await retiredTaskPinsOf(
      taskPins,
      pass.removedTaskDirs,
      pass.context,
      // An owner the index already knows rejects the pin before any file is looked at.
      (dir) =>
        heldPinDirs.paths.has(dir) ||
        realPaths.get(dir) === UNRESOLVED_TASK_PIN_PATH ||
        known.hasIndexedTaskOwner(dir),
      exists,
      released.paths,
    ),
  );
  if (!retired.size) return { ...none, pinReleased: () => false };
  const active = await withRealPaths(
    taskPinRelease(
      getAllRuns().filter((other) => other.id !== run.id && !runIsSettled(other)),
      [],
    ).keptDirs,
    realPaths,
  );
  const pinHeld = (dir: string) => heldPinDirs.paths.has(dir) || active.paths.has(dir);
  const others = pass.others();
  const keepsPin = (dir: string) =>
    pinHeld(dir) ||
    realPaths.get(dir) === UNRESOLVED_TASK_PIN_PATH ||
    others.keepsTaskDirectory(dir);
  return {
    pins: active.unresolved
      ? []
      : taskPins.flatMap(({ pin, taskDir }) =>
          retired.has(pin) && !keepsPin(path.resolve(taskDir)) ? [pin] : [],
        ),
    pinHeld,
    pinReleased: (dir) => released.paths.has(dir) && !keepsPin(dir),
  };
}

function protectedPinPathsAtStage(
  owners: readonly Run[],
  activeAtIndex: ReadonlyMap<string, ReadonlySet<string>>,
  indexedOwners: ReadonlyMap<string, ReadonlySet<string>>,
  realPaths: ReadonlyMap<string, TaskPinPathResolution>,
  isHeld: (run: Run) => boolean,
): { paths: Set<string>; unresolved: boolean } {
  const paths = new Set<string>();
  const fresh = new Map<string, TaskPinPathResolution>();
  let unresolved = false;
  for (const run of owners) {
    let dirs = pinTaskDirs(run);
    if (runIsSettled(run)) {
      // The index already rechecks holds for paths with known targets. Refresh missing or newly
      // recorded paths of settled owners only when they now hold their storage.
      dirs = dirs.filter(
        (dir) => typeof realPaths.get(dir) !== 'string' || !indexedOwners.get(dir)?.has(run.id),
      );
      if (!dirs.length || !isHeld(run)) continue;
    }
    for (const dir of dirs) {
      let real = activeAtIndex.get(run.id)?.has(dir) ? realPaths.get(dir) : undefined;
      if (typeof real !== 'string') {
        if (!fresh.has(dir)) fresh.set(dir, readTaskPinPathNow(dir));
        real = fresh.get(dir);
      }
      paths.add(dir);
      if (real === UNRESOLVED_TASK_PIN_PATH) unresolved = true;
      else if (real) paths.add(real);
    }
  }
  return { paths, unresolved };
}

/** Which runs name each task dir, so the stage can re-read their holds. */
export interface TaskDirOwners {
  /** By recorded path and by real path. */
  dirRuns: Map<string, Set<string>>;
  unresolvedOwners: Set<string>;
  missingPathOwners: Set<string>;
  missingOwnersByFamily: Map<string, string[]>;
  activeAtIndex: Map<string, Set<string>>;
}

export async function indexTaskDirOwners(
  runs: readonly Run[],
  realPaths: Map<string, TaskPinPathResolution>,
): Promise<TaskDirOwners> {
  const dirRuns = new Map<string, Set<string>>();
  const unresolvedOwners = new Set<string>();
  const missingPathOwners = new Set<string>();
  const missingOwnersByFamily = new Map<string, string[]>();
  const activeAtIndex = new Map<string, Set<string>>();
  for (const other of runs) {
    const dirs = pinTaskDirs(other);
    if (!runIsSettled(other)) activeAtIndex.set(other.id, new Set(dirs));
    for (const dir of dirs) {
      const ids = dirRuns.get(dir);
      if (ids) ids.add(other.id);
      else dirRuns.set(dir, new Set([other.id]));
    }
  }
  const recordedDirs = [...dirRuns.keys()];
  await withRealPaths(recordedDirs, realPaths);
  // A pin stores its canonical path. Match aliases before taking any staging turn.
  for (const dir of recordedDirs) {
    const canonical = realPaths.get(dir);
    const ids = dirRuns.get(dir)!;
    if (canonical === UNRESOLVED_TASK_PIN_PATH) {
      for (const id of ids) unresolvedOwners.add(id);
      continue;
    }
    if (canonical === null) {
      for (const id of ids) missingPathOwners.add(id);
      continue;
    }
    if (!canonical || canonical === dir) continue;
    const combined = dirRuns.get(canonical);
    if (combined) for (const id of ids) combined.add(id);
    else dirRuns.set(canonical, new Set(ids));
  }
  for (const run of runs) {
    if (!missingPathOwners.has(run.id)) continue;
    const { familyId } = resolveFamilyIdentity(run);
    const family = missingOwnersByFamily.get(familyId);
    if (family) family.push(run.id);
    else missingOwnersByFamily.set(familyId, [run.id]);
  }
  return { dirRuns, unresolvedOwners, missingPathOwners, missingOwnersByFamily, activeAtIndex };
}

interface StageState {
  pins: readonly string[];
  taskDirs: ReadonlySet<string>;
  liveNow: readonly Run[];
  /** What unsettled runs read now, by family and by prior run. */
  sources: {
    followUps: ReadonlyMap<string, unknown>;
    reviewPriors: ReadonlyMap<string, unknown>;
  };
  /** Whether a run keeps its own storage. A park record alone keeps only its pins. */
  isHeld: (owner: Run) => boolean;
  dirOwners: TaskDirOwners;
  realPaths: ReadonlyMap<string, TaskPinPathResolution>;
  /** Task dirs of the runs held at the pass start, by recorded and real path. */
  heldTaskDirs: ReadonlySet<string>;
  keepsPin: (dir: string) => boolean;
  pinReleased: (dir: string) => boolean;
}

/** Whether a run other than `run` for which `isHeld` reads a dir, and if some such path is unknown. */
function heldReadersNow(run: Run, stage: StageState, isHeld: (owner: Run) => boolean) {
  const { dirRuns, unresolvedOwners, missingPathOwners, missingOwnersByFamily, activeAtIndex } =
    stage.dirOwners;
  // An in-flight review or follow-up can start reading archived work after planning.
  // Refresh only its missing-path owners, using the same stage lookup as live owners.
  const sourceIds = new Set(stage.sources.reviewPriors.keys());
  for (const family of stage.sources.followUps.keys())
    for (const id of missingOwnersByFamily.get(family) ?? []) sourceIds.add(id);
  const owners = [...stage.liveNow];
  for (const id of sourceIds) {
    if (!missingPathOwners.has(id) || getRun(id)) continue;
    const owner = getCachedRunWithArchived(id);
    if (owner) owners.push(owner);
  }
  const { paths, unresolved } = protectedPinPathsAtStage(
    owners,
    activeAtIndex,
    dirRuns,
    stage.realPaths,
    isHeld,
  );
  const heldOwner = (id: string) => {
    const owner = getCachedRunWithArchived(id);
    return Boolean(owner && isHeld(owner));
  };
  return {
    reads: (dir: string) =>
      isTaskDirectoryAdmitting(dir) ||
      paths.has(dir) ||
      [...(dirRuns.get(dir) ?? [])].some((id) => id !== run.id && heldOwner(id)),
    // Live owners were refreshed above.
    uncertain: () => unresolved || [...unresolvedOwners].some((id) => !getRun(id) && heldOwner(id)),
  };
}

/**
 * The selected task dirs and pins of `run` that a held run reads now, through any path. Called in
 * the same turn as the move. A task dir is protected on its own, whether or not it has a pin.
 */
export function keptTaskStorage(run: Run, stage: StageState): Set<string> {
  const { taskDirs } = stage;
  const readNow = (dir: string, readers: ReturnType<typeof heldReadersNow>) => {
    const real = readTaskPinPathNow(dir);
    return (
      real === UNRESOLVED_TASK_PIN_PATH ||
      [...new Set([dir, real ?? dir])].some(
        (file) => stage.heldTaskDirs.has(file) || readers.reads(file),
      )
    );
  };
  const holders = heldReadersNow(run, stage, stage.isHeld);
  const kept = new Set([...taskDirs].filter((dir) => readNow(dir, holders)));
  if (!stage.pins.length) return kept;
  // A parked run also keeps its pins, whatever its hold.
  const pinHolders = heldReadersNow(
    run,
    stage,
    (owner) => Boolean(owner.park) || stage.isHeld(owner),
  );
  const uncertain = pinHolders.uncertain();
  // Share even a rejected check across all pins for that directory.
  const checked = new Map<string, boolean>();
  for (const pin of stage.pins) {
    const provenance: { taskDir?: unknown } = JSON.parse(
      readFileSync(path.join(pin, 'provenance.json'), 'utf8'),
    );
    if (typeof provenance.taskDir !== 'string' || !path.isAbsolute(provenance.taskDir)) {
      kept.add(pin);
      continue;
    }
    const dir = path.resolve(provenance.taskDir);
    let deletable = checked.get(dir);
    if (deletable === undefined) {
      deletable =
        !uncertain &&
        !stage.keepsPin(dir) &&
        !readNow(dir, pinHolders) &&
        (stage.pinReleased(dir) || taskDirs.has(dir) || readTaskPinPathNow(dir) === null);
      checked.set(dir, deletable);
    }
    if (!deletable) kept.add(pin);
  }
  return kept;
}
