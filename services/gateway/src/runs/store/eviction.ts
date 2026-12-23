import fs from 'node:fs';
import { mkdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  isCompletionPrerequisiteFailure,
  isSettledBlockedRun,
  isTerminalRunStatus,
  nativeWorkerBindingIsHeld,
  type Run,
} from '@farmslot/protocol';
import { decisionHistoryFile, mergeDecisionHistoryFile } from '@farmslot/run-bundle';

import { readSlotField } from '../../core/state.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { hasReviewWorkspaceRetirement } from '../../review-workspaces/storage-use.js';
import {
  assertRunNotArchiving,
  beginRunArchive,
  endRunArchive,
} from '../../run-lifecycle/archive-fence.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { emitAnalyticsForTerminalRun } from '../analytics.js';

import { evictArchivedRun, getArchivedRuns, recordArchivedRunWrite } from './archive-cache.js';
import { archivedRunsDirectory, runsDirectory, runSessionArchiveDir } from './paths.js';
import { enqueueRunWrite } from './persistence.js';
import { getRun, removeLiveRun, runs } from './state.js';

function assertNativeWorkersReleased(run: Run): void {
  if (hasReviewWorkspaceRetirement(run.id))
    throw new Error(
      'Review workspace ownership cannot leave the run store before durable cleanup closeout',
    );
  if (run.reviewWorkspace && !run.reviewWorkspace.cleanedAt && !run.reviewWorkspace.transferredTo) {
    throw new Error(
      'Review workspace ownership cannot leave the run store before checkout cleanup',
    );
  }
  if (run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)))
    throw new Error(
      'Native worker ownership cannot leave the run store before confirmed close or transfer',
    );
}

async function withCompletionFailureEviction(
  id: string,
  evict: () => Promise<boolean>,
): Promise<boolean> {
  const run = runs.get(id);
  if (!run || !isCompletionPrerequisiteFailure(run)) return evict();
  // Reuse the archive fence so replay cannot reclaim ownership during the
  // asynchronous slot/provider checks and durable eviction.
  await withRunTransition(id, async () => {
    assertRunNotArchiving(id);
    beginRunArchive(id);
  });
  try {
    return await evict();
  } finally {
    endRunArchive(id);
  }
}

async function assertCompletionFailureReleased(run: Run, operation: string): Promise<void> {
  if (!isCompletionPrerequisiteFailure(run)) return;
  if (run.slotId)
    throw new Error(`Cannot ${operation} active run ${run.id}: release slot ${run.slotId} first`);
  const { getRuntimeCapabilityRegistry } = await import('../../methods/runtime-capabilities.js');
  await getRuntimeCapabilityRegistry().assertRunReleased(run.id);
}

/**
 * A failed append before eviction keeps the run and clears its analytics flag so a later retry
 * appends again. An earlier append may have landed and published the flag meanwhile; the reset is
 * published the same way, so readers (and the run list version) see the served run.
 */
function clearAnalyticsFlagForRetry(run: Run): void {
  if (run.analyticsEmittedAt === undefined) return;
  run.analyticsEmittedAt = undefined;
  if (runs.get(run.id) === run) publishRunResources(captureRunResources(run));
}

