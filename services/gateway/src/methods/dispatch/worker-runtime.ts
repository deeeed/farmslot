import type { Run } from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { expandHook, type ProjectVars, type SlotVars } from '../../core/config.js';
import { withProjectMachineEnv } from '../../core/project-env.js';
import { shellQuote } from '../../core/tmux.js';
import { verifyBlindTrialForDispatch } from '../../evals/blind-trial.js';
import { ensureRunRuntimeReady } from '../../fleet/runtime-ready.js';
import { describeTrackedChanges, readTrackedFiles } from '../../host-services/tracked-files-ops.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { runUnlockHook } from '../slot/check.js';
import { commandWithHookSupport } from '../slot/hook-support.js';

/**
 * Optional project hook that leaves a blind eval's app fixture unlocked before its worker starts.
 * Contract: docs/reference/blind-eval-trials.md#pre-worker-unlock-hook.
 */
const PRE_WORKER_UNLOCK_HOOK = 'pre_worker_unlock';

/**
 * `dispatch`: a new worker's dispatch, before its task is copied. `native-launch`: right before a
 * native host starts the worker, which may be a later attempt than the dispatch that prepared it.
 */
export type WorkerRuntimeStage = 'dispatch' | 'native-launch';

interface WorkerRuntimeInput {
  run: Run;
  vars: SlotVars;
  project: ProjectVars | undefined;
  step: (name: string, detail: string) => void;
  beforeBoot: () => Promise<void>;
  /** Refuses once this dispatch no longer owns the run. */
  assertCurrent?: () => void;
}

/**
 * Boot what the run's worker needs, then unlock a blind eval's app. Prepare may leave the app
 * stopped, so only here is there one to unlock. A native worker is unlocked once, at its launch.
 */
export async function startWorkerRuntime(
  stage: WorkerRuntimeStage,
  input: WorkerRuntimeInput,
): Promise<void> {
  const { run, vars, project } = input;
  await ensureRunRuntimeReady(vars.slotId, run.id, input.beforeBoot, input.assertCurrent);
  if (stage === 'dispatch' && run.transport === 'native') return;
  const unlocked = await unlockForBlindWorker(input);
  // Dispatch verifies the trial after its own stage; a native launch already did, so check again
  // what the hook left behind.
  if (unlocked && stage === 'native-launch')
    await verifyBlindTrialForDispatch(run, true, { vars, project });
}

/**
 * Run the project's hook for a blind eval trial, whatever recipe libraries its worker gets: it runs
 * outside the worker's boundary, so an arm without recipe commands starts from the same app state.
 * A failure stops the launch, since the arms would no longer start equal. Resolves to whether it ran.
 */
async function unlockForBlindWorker(input: WorkerRuntimeInput): Promise<boolean> {
  const { run, vars, project, step } = input;
  if (!project || !run.engineState?.evalExperiment?.blind) return false;
  const hook = expandHook(PRE_WORKER_UNLOCK_HOOK, project.projectJson, vars, project);
  if (!hook) return false;
  step(PRE_WORKER_UNLOCK_HOOK, 'Unlocking the app fixture before the worker starts...');
  const support = await ensureNodeSupportBundle(vars, project.runtimeDir || '.agent', {
    projectVars: project,
  });
  const command = support?.supportDir
    ? commandWithHookSupport(hook, support.supportDir, vars)
    : hook;
  const before = await readTrackedFiles(vars);
  if (!before) throw new Error(`${vars.remoteRepo} has no Git work tree to unlock for`);
  input.assertCurrent?.();
  const failure = await runUnlockHook(
    vars,
    withProjectMachineEnv(
      `( export FARMSLOT_FLOW_TYPE=${shellQuote(run.flowType)}; ${command} )`,
      vars,
      project.projectJson,
      project,
      resolveEffectiveDomain(run.domain, vars.domain),
    ),
  );
  input.assertCurrent?.();
  if (failure) throw new Error(`Pre-worker unlock failed: ${failure}`);
  const changes = await describeTrackedChanges(vars, before);
  if (changes)
    throw new Error(
      `The ${PRE_WORKER_UNLOCK_HOOK} hook must leave ${vars.remoteRepo} on ${vars.slotId} unchanged, but ${changes}`,
    );
  step(PRE_WORKER_UNLOCK_HOOK, 'App fixture unlocked');
  return true;
}
