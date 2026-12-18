import type { EvalBlindTrial, Run } from '@farmslot/protocol';

/** Legacy and proof trials keep their capsule policy across retries. */
export function usesEvalTrialCapsule(trial: EvalBlindTrial | undefined): boolean {
  return !!trial && trial.executionPolicy !== 'normal-slot';
}

/**
 * Legacy capsule trials launch their worker under macOS Seatbelt. Proof trials keep the capsule's
 * Git, credential and environment boundary but launch unsandboxed: Seatbelt broke ordinary
 * validation tools, and post-run checks verify the frozen implementation instead.
 */
export function usesBlindSeatbelt(trial: EvalBlindTrial | undefined): boolean {
  return usesEvalTrialCapsule(trial) && !trial?.proof;
}

/** A run whose slot Git is isolated by a trial capsule until its restore. */
export function runUsesEvalTrialCapsule(run: Pick<Run, 'engineState'>): boolean {
  return usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind);
}
