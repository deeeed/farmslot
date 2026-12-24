import type { Run } from '@farmslot/protocol';

import { contextLaunched } from '../agents/contexts.js';
import { runUsesEvalTrialCapsule } from '../evals/trial-policy.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

export const BEFORE_WORKER_LAUNCH = 'before-worker-launch';
/** This dispatch launched a capsule trial's first worker; no earlier one can have left work. */
export const FIRST_WORKER_LAUNCH = 'first-worker-launch';
export const WORKER_LAUNCH = 'worker-launch';

/** A replay or retained reservation must not start a fresh pre-worker scope. */
export function workerMayHaveStarted(run: Run): boolean {
  // Session and context records alone do not mean work once every launch is known unprompted.
  if (run.engineState?.evalExperiment?.blind?.unprompted && capsuleTrialUnprompted(run))
    return false;
  return Boolean(
    run.metrics.runnerSessionId ||
    run.metrics.runnerSessionPath ||
    run.agentContexts?.some(
      (context) =>
        contextLaunched(context) ||
        context.promptDeliveryStartedAt ||
        context.runnerSessionPath ||
        context.nativeSessionOwner,
    ),
  );
}

/** Records how far a dispatch got before it failed. A fresh launch never hides a reused worker. */
export function trackLaunchPhase(
  run: Run,
  stepIO: Map<string, { outputs?: Record<string, unknown> }>,
) {
  let failedPhase = workerMayHaveStarted(run) ? WORKER_LAUNCH : BEFORE_WORKER_LAUNCH;
  stepIO.set(run.id, { outputs: { failedPhase } });
  // Outlives a gateway restart and a retry, unlike the step's partial output. A prompted trial loses
  // this before the new launch resets its delivery marker. Both are in one run record, so no write
  // can hold the reset marker with this still set.
  const rememberUnprompted = (unprompted: true | undefined) => {
    const engineState = getRun(run.id)?.engineState;
    const experiment = engineState?.evalExperiment;
    if (!experiment?.blind || experiment.blind.unprompted === unprompted) return;
    const blind = { ...experiment.blind, unprompted };
    updateRun(run.id, {
      engineState: { ...engineState, evalExperiment: { ...experiment, blind } },
    });
  };
  if (failedPhase === WORKER_LAUNCH) rememberUnprompted(undefined);
  const record = (phase: string) => {
    failedPhase = phase;
    const io = stepIO.get(run.id);
    stepIO.set(run.id, { ...io, outputs: { ...io?.outputs, failedPhase } });
  };
  return {
    onLaunchAttempt: () => record(WORKER_LAUNCH),
    onFreshLaunchAttempt: async () => {
      if (failedPhase === WORKER_LAUNCH || !runUsesEvalTrialCapsule(run)) {
        record(WORKER_LAUNCH);
        return;
      }
      record(FIRST_WORKER_LAUNCH);
      rememberUnprompted(true);
      await persistRunNow(getRun(run.id) ?? run, 'blind trial first launch');
    },
  };
}

/**
 * A capsule trial whose first worker started but never got its prompt. The delivery marker is
 * written before the first key and cleared only when the composer is confirmed untouched.
 */
function capsuleTrialUnprompted(run: Run): boolean {
  return (
    runUsesEvalTrialCapsule(run) &&
    !run.engineState?.evalExperiment?.blind?.firstOutput &&
    !run.agentContexts?.some(
      (context) =>
        context.promptDeliveryStartedAt ||
        // A native session starts without its prompt, so a refused or failed start leaves neither.
        context.nativeSession?.acceptedAt ||
        context.nativeSession?.recovery ||
        context.nativeSession?.handoffFrom ||
        context.nativeSessionHistory?.length,
    )
  );
}

/**
 * Only a failure positively before any worker got the task may give up replay's prepared
 * checkout: before the launch or, for a capsule trial, before its first prompt.
 */
export function failedBeforeWorkerLaunch(run: Run): boolean {
  if (run.status !== 'failed') return false;
  const failed = run.steps.find((step) => step.status === 'failed');
  return Boolean(
    failed &&
    ((['find-slot', 'grade', 'write-task', 'prepare'].includes(failed.name) &&
      !workerMayHaveStarted(run)) ||
      (failed.name === 'dispatch' &&
        (failed.outputs?.failedPhase === BEFORE_WORKER_LAUNCH ||
          (failed.outputs?.failedPhase === FIRST_WORKER_LAUNCH && capsuleTrialUnprompted(run))))),
  );
}
