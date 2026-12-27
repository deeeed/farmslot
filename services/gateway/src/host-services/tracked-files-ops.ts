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

/** The checkout's tracked state; null when it is not the root of its own Git work tree. */
export async function readTrackedFiles(
  vars: SlotVars,
  options: { known?: TrackedFilesSnapshot; signal?: AbortSignal } = {},
): Promise<TrackedFilesSnapshot | null> {
  const result = await execOnSlot(
    vars,
    buildTrackedFilesSnapshotCommand(vars.remoteRepo, options.known),
    { signal: options.signal },
  );
  options.signal?.throwIfAborted();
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
): Promise<string | null> {
  const after = await readTrackedFiles(vars, { known: before });
  if (!after) return 'its Git work tree is gone';
  if (snapshotsEqual(before, after)) return null;
  if (before.head !== after.head || before.branch !== after.branch) return 'HEAD moved';
  if (before.unmerged || after.unmerged) return 'its index has unmerged entries';
  const changed = await execOnSlot(vars, buildChangedPathsCommand(vars.remoteRepo, before, after));
  if (changed.exitCode !== 0)
    throw new Error(
      `tracked-file diff failed on ${vars.slotId} (${vars.remoteRepo}): ${changed.stderr.slice(-200) || `exit ${changed.exitCode}`}`,
    );
  const files = [...parseNulPaths(changed.stdout), ...changedSubmodules(before, after)];
  return `it changed ${[...new Set(files)].sort().join(', ')}`;
}
