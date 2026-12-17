// create-replace.ts: `run create --replace` archives the failed runs that would block the create.
import type { RunCreateParams } from '@farmslot/protocol';

import { listRuns } from '../../runs/store.js';

import { runArchive } from './admin.js';
import { failedRunsToReplace } from './create-types.js';

/** Archives, through the ordinary run archive, each failed run blocking this create. */
export async function archiveFailedRunsForReplace(
  params: RunCreateParams,
  emit: (event: string, payload: unknown) => void,
): Promise<string[]> {
  if (!params.replaceFailed) return [];
  const failed = failedRunsToReplace(params, listRuns({ active: true }).runs);
  for (const run of failed) {
    await runArchive({ runId: run.id }, emit);
    console.log(`[run-create] replaced failed run ${run.id.slice(0, 8)} on ${params.ticketOrPr}`);
  }
  return failed.map((run) => run.id);
}
