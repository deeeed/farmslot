import type { SlotVars } from '../../core/config.js';
import { getRun } from '../../runs/store.js';

import { runUnlockHook } from './check.js';
import type { PrepareCommandError } from './shared.js';

/**
 * Optional project hook that leaves a blind eval's app fixture unlocked before its worker starts.
 * Contract: docs/reference/blind-eval-trials.md#pre-worker-unlock-hook.
 */
export const PRE_WORKER_UNLOCK_HOOK = 'pre_worker_unlock';

/**
 * Run the project's hook for a blind eval trial, whatever recipe libraries its worker gets: it runs
 * outside the worker's boundary, so an arm without recipe commands starts from the same app state.
 * A failure fails prepare, since the arms would no longer start equal. Resolves to the hook it ran.
 */
export async function unlockForBlindWorker(input: {
  vars: SlotVars;
  runId: string | undefined;
  /** The expanded hook; empty when the project declares none. */
  hook: () => string;
  /** Adds prepare's hook environment to the command. */
  withEnvironment: (hook: string) => string;
  step: (name: string, detail: string) => void;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (!input.runId || !getRun(input.runId)?.engineState?.evalExperiment?.blind) return undefined;
  const hook = input.hook();
  if (!hook) return undefined;
  input.step(PRE_WORKER_UNLOCK_HOOK, 'Unlocking the app fixture before the worker starts...');
  const failure = await runUnlockHook(input.vars, input.withEnvironment(hook), {
    signal: input.signal,
  });
  if (failure) {
    const error: PrepareCommandError = new Error(`Pre-worker unlock failed: ${failure}`);
    error.failedCommand = hook;
    error.failedPhase = PRE_WORKER_UNLOCK_HOOK;
    throw error;
  }
  input.step(PRE_WORKER_UNLOCK_HOOK, 'App fixture unlocked');
  return hook;
}
