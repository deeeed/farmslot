// trial-debrief.ts: eval.trial.debrief RPC handler
import {
  type EvalTrialDebriefParams,
  type EvalTrialDebriefResult,
  isRecord,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { startTrialDebrief } from '../../run-completion/post-freeze-debrief.js';
import { getAllRunsWithArchived, getRunWithArchived } from '../../runs/store.js';

function refuse(problem: string): never {
  throw new GatewayMethodError('EVAL_TRIAL_DEBRIEF_INVALID', `eval.trial.debrief: ${problem}`, {
    userAction: 'Pass the runId or the trialId of one eval trial.',
  });
}

/** Trial ids are unique within an experiment only, so a shared one must be settled by run id. */
async function runIdOfTrial(trialId: string): Promise<string> {
  const ids = (await getAllRunsWithArchived())
    .filter((run) => run.engineState?.evalExperiment?.trialId === trialId)
    .map(({ id }) => id);
  if (!ids.length) refuse(`no run of trial ${trialId}`);
  if (ids.length > 1)
    refuse(`trial ${trialId} names several runs; pass one runId: ${ids.join(', ')}`);
  return ids[0]!;
}

export async function evalTrialDebrief(
  params: EvalTrialDebriefParams | undefined,
): Promise<EvalTrialDebriefResult> {
  const given: unknown = params;
  const [entry, ...others] = isRecord(given) ? Object.entries(given) : [];
  if (!entry || others.length || (entry[0] !== 'runId' && entry[0] !== 'trialId'))
    refuse('expected either runId or trialId');
  const [key, value] = entry;
  if (typeof value !== 'string' || !value.trim()) refuse(`${key} must be a non-empty string`);
  const runId = key === 'runId' ? value.trim() : await runIdOfTrial(value.trim());
  const run = await getRunWithArchived(runId);
  if (!run) refuse(`run not found: ${runId}`);
  if (!run.engineState?.evalExperiment) refuse(`run ${runId} is not linked to an eval experiment`);
  return startTrialDebrief(runId);
}
