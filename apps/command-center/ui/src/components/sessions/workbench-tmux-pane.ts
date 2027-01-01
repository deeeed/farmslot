import type { TmuxWorkerSummary, WorkbenchEntityRef } from '@farmslot/protocol';

/**
 * The live pane a tmux row opens. Only an older gateway names no `target`, and then any pane will
 * do. A named pane is never swapped for another: what is typed there would reach another program.
 */
export function tmuxPaneToOpen(
  ref: Extract<WorkbenchEntityRef, { entity: 'terminal' }>,
  target: string | undefined,
  workers: readonly TmuxWorkerSummary[],
): TmuxWorkerSummary {
  const panes = workers.filter(
    (worker) => worker.ref.nodeId === ref.executionNodeId && worker.ref.session === ref.tmuxSession,
  );
  const [first] = panes;
  if (!first) throw new Error(`tmux session ${ref.tmuxSession} is no longer running.`);
  if (!target) return first;
  const named = panes.find((worker) => worker.ref.target === target);
  if (!named) throw new Error(`its pane ${target} has closed. Try again.`);
  return named;
}
