import {
  isCompletionPrerequisiteFailure,
  isGateParkInFlightOrFreed,
  PipelineSteps,
  type Run,
} from '@farmslot/protocol';

function monitorStepWorkerSignalStatus(run: Run): unknown {
  const monitorStep = run.steps.find((step) => step.name === PipelineSteps.MONITOR);
  if (monitorStep?.status !== 'done') return undefined;
  const outputs = monitorStep.outputs;
  if (!outputs || typeof outputs !== 'object') return undefined;
  const workerSignal = (outputs as { workerSignal?: unknown }).workerSignal;
  if (!workerSignal || typeof workerSignal !== 'object') return undefined;
  return (workerSignal as { status?: unknown }).status;
}

export function isMonitorBlockedRecoveryCandidate(run: Run): boolean {
  return (
    run.status === 'blocked' &&
    !!run.completedAt &&
    monitorStepWorkerSignalStatus(run) === 'blocked'
  );
}

/** The slot could not run it, and stays that way until an operator repairs the slot. */
function isReadinessRefusal(run: Run): boolean {
  return run.steps.some(
    (step) => step.status === 'failed' && step.outputs?.failureKind === 'infra-readiness',
  );
}

/** Whether a finished run may be replayed without an operator. */
export function isAutoRecoveryCandidateRun(run: Run): boolean {
  // ADR-054 `free-slot`: a gate-parked run is waiting on an operator, not
  // failing. Auto-recovery would replay a step against a worker the park
  // stopped, on a slot the park may already have handed to a successor.
  if (isGateParkInFlightOrFreed(run) || isCompletionPrerequisiteFailure(run)) return false;
  if (isReadinessRefusal(run)) return false;
  return run.status === 'failed' || isMonitorBlockedRecoveryCandidate(run);
}
