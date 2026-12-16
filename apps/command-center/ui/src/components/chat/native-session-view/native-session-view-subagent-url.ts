import {
  viewScopedTextField,
  type ViewStateContext,
  type ViewStateField,
  type ViewStateValues,
  viewTextField,
} from '@farmslot/protocol';

/** The one owner of the subagent selection's URL parameters, for the view named by `scope`. */
export function scopedSubagentSelectionField(scope: string): ViewStateField<string> {
  return viewScopedTextField('subagent', 'subagentScope', scope);
}

/** Drop any view's subagent selection, so the next view opens on its Parent. */
export function clearSubagentSelection(values: ViewStateValues): void {
  values.set(scopedSubagentSelectionField(''), '');
}

/** The worker attempt shown in a run's worker conversations. */
export const workerSessionField = viewTextField('workerSession');

/**
 * An explicit switch to another worker attempt: one new history entry that opens the attempt on
 * its Parent. The entry it leaves keeps that attempt's subagent, so Back reopens it.
 */
export function switchWorkerAttempt(state: ViewStateContext, attemptKey: string): void {
  state.update((values) => {
    values.set(workerSessionField, attemptKey);
    clearSubagentSelection(values);
  }, 'push');
}

/**
 * The address of a routed standalone session. Choosing a different session drops the previous
 * one's subagent selection; re-selecting the same session keeps it.
 */
export function routedSessionParams(
  current: URLSearchParams,
  id: string,
  executionNodeId: string,
  idleExecutionNodeId: string,
): URLSearchParams {
  const params = new URLSearchParams(current);
  const switching =
    !id ||
    params.get('sessionId') !== id ||
    (params.get('executionNodeId') || 'local') !== executionNodeId;
  if (switching) scopedSubagentSelectionField('').write(params, '');
  if (id) {
    params.set('sessionId', id);
    params.set('executionNodeId', executionNodeId);
  } else {
    params.delete('sessionId');
    params.set('executionNodeId', idleExecutionNodeId);
  }
  return params;
}
