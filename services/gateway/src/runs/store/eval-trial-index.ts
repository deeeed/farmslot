import { isTerminalRunStatus, type Run } from '@farmslot/protocol';

/** Cap group of every unfinished eval trial, kept current by the run store's own writes. */
const groupByRun = new Map<string, string>();
const activeByGroup = new Map<string, number>();
let onChange: (() => void) | undefined;
let notifying = false;

/** One listener, called once after a write in which some group's running count moved. */
export function onActiveEvalTrialsChanged(listener: () => void): void {
  onChange = listener;
}

/** Unfinished trials tagged with the group, whether or not the queue launched them. */
export function activeEvalTrials(capGroupId: string): number {
  return activeByGroup.get(capGroupId) ?? 0;
}

function move(runId: string, group: string | undefined): void {
  const previous = groupByRun.get(runId);
  if (previous === group) return;
  if (previous !== undefined) {
    const left = activeEvalTrials(previous) - 1;
    if (left > 0) activeByGroup.set(previous, left);
    else activeByGroup.delete(previous);
    groupByRun.delete(runId);
  }
  if (group !== undefined) {
    activeByGroup.set(group, activeEvalTrials(group) + 1);
    groupByRun.set(runId, group);
  }
  if (notifying) return;
  notifying = true;
  // Deferred so the listener never runs inside the store write that triggered it.
  queueMicrotask(() => {
    notifying = false;
    onChange?.();
  });
}

export function indexEvalTrial(run: Run): void {
  const group = run.engineState?.evalExperiment?.capGroupId?.trim();
  move(run.id, group && !isTerminalRunStatus(run.status) ? group : undefined);
}

export function unindexEvalTrial(runId: string): void {
  move(runId, undefined);
}
