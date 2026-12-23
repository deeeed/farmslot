// eval-archive.ts — eval.archive.purge RPC handler
import type { EvalArchivePurgeParams, EvalArchivePurgeResult } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { purgeArchivedEvalRuns } from '../runs/store.js';

/** Every filter is checked: a misspelled or mistyped one must not widen a delete. */
export async function evalArchivePurge(
  params: EvalArchivePurgeParams | undefined,
): Promise<EvalArchivePurgeResult> {
  const { execute, project, runIds, ...unknown } = params ?? {};
  const problem =
    execute !== undefined && typeof execute !== 'boolean'
      ? 'execute must be true or false'
      : project !== undefined && (typeof project !== 'string' || !project.trim())
        ? 'project must be a project name'
        : runIds !== undefined &&
            (!Array.isArray(runIds) || runIds.some((id) => typeof id !== 'string' || !id))
          ? 'runIds must be an array of run ids'
          : Object.keys(unknown).length
            ? `unknown parameter ${Object.keys(unknown).join(', ')}`
            : undefined;
  if (problem)
    throw new GatewayMethodError('EVAL_ARCHIVE_PURGE_INVALID', `eval.archive.purge: ${problem}`, {
      userAction: 'Pass only execute, project and runIds. Omit execute for a dry run.',
    });
  return purgeArchivedEvalRuns({ execute, project, runIds });
}
