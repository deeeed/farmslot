import type { RunStatus } from '../contracts/runs/status.js';
import type { WorkGraphProjection } from '../contracts/work-graph.js';

/**
 * Shared Dismiss / Delete / "Clear stale or settled" rules for `#plan` Overview cards in
 * Command Center and Companion. The gateway re-checks executing runs on every call; these
 * helpers only decide what the UI offers.
 */
export const WORK_GRAPH_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Run statuses `workGraph.archive` / `workGraph.delete` do not count as executing. */
export const WORK_GRAPH_DISMISS_SETTLED_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'done',
  'failed',
  'cancelled',
  'paused',
  'blocked',
  'human-gating',
]);

export interface WorkGraphDismissRun {
  status: RunStatus;
  workGraphId?: string;
}

export function workGraphExecutingRunCount(
  graphId: string,
  runs: readonly WorkGraphDismissRun[],
): number {
  return runs.filter(
    (run) =>
      run.workGraphId === graphId && !WORK_GRAPH_DISMISS_SETTLED_RUN_STATUSES.has(run.status),
  ).length;
}

export type WorkGraphCleanupReason = 'settled' | 'stale';

/**
 * Why a plan is safe to clear in bulk: `settled` (done or failed) or `stale` (not scheduling
 * and untouched for a week). Plans with executing runs are never offered.
 */
export function workGraphCleanupReason(
  projection: Pick<WorkGraphProjection, 'graph'>,
  runs: readonly WorkGraphDismissRun[],
  nowMs: number,
): WorkGraphCleanupReason | undefined {
  const { graph } = projection;
  if (graph.status === 'archived') return undefined;
  if (workGraphExecutingRunCount(graph.id, runs) > 0) return undefined;
  if (graph.status === 'done' || graph.status === 'failed') return 'settled';
  const idle = graph.status === 'planning' || graph.status === 'paused';
  const updatedMs = Date.parse(graph.updatedAt);
  return idle && Number.isFinite(updatedMs) && nowMs - updatedMs >= WORK_GRAPH_STALE_AFTER_MS
    ? 'stale'
    : undefined;
}

export function workGraphsToClear<T extends Pick<WorkGraphProjection, 'graph'>>(
  graphs: readonly T[],
  runs: readonly WorkGraphDismissRun[],
  nowMs: number,
): T[] {
  return graphs.filter((graph) => workGraphCleanupReason(graph, runs, nowMs) !== undefined);
}

/** Confirmation copy for Delete; Dismiss (archive) is reversible through `includeArchived`. */
export function workGraphDeleteConfirmText(
  projection: Pick<WorkGraphProjection, 'graph' | 'nodes'>,
  executingRuns: number,
): string {
  const base = `Delete plan "${projection.graph.title}" (${projection.nodes.length} step(s))? Runs are kept; backlog items are detached.`;
  return executingRuns > 0
    ? `${base} ${executingRuns} run(s) are still executing and will keep running.`
    : base;
}
