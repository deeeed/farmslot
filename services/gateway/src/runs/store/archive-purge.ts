// archive-purge.ts — delete archived eval runs that did not finish
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  EVAL_ARCHIVE_PURGE_STATUSES,
  type EvalArchivePurgeEntry,
  type EvalArchivePurgeParams,
  type EvalArchivePurgeResult,
  type Run,
} from '@farmslot/protocol';
import { parseRunRecordFile } from '@farmslot/run-bundle';

import { getArchivedRuns } from './archive-cache.js';
import { deleteArchivedRun } from './eviction.js';
import { archivedRunsDirectory, runRecordPath } from './paths.js';
import { enqueueRunWrite } from './persistence.js';
import { getRun } from './state.js';

const PURGEABLE: ReadonlySet<string> = new Set(EVAL_ARCHIVE_PURGE_STATUSES);

/** Why this archived record must stay, or null. An unknown status stays. */
function keepReason(run: Run): string | null {
  if (!run.engineState?.evalExperiment) return 'not an eval run';
  return PURGEABLE.has(run.status) ? null : `status is ${run.status}`;
}

/** A live record, in memory or only on disk, owns the id whatever the archive copy says. */
async function hasLiveRecord(id: string): Promise<boolean> {
  if (getRun(id)) return true;
  try {
    await access(runRecordPath(id));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Runs inside the id's write queue, so no archive write lands between this check and the delete. */
async function purgeOne(id: string): Promise<string | null> {
  if (await hasLiveRecord(id)) return 'a live run has this id';
  const file = `${id}.json`;
  const raw = await readFile(path.join(archivedRunsDirectory(), file), 'utf8');
  const recorded = parseRunRecordFile(file, raw);
  if (!recorded || recorded.id !== id) return 'its archive file is not this run';
  const reason = keepReason(recorded);
  if (reason) return reason;
  return (await deleteArchivedRun(id)) ? null : 'its archive file is already gone';
}

function entryOf(run: Run): EvalArchivePurgeEntry {
  return {
    runId: run.id,
    project: run.project,
    status: run.status,
    ...(run.archivedAt ? { archivedAt: run.archivedAt } : {}),
  };
}

export async function purgeArchivedEvalRuns(
  params: EvalArchivePurgeParams,
): Promise<EvalArchivePurgeResult> {
  const executed = params.execute === true;
  const wanted = params.runIds ? new Set(params.runIds) : undefined;
  const archived = await getArchivedRuns();
  const result: EvalArchivePurgeResult = { executed, runs: [], skipped: [] };
  const known = new Set(archived.map((run) => run.id));
  for (const runId of wanted ?? [])
    if (!known.has(runId)) result.skipped.push({ runId, reason: 'not in the archive' });
  for (const run of archived) {
    if (wanted && !wanted.has(run.id)) continue;
    if (params.project !== undefined && run.project !== params.project) continue;
    let reason = keepReason(run);
    if (reason) {
      // Only a run the caller named is worth explaining; the rest of the archive is out of scope.
      if (wanted) result.skipped.push({ runId: run.id, reason });
      continue;
    }
    if (!executed) reason = (await hasLiveRecord(run.id)) ? 'a live run has this id' : null;
    else {
      try {
        await enqueueRunWrite(run.id, async () => {
          reason = await purgeOne(run.id);
        });
      } catch (error) {
        // One undeletable file must not hide what the purge did delete; it is reported.
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    if (reason) result.skipped.push({ runId: run.id, reason });
    else result.runs.push(entryOf(run));
  }
  return result;
}
