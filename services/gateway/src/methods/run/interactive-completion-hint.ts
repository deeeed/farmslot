import { DEV_INTERACTIVE_COMPLETION_ACTIONS, type Run } from '@farmslot/protocol';

/** The one command that ends a paused interactive dev run its worker finished. */
export function interactiveCompletionHint(runId: string): string {
  return `Finish it with \`farmslot run resolve-interactive ${runId} <action>\` (${DEV_INTERACTIVE_COMPLETION_ACTIONS.join(', ')}).`;
}

/** Force-complete cannot end an interactive completion; the refusal names what does. */
export function forceCompleteRefusal(run: Run, status: string): string {
  const refusal = `Run ${run.id} cannot be force-completed in status: ${status}`;
  const awaitsCompletion = run.steps.some(
    (step) =>
      step.name === 'monitor' &&
      step.status === 'running' &&
      step.outputs?.awaitingOperator === true &&
      step.outputs?.reason === 'interactive-completion-operator-owned',
  );
  return awaitsCompletion ? `${refusal}. ${interactiveCompletionHint(run.id)}` : refusal;
}
