import { PipelineSteps, type Run } from '@farmslot/protocol';

/** Collaborators of an ended run that keeps its worker and slot for recovery. */
export const withoutTeardown = <T extends object>(collaborators: T) => ({
  ...collaborators,
  cleanupEvalHarness: null,
  cleanupWorkspace: null,
});

/**
 * What a failed REVIEW records when an eval trial still holds a frozen first output to judge.
 * `refusedCompletionStep` reads it, so the failed run keeps its slot until REVIEW is replayed or
 * the slot is released by name: a bad reviewer does not cost the worker's finished output.
 */
export function frozenReviewRefusal(
  run: Pick<Run, 'slotId' | 'engineState'> | null | undefined,
  stepName: string,
): { frozenReviewRefusal: { firstOutputCapturedAt: string } } | undefined {
  const blind = run?.engineState?.evalExperiment?.blind;
  if (stepName !== PipelineSteps.REVIEW || !run?.slotId || !blind?.firstOutput) return undefined;
  if (blind.invalidReason) return undefined;
  return { frozenReviewRefusal: { firstOutputCapturedAt: blind.firstOutput.capturedAt } };
}
