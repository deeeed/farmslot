import type { Run } from '@farmslot/protocol';

import { contextLaunched } from '../agents/contexts.js';
import { runUsesEvalTrialCapsule } from '../evals/trial-policy.js';

export const BEFORE_WORKER_LAUNCH = 'before-worker-launch';
/** This dispatch launched the run's first worker; no earlier one can have left work. */
export const FIRST_WORKER_LAUNCH = 'first-worker-launch';
export const WORKER_LAUNCH = 'worker-launch';

/** A replay or retained reservation must not start a fresh pre-worker scope. */
export function workerMayHaveStarted(run: Run): boolean {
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
  const record = (phase: string) => {
    failedPhase = phase;
    const io = stepIO.get(run.id);
    stepIO.set(run.id, { ...io, outputs: { ...io?.outputs, failedPhase } });
  };
  return {
    onLaunchAttempt: () => record(WORKER_LAUNCH),
    onFreshLaunchAttempt: () =>
      record(failedPhase === WORKER_LAUNCH ? WORKER_LAUNCH : FIRST_WORKER_LAUNCH),
  };
}

/**
 * A capsule trial whose first worker started but never got its prompt. The delivery marker is
 * written before the first key and cleared only when the composer is confirmed untouched.
 */
function failedBeforeTrialPrompt(run: Run): boolean {
  return (
    runUsesEvalTrialCapsule(run) &&
    !run.engineState?.evalExperiment?.blind?.firstOutput &&
    !run.agentContexts?.some(
      (context) =>
        context.promptDeliveryStartedAt ||
        context.nativeSession ||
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
    ((['find-slot', 'write-task', 'prepare'].includes(failed.name) && !workerMayHaveStarted(run)) ||
      (failed.name === 'dispatch' &&
        (failed.outputs?.failedPhase === BEFORE_WORKER_LAUNCH ||
          (failed.outputs?.failedPhase === FIRST_WORKER_LAUNCH && failedBeforeTrialPrompt(run))))),
  );
}
