import type { EvalBlindTrial, Run } from '@farmslot/protocol';

/** Legacy and proof trials keep their capsule policy across retries. */
export function usesEvalTrialCapsule(trial: EvalBlindTrial | undefined): boolean {
  return !!trial && trial.executionPolicy !== 'normal-slot';
}

/** A run whose slot Git is isolated by a trial capsule until its restore. */
export function runUsesEvalTrialCapsule(run: Pick<Run, 'engineState'>): boolean {
  return usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind);
}
