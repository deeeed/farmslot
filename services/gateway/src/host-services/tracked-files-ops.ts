import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import {
  buildChangedPathsCommand,
  buildTrackedFilesSnapshotCommand,
  changedSubmodules,
  parseNulPaths,
  parseTrackedFilesSnapshot,
  snapshotsEqual,
  type TrackedFilesSnapshot,
} from '../methods/slot/prepare-tracked-files.js';

interface ReadOptions {
  signal?: AbortSignal;
  /** Throws the caller's own error once its work was cancelled; checked before the result. */
  checkCurrent?: () => void;
}

/** The checkout's tracked state; null when it is not the root of its own Git work tree. */
export async function readTrackedFiles(
  vars: SlotVars,
  options: ReadOptions & { known?: TrackedFilesSnapshot } = {},
): Promise<TrackedFilesSnapshot | null> {
  const result = await execOnSlot(
    vars,
    buildTrackedFilesSnapshotCommand(vars.remoteRepo, options.known),
    { signal: options.signal },
  );
  options.checkCurrent?.();
  if (result.exitCode !== 0)
    throw new Error(
      `tracked-file snapshot failed on ${vars.slotId} (${vars.remoteRepo}): exit ${result.exitCode} ${(result.stderr || result.stdout).slice(-300)}`,
    );
  return parseTrackedFilesSnapshot(result.stdout);
}

/** What differs in the checkout since `before`; null when nothing does. */
export async function describeTrackedChanges(
  vars: SlotVars,
  before: TrackedFilesSnapshot,
  options: ReadOptions = {},
): Promise<string | null> {
  const after = await readTrackedFiles(vars, { ...options, known: before });
  if (!after) return 'its Git work tree is gone';
  if (snapshotsEqual(before, after)) return null;
  if (before.head !== after.head || before.branch !== after.branch) return 'HEAD moved';
  if (before.unmerged || after.unmerged) return 'its index has unmerged entries';
  const changed = await execOnSlot(vars, buildChangedPathsCommand(vars.remoteRepo, before, after), {
    signal: options.signal,
  });
  options.checkCurrent?.();
  if (changed.exitCode !== 0)
    throw new Error(
      `tracked-file diff failed on ${vars.slotId} (${vars.remoteRepo}): ${changed.stderr.slice(-200) || `exit ${changed.exitCode}`}`,
    );
  const files = [...parseNulPaths(changed.stdout), ...changedSubmodules(before, after)];
  return `it changed ${[...new Set(files)].sort().join(', ')}`;
}
