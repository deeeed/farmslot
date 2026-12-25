import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import {
  exists,
  readTaskPinPathNow,
  type RetentionOwnersView,
  retiredTaskPinsOf,
  runIsSettled,
  type RunRetentionContext,
  type TaskPinEntry,
  type TaskPinPathResolution,
  UNRESOLVED_TASK_PIN_PATH,
  withRealPaths,
} from '../../runs/retention.js';
import { getAllRuns } from '../../runs/store.js';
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
  const retired = new Set(
    await retiredTaskPinsOf(
      taskPins,
      pass.removedTaskDirs,
      pass.context,
      (dir) => heldPinDirs.paths.has(dir) || realPaths.get(dir) === UNRESOLVED_TASK_PIN_PATH,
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

export function protectedPinPathsAtStage(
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
