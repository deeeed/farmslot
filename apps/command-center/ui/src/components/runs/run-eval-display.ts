import type { Run, RunEngineState } from '@farmslot/protocol';
import { evalCandidateLabel } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

import { flowColor, flowLabel } from './run-display-primitives.js';

type EvalRunDisplayInput = Pick<Run, 'flowType' | 'lane' | 'ticketOrPr'> &
  Partial<Pick<Run, 'completionPolicy' | 'mode'>> & {
    engineState?: { evalExperiment?: RunEngineState['evalExperiment'] };
  };

/** Eval candidates are comparison-lane runs too, so every one also satisfies `isEvalRun`. */
export function isEvalCandidateRun(
  run: Pick<Run, 'lane' | 'ticketOrPr'> &
    Partial<Pick<Run, 'completionPolicy'>> & {
      engineState?: { evalExperiment?: RunEngineState['evalExperiment'] };
    },
): boolean {
  return (
    Boolean(run.engineState?.evalExperiment) ||
    (run.lane === 'comparison' && /^EVAL-/i.test(run.ticketOrPr))
  );
}

export function runDisplayLabel(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return evalCandidateLabel(run.flowType);
  return flowLabel(run.flowType);
}

export function runDisplayColor(run: EvalRunDisplayInput): string {
  return isEvalCandidateRun(run) ? colors.accent : flowColor(run.flowType);
}

export function runDisplayTitle(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return `Eval Candidate · ${run.flowType} carrier · artifact-only`;
  if (run.flowType && run.mode) return `${run.flowType} · ${run.mode}`;
  return run.flowType;
}
