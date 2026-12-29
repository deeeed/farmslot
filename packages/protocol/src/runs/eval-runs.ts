import type { Run } from '../contracts/runs.js';

type EvalRunInput = Partial<Pick<Run, 'lane'>>;

/**
 * Eval and comparison runs: the comparison lane, which every eval experiment also runs in.
 * Command Center and Companion mark and hide eval runs through this one predicate.
 */
export function isEvalRun(run: EvalRunInput): boolean {
  return run.lane === 'comparison';
}

/**
 * Eval candidates, whose flow badge reads `EVAL · <kind>`: a run linked to an experiment, or a
 * comparison run under an eval ticket when its row carries no link.
 */
export function isEvalCandidateRun(
  run: Pick<Run, 'lane' | 'ticketOrPr'> & {
    engineState?: { evalExperiment?: object } | null;
  },
): boolean {
  return (
    Boolean(run.engineState?.evalExperiment) || (isEvalRun(run) && /^EVAL-/i.test(run.ticketOrPr))
  );
}

/**
 * The eval marker for a run row or run header, with the compared variant. When the flow label
 * already reads EVAL (eval candidates), the marker names only the variant.
 */
export function evalRunBadge(
  run: EvalRunInput & { variant?: string | null },
  flowSaysEval = false,
): { label: string; title: string } | null {
  if (!isEvalRun(run)) return null;
  const variant = run.variant?.trim();
  if (!variant)
    return flowSaysEval ? null : { label: 'EVAL', title: 'Evaluation run (comparison lane)' };
  return {
    label: flowSaysEval ? variant : `EVAL · ${variant}`,
    title: `Evaluation run (comparison lane), variant ${variant}`,
  };
}