async function deleteRunBody(id: string): Promise<boolean> {
  const run = runs.get(id);
  if (!run) return false;
  if (run.output?.cleanupPending || run.output?.closeError)
    throw new Error(`Cannot delete run ${id} before output closeout cleanup finishes`);
  if (!isTerminalRunStatus(run.status)) {
    throw new Error(`Cannot delete active run ${id} (status=${run.status})`);
  }
  assertNativeWorkersReleased(run);
  await assertCompletionFailureReleased(run, 'delete');
  if (run.backlogReconcilePending) {
    throw new Error(`Cannot delete run ${id} while backlog reconciliation is pending`);
  }
  if (run.decisions?.some((d) => d.type === 'improvement' && !d.resolvedAt)) {
    console.warn(`[run-store] deleting run ${id} with unresolved improvement decision(s)`);
  }
  // Catch-all: write analytics before the run leaves the store, in case it reached a terminal
  // state without flowing through updateRun with a completedAt set. Await the append and DON'T
  // delete if it fails — a deleted run is gone from the store and unrecoverable by backfill.
  const deleteEmit = emitAnalyticsForTerminalRun(run);
  if (deleteEmit) {
    try {
      await deleteEmit;
    } catch (err) {
      clearAnalyticsFlagForRetry(run);
      console.warn(
        `[run-store] keeping run ${id}: analytics append failed before delete: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
  removeLiveRun(id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
  // Behind writes already in flight: one that renames after the unlink would restore the record.
  await enqueueRunWrite(id, async () => {
    try {
      await unlink(path.join(runsDirectory(), `${id}.json`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(
          `[run-store] failed to unlink run ${id} during delete: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await rm(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), { force: true });
    try {
      await rm(runSessionArchiveDir(id), { recursive: true, force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }
  });
  return true;
}

export async function deleteRun(id: string): Promise<boolean> {
  return withCompletionFailureEviction(id, () => deleteRunBody(id));
}

/**
 * Whether a blocked run is still its slot's current run. A fleet refresh re-holds
 * a blocked run's slot, so a settled blocked run can still own it.
 */
export async function blockedRunOwnsSlot(run: Run): Promise<boolean> {
  return (
    run.status === 'blocked' &&
    Boolean(run.slotId) &&
    (await readSlotField(run.slotId!, 'current_run_id')) === run.id
  );
}

/**
 * Archive refusals that need no slot I/O. run.archive checks them before it
 * releases a blocked run's slot, so it never releases and then refuses.
 */
export function assertRunArchivable(run: Run): void {
  if (run.output?.cleanupPending || run.output?.closeError)
    throw new Error(`Cannot archive run ${run.id} before output closeout cleanup finishes`);
  // A settled blocked run counts as active for recovery and the inventory, but
  // nothing can advance it; archiving is the operator's way to close it while
  // keeping the blocked outcome (unlike cancel, which overwrites it).
  if (!isTerminalRunStatus(run.status) && !isSettledBlockedRun(run)) {
    throw new Error(`Cannot archive active run ${run.id} (status=${run.status})`);
  }
  if (run.backlogReconcilePending) {
    throw new Error(`Cannot archive run ${run.id} while backlog reconciliation is pending`);
  }
}

async function archiveRunBody(id: string): Promise<boolean> {
  const run = runs.get(id);
  if (!run) return false;
  assertRunArchivable(run);
  // The live store is what keeps the orphan reconciler off a blocked run's
  // slot. If the slot row still names this run, something (a preserved
  // runner, an unfinished release) still owns it; evicting the run would let
  // the reconciler lifecycle-reset the slot around a live worker.
  if (await blockedRunOwnsSlot(run)) {
    throw new Error(
      `Cannot archive blocked run ${id}: slot ${run.slotId} still lists it as current run (release the slot first)`,
    );
  }
  assertNativeWorkersReleased(run);
  await assertCompletionFailureReleased(run, 'archive');
  // A blocked run is not a terminal outcome, so emitAnalyticsForTerminalRun
  // returns null for it on purpose: the archived JSON is its record and the
  // analytics sink only counts done / failed / cancelled runs.
  // Catch-all: write the analytics record before the run is evicted. Await it and DON'T archive
  // if it fails — backfill scans the live store, not the archive, so an evicted run with no sink
  // record would be unrecoverable.
  const archiveEmit = emitAnalyticsForTerminalRun(run);
  if (archiveEmit) {
    try {
      await archiveEmit;
    } catch (err) {
      clearAnalyticsFlagForRetry(run);
      console.warn(
        `[run-store] keeping run ${id}: analytics append failed before archive: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
  await mkdir(archivedRunsDirectory(), { recursive: true });
  const src = path.join(runsDirectory(), `${id}.json`);
  const dst = path.join(archivedRunsDirectory(), `${id}.json`);
  const archivedRun: Run = { ...run, archivedAt: new Date().toISOString() };
  mergeDecisionHistoryFile(decisionHistoryFile(src), decisionHistoryFile(dst));
  // Write the stamped archive record directly to the archive destination. A
  // pending background persist from the terminal status update may still be
  // racing on src; renaming src could move that stale pre-archive JSON and lose
  // archivedAt. Direct dst write makes the archived record authoritative.
  const archivedRaw = JSON.stringify(archivedRun, null, 2);
  fs.writeFileSync(dst, archivedRaw, { encoding: 'utf-8', flush: true });
  const archiveDirectory = fs.openSync(archivedRunsDirectory(), 'r');
  try {
    fs.fsyncSync(archiveDirectory);
  } finally {
    fs.closeSync(archiveDirectory);
  }
  // Evict only after both the archive copy and live-file removal succeed. Reporting
  // an unlink failure after eviction tells callers the archive failed while leaving
  // no live run to retry; the temporary duplicate is harmless because combined reads
  // dedupe with the live record winning.
  try {
    fs.unlinkSync(src);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // Source absence is expected when the run file was already removed or never
    // persisted before archive; dst above is the durable archived copy.
  }
  fs.rmSync(decisionHistoryFile(src), { force: true });
  removeLiveRun(id);
  recordArchivedRunWrite(id, archivedRaw);
  publishRunResources(captureRunResources(archivedRun));
  try {
    await rm(runSessionArchiveDir(id), { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  return true;
}

export async function archiveRun(id: string): Promise<boolean> {
  return withCompletionFailureEviction(id, async () => {
    let archived = false;
    await enqueueRunWrite(id, async () => {
      archived = await archiveRunBody(id);
    });
    return archived;
  });
}

/** Run retention removes an archived record and its session archive (ADR-039 Amendment 2). */
export async function deleteArchivedRun(id: string): Promise<boolean> {
  const previous = (await getArchivedRuns()).find((run) => run.id === id);
  try {
    await unlink(path.join(archivedRunsDirectory(), `${id}.json`));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  // The record is gone, so readers drop it now, whatever happens to its side files.
  evictArchivedRun(id);
  const current = getRun(id);
  publishRunResources(
    captureRunResources(current ?? previous ?? { id, familyId: id, decisions: [] }),
    previous ? captureRunResources(previous) : undefined,
    current ? 'updated' : 'deleted',
  );
  await rm(decisionHistoryFile(path.join(archivedRunsDirectory(), `${id}.json`)), { force: true });
  await rm(runSessionArchiveDir(id), { recursive: true, force: true });
  return true;
}
