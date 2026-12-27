import type { SlotVars } from '../../core/config.js';
import { getRun } from '../../runs/store.js';

import { runUnlockHook } from './check.js';
import type { TrackedFilesSnapshot } from './prepare-tracked-files.js';
import type { PrepareCommandError } from './shared.js';

/**
 * Optional project hook that leaves a blind eval's app fixture unlocked before its worker starts.
 * Contract: docs/reference/blind-eval-trials.md#pre-worker-unlock-hook.
 */
const PRE_WORKER_UNLOCK_HOOK = 'pre_worker_unlock';

/**
 * Run the project's hook for a blind eval trial, whatever recipe libraries its worker gets: it runs
 * outside the worker's boundary, so an arm without recipe commands starts from the same app state.
 * A failure fails prepare, since the arms would no longer start equal.
 */
export async function unlockForBlindWorker(input: {
  vars: SlotVars;
  runId: string | undefined;
  /** Empty when the project declares no such hook. */
  expandHook: (name: string) => string;
  /** Adds prepare's hook environment to the command. */
  withEnvironment: (hook: string) => string;
  /** The tracked files before the hook; null without a Git work tree. */
  snapshot: () => Promise<TrackedFilesSnapshot | null>;
  /** Fails when a tracked file differs from the snapshot. */
  check: (before: TrackedFilesSnapshot, phase: string, hook: string) => Promise<unknown>;
  step: (name: string, detail: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  if (!input.runId || !getRun(input.runId)?.engineState?.evalExperiment?.blind) return;
  const hook = input.expandHook(PRE_WORKER_UNLOCK_HOOK);
  if (!hook) return;
  input.step(PRE_WORKER_UNLOCK_HOOK, 'Unlocking the app fixture before the worker starts...');
  const before = await input.snapshot();
  if (!before) throw new Error(`${input.vars.remoteRepo} has no Git work tree to unlock for`);
  const failure = await runUnlockHook(input.vars, input.withEnvironment(hook), {
    signal: input.signal,
  });
  if (failure) {
    const error: PrepareCommandError = new Error(`Pre-worker unlock failed: ${failure}`);
    error.failedCommand = hook;
    error.failedPhase = PRE_WORKER_UNLOCK_HOOK;
    throw error;
  }
  await input.check(before, PRE_WORKER_UNLOCK_HOOK, hook);
  input.step(PRE_WORKER_UNLOCK_HOOK, 'App fixture unlocked');
}
