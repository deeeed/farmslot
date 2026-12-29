import { isTerminalRunStatus, type Run } from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { expandHook, type ProjectVars, type SlotVars } from '../../core/config.js';
import { withProjectMachineEnv } from '../../core/project-env.js';
import { shellQuote } from '../../core/tmux.js';
import { ownedEpoch } from '../../evals/blind-trial.js';
import { isBlindReviewRun } from '../../evals/trial-policy.js';
import { describeTrackedChanges, readTrackedFiles } from '../../host-services/tracked-files-ops.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { activePrepareAborts, activePrepareSlots } from '../../prepare/shared.js';
import { getRun } from '../../runs/store.js';
import { runUnlockHook } from '../slot/check.js';
import { commandWithHookSupport } from '../slot/hook-support.js';

/**
 * Optional project hook that leaves a blind eval's app fixture unlocked before its worker starts.
 * Contract: docs/reference/blind-eval-trials.md#pre-worker-unlock-hook.
 */
const PRE_WORKER_UNLOCK_HOOK = 'pre_worker_unlock';

interface UnlockInput {
  run: Run;
  vars: SlotVars;
  project: ProjectVars | undefined;
  step: (name: string, detail: string) => void;
  /** Refuses once this dispatch no longer owns the run. */
  options: { assertCurrent?: () => void };
}

/**
 * Unlock a blind eval's app. Prepare may leave the app stopped, so call it once the run's runtime is
 * ready. Dispatch verifies the trial's checkout after this, and only then launches a tmux worker or
 * reserves a native one, so a failure here is a plain refusal.
 */
export async function unlockForBlindWorker(input: UnlockInput): Promise<void> {
  const { run, vars, project } = input;
  // A blind reviewer only reads code, and dispatch started no app for it.
  if (!project || !run.engineState?.evalExperiment?.blind || isBlindReviewRun(run)) return;
  const hook = expandHook(PRE_WORKER_UNLOCK_HOOK, project.projectJson, vars, project);
  if (!hook) return;
  await whileSlotIsHeld(vars.slotId, run, (signal) => runHook(input, project, hook, signal));
}

/**
 * Run `work` in the slot's preparing guard: a cancel or release aborts it and waits for it to end
 * before the slot can go to another run. The run must own the slot before and after.
 */
async function whileSlotIsHeld(
  slotId: string,
  run: Run,
  work: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (activePrepareSlots.has(slotId)) throw new Error(`Slot ${slotId} is already preparing`);
  const controller = new AbortController();
  let settle = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  activePrepareSlots.add(slotId);
  activePrepareAborts.set(slotId, { runId: run.id, abort: () => controller.abort(), settled });
  try {
    // Checked once registered: a release that did not see this guard has already fenced the slot.
    const epoch = await ownedEpoch(run);
    const live = getRun(run.id);
    if (!live || isTerminalRunStatus(live.status))
      throw new Error(`Run ${run.id.slice(0, 8)} ended before its worker launched`);
    await work(controller.signal);
    await ownedEpoch(run, epoch);
  } finally {
    activePrepareSlots.delete(slotId);
    activePrepareAborts.delete(slotId);
    settle();
  }
}

/**
 * Run the project's hook, whatever recipe libraries the worker gets: it runs outside the worker's
 * boundary, so an arm without recipe commands starts from the same app state. A failure stops the
 * launch, since the arms would no longer start equal.
 */
async function runHook(
  { run, vars, step, options }: UnlockInput,
  project: ProjectVars,
  hook: string,
  signal: AbortSignal,
): Promise<void> {
  const checkCurrent = () => {
    if (signal.aborted) throw new Error('Pre-worker unlock cancelled');
    options.assertCurrent?.();
  };
  step(PRE_WORKER_UNLOCK_HOOK, 'Unlocking the app fixture before the worker starts...');
  const support = await ensureNodeSupportBundle(vars, project.runtimeDir || '.agent', {
    projectVars: project,
  });
  checkCurrent();
  const command = support?.supportDir
    ? commandWithHookSupport(hook, support.supportDir, vars)
    : hook;
  const before = await readTrackedFiles(vars, { signal, checkCurrent });
  if (!before) throw new Error(`${vars.remoteRepo} has no Git work tree to unlock for`);
  const failure = await runUnlockHook(
    vars,
    withProjectMachineEnv(
      `( export FARMSLOT_FLOW_TYPE=${shellQuote(run.flowType)}; ${command} )`,
      vars,
      project.projectJson,
      project,
      resolveEffectiveDomain(run.domain, vars.domain),
    ),
    { signal },
  );
  checkCurrent();
  if (failure) throw new Error(`Pre-worker unlock failed: ${failure}`);
  const changes = await describeTrackedChanges(vars, before, { signal, checkCurrent });
  if (changes)
    throw new Error(
      `The ${PRE_WORKER_UNLOCK_HOOK} hook must leave ${vars.remoteRepo} on ${vars.slotId} unchanged, but ${changes}`,
    );
  step(PRE_WORKER_UNLOCK_HOOK, 'App fixture unlocked');
}
