import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import { projectTaskRoots } from '../../core/config.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { runNeedsExecutionStorage } from '../../review-workspaces/storage-use.js';

import { getArchivedRuns } from './archive-cache.js';
import { archiveRun } from './eviction.js';
import { isRunStoreLeak, quarantineRunFile } from './leak-detection.js';
import { runsDirectory, runTaskDirectories } from './paths.js';
import { removeLiveRun, runs } from './state.js';

const CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function isOrphanTaskDirRunRemovable(run: Run): boolean {
  return (
    (run.status === 'failed' || run.status === 'cancelled') &&
    !runNeedsExecutionStorage(run) &&
    !run.output &&
    !run.reviewResult &&
    !run.artifactBundle &&
    !run.decisions.length &&
    !run.steps.some((step) =>
      Boolean(
        step.outputs?.artifactManifest || step.outputs?.artifacts || step.outputs?.reportPath,
      ),
    )
  );
}

async function archiveExpiredFailedRuns(
  now: number,
  dryRun: boolean,
  archive: (run: Run) => Promise<boolean>,
): Promise<string[]> {
  const runsArchived: string[] = [];
  // Scan for failed/cancelled runs older than 7 days → archive.
  // Active, held, gated, and CI-watching runs never enter this branch.
  for (const [id, run] of runs) {
    if (run.status !== 'failed' && run.status !== 'cancelled') continue;
    if (runNeedsExecutionStorage(run)) continue;
    const age = now - new Date(run.updatedAt).getTime();
    if (age < CLEANUP_AGE_MS) continue;
    if (!dryRun) {
      try {
        await archive(run);
      } catch (err) {
        // Explicit recovery: a run still carrying `backlogReconcilePending` refuses to
        // archive by design. Skip it so one unsettled run cannot abort the sweep for
        // every later run; the next pass takes it once reconciliation clears the marker.
        console.warn(
          `[run-store] cleanup skipped ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    }
    runsArchived.push(id);
  }
  return runsArchived;
}

async function removeOrphanedTaskDirs(
  taskRoots: Array<{ root: string }>,
  cleanupRunSnapshot: Run[],
  archivedTaskDirectories: ReadonlySet<string>,
  now: number,
  dryRun: boolean,
): Promise<string[]> {
  const taskDirsRemoved: string[] = [];
  for (const { root: tasksDir } of taskRoots) {
    let taskDirs: string[];
    try {
      taskDirs = await readdir(tasksDir);
    } catch {
      continue;
    }

    for (const td of taskDirs) {
      const taskPath = path.join(tasksDir, td);
      let taskStat;
      try {
        taskStat = await stat(taskPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(
            `[run-store] failed to stat task dir ${taskPath}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }
      if (!taskStat.isDirectory()) continue;
      if (now - taskStat.mtimeMs < CLEANUP_AGE_MS) continue;
      if (archivedTaskDirectories.has(taskPath)) continue;

      // Check if any run references this task dir
      const matchingRuns = cleanupRunSnapshot.filter((r) =>
        runTaskDirectories(r).includes(taskPath),
      );
      if (matchingRuns.length && matchingRuns.every(isOrphanTaskDirRunRemovable)) {
        taskDirsRemoved.push(taskPath);
        if (!dryRun) {
          try {
            await rm(taskPath, { recursive: true, force: true });
          } catch (err) {
            console.warn(
              `[run-store] failed to remove task dir ${taskPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }
  }
  return taskDirsRemoved;
}

export async function cleanupRuns(
  dryRun: boolean,
  archive: (run: Run) => Promise<boolean> = (run) => archiveRun(run.id),
): Promise<{ taskDirsRemoved: string[]; runsArchived: string[]; syntheticRunsDeleted: string[] }> {
  const syntheticRunsDeleted: string[] = [];
  const now = Date.now();
  // Enumerate before anything is archived or deleted, so an unreadable projects dir fails
  // the cleanup before it has changed anything.
  const taskRoots = await projectTaskRoots();

  // Delete leaked test fixtures. They never represented real worker execution,
  // so archiving them would only move noisy data elsewhere.
  for (const [id, run] of runs) {
    if (!isRunStoreLeak(run)) continue;
    syntheticRunsDeleted.push(id);
    if (!dryRun) {
      const filePath = path.join(runsDirectory(), `${id}.json`);
      await quarantineRunFile(id, filePath, run);
      removeLiveRun(id);
      publishRunResources(captureRunResources(run), undefined, 'deleted');
    }
  }

  // Snapshot ownership before archiving evicts failed/cancelled runs from the
  // live map. Dry-run and real cleanup must evaluate the same task directories.
  const cleanupRunSnapshot = [...runs.values()].filter((run) => !isRunStoreLeak(run));
  const archivedTaskDirectories = new Set((await getArchivedRuns()).flatMap(runTaskDirectories));

  const runsArchived = await archiveExpiredFailedRuns(now, dryRun, archive);
  const taskDirsRemoved = await removeOrphanedTaskDirs(
    taskRoots,
    cleanupRunSnapshot,
    archivedTaskDirectories,
    now,
    dryRun,
  );

  return { taskDirsRemoved, runsArchived, syntheticRunsDeleted };
}
