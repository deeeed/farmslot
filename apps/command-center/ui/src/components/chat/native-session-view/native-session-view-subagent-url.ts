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

/** The scope of a standalone session's own view. */
export function standaloneSubagentScope(executionNodeId: string, sessionId: string): string {
  return `${executionNodeId || 'local'}:${sessionId}`;
}

/** Opens a standalone session on one of its subagents. */
export function nativeSubagentHref(
  session: { id: string; executionNodeId: string },
  subagentId: string,
): string {
  const { id: sessionId } = session;
  const executionNodeId = session.executionNodeId || 'local';
  const params = new URLSearchParams({ sessionId, executionNodeId });
  scopedSubagentSelectionField(standaloneSubagentScope(executionNodeId, sessionId)).write(
    params,
    subagentId,
  );
  return `#native?${params}`;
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
