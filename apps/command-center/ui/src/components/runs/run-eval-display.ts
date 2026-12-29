import {
  type EvalRunDisplayCarrier,
  evalTrialKind,
  isEvalCandidateRun,
  type Run,
  type RunListEvalExperiment,
} from '@farmslot/protocol';
import { evalCandidateColor, evalCandidateLabel } from '@farmslot/theme';

import { flowColor, flowLabel } from './run-display-primitives.js';

type EvalRunDisplayInput = Pick<Run, 'flowType' | 'lane' | 'ticketOrPr'> &
  Partial<Pick<Run, 'completionPolicy' | 'mode'>> &
  Pick<EvalRunDisplayCarrier, 'evalDisplay'> & {
    engineState?: { evalExperiment?: RunListEvalExperiment };
  };

export function runDisplayLabel(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return evalCandidateLabel(run.flowType, evalTrialKind(run));
  return flowLabel(run.flowType);
}

export function runDisplayColor(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return evalCandidateColor(run.flowType, evalTrialKind(run));
  return flowColor(run.flowType);
}

export function runDisplayTitle(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) {
    const kind = evalTrialKind(run);
    return `Eval Candidate · ${kind ? `${kind} trial` : `${run.flowType} carrier`} · artifact-only`;
  }
  if (run.flowType && run.mode) return `${run.flowType} · ${run.mode}`;
  return run.flowType;
}
