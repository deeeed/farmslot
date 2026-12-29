import {
  type EvalRunDisplayCarrier,
  evalTrialKind,
  type Run,
  type RunListEvalExperiment,
} from '@farmslot/protocol';
import { evalCandidateLabel } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

import { flowColor, flowLabel } from './run-display-primitives.js';

type EvalRunDisplayInput = Pick<Run, 'flowType' | 'lane' | 'ticketOrPr'> &
  Partial<Pick<Run, 'completionPolicy' | 'mode'>> &
  Pick<EvalRunDisplayCarrier, 'evalDisplay'> & {
    engineState?: { evalExperiment?: RunListEvalExperiment };
  };

/** Eval candidates are comparison-lane runs too, so every one also satisfies `isEvalRun`. */
export function isEvalCandidateRun(
  run: Pick<Run, 'lane' | 'ticketOrPr'> &
    Partial<Pick<Run, 'completionPolicy'>> & {
      engineState?: { evalExperiment?: RunListEvalExperiment };
    },
): boolean {
  return (
    Boolean(run.engineState?.evalExperiment) ||
    (run.lane === 'comparison' && /^EVAL-/i.test(run.ticketOrPr))
  );
}

export function runDisplayLabel(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return evalCandidateLabel(run.flowType, evalTrialKind(run));
  return flowLabel(run.flowType);
}

export function runDisplayColor(run: EvalRunDisplayInput): string {
  return isEvalCandidateRun(run) ? colors.accent : flowColor(run.flowType);
}

export function runDisplayTitle(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) {
    const kind = evalTrialKind(run);
    return `Eval Candidate · ${kind ? `${kind} trial` : `${run.flowType} carrier`} · artifact-only`;
  }
  if (run.flowType && run.mode) return `${run.flowType} · ${run.mode}`;
  return run.flowType;
}
