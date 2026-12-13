import type { Run } from '@farmslot/protocol';

/**
 * A blind trial whose refused completion freed its slot (ADR-065 Amendment 15): its retained
 * output is the evidence that was verified before the worker stopped, so no capture replaces it.
 */
export function trialSlotFreed(run: Pick<Run, 'steps'>): boolean {
  return run.steps.some((step) => step.outputs?.trialCompletionRefusal !== undefined);
}

/** A capture refused because it would replace a freed trial's evidence; nothing was changed. */
export class FreedTrialOutputRefusedError extends Error {
  constructor() {
    super('A freed trial keeps the output its evidence was verified on');
    this.name = 'FreedTrialOutputRefusedError';
  }
}
