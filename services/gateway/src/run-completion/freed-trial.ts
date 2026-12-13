import type { Run } from '@farmslot/protocol';

/**
 * A blind trial whose refused completion freed its slot (ADR-065 Amendment 15): its retained
 * output is the evidence that was verified before the worker stopped, so no capture replaces it.
 */
export function trialSlotFreed(run: Pick<Run, 'steps'>): boolean {
  return run.steps.some((step) => step.outputs?.trialCompletionRefusal !== undefined);
}
