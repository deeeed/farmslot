// trial-debrief.ts: eval.trial.debrief RPC handler
import {
  type EvalTrialDebriefParams,
  type EvalTrialDebriefResult,
  isRecord,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { startTrialDebrief } from '../../run-completion/post-freeze-debrief.js';
import { getRun } from '../../runs/store.js';
import { evalTrialRunIds } from '../../runs/store/eval-trial-index.js';

function refuse(problem: string): never {
  throw new GatewayMethodError('EVAL_TRIAL_DEBRIEF_INVALID', `eval.trial.debrief: ${problem}`, {
    userAction:
      'Pass the runId or the trialId of one eval trial that is not archived: archiving a run deletes its worker transcript.',
  });
}

function runIdOfTrial(trialId: string): string {
  const [id, ...others] = evalTrialRunIds(trialId);
  if (!id) refuse(`no run of trial ${trialId}`);
  if (others.length)
    refuse(`trial ${trialId} names several runs; pass one runId: ${[id, ...others].join(', ')}`);
  return id;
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
  const runId = key === 'runId' ? value.trim() : runIdOfTrial(value.trim());
  const run = getRun(runId);
  if (!run) refuse(`run not found: ${runId}`);
  if (!run.engineState?.evalExperiment) refuse(`run ${runId} is not linked to an eval experiment`);
  return startTrialDebrief(runId);
}
