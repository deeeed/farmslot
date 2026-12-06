import { isTerminalRunStatus, type RunListRow, type RunStep } from '@farmslot/protocol';

export function isActiveInteractiveDevRun(run: RunListRow): boolean {
  return run.flowType === 'dev' && run.mode === 'interactive' && !isTerminalRunStatus(run.status);
}

export function isInteractiveCompletionAwaitingOperator(run: RunListRow | undefined): boolean {
  if (!run || run.status !== 'paused' || !isActiveInteractiveDevRun(run)) return false;
  const monitor = run.steps.find((step) => step.name === 'monitor');
  return (
    monitor?.status === 'running' &&
    monitor.outputs?.awaitingOperator === true &&
    monitor.outputs?.reason === 'interactive-completion-operator-owned'
  );
}

export function pipelineDisplayStep(
  step: RunStep,
  waitingForPreGateReviews: boolean,
  run: RunListRow | undefined,
): RunStep {
  if (isInteractiveCompletionAwaitingOperator(run) && step.name === 'monitor') {
    return {
      ...step,
      status: 'done',
      detail: 'Worker finished; waiting for operator action',
    };
  }
  if (!waitingForPreGateReviews) return step;
  if (step.name !== 'complete' && step.name !== 'human-gate') return step;
  return {
    ...step,
    status: 'pending',
    detail: step.name === 'complete' ? 'waiting for reviews' : 'waiting for package',
    startedAt: undefined,
    completedAt: undefined,
    durationMs: undefined,
  };
}
