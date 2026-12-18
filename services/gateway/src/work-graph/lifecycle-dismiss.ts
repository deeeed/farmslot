import type {
  Run,
  RunStatus,
  WorkGraphArchiveParams,
  WorkGraphArchiveResult,
  WorkGraphDeleteParams,
  WorkGraphDeleteResult,
} from '@farmslot/protocol';

import { cancelGraphQueuedItem, getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { detachBacklogItemFromWorkNode, getBacklogItemSnapshot } from '../backlog/store.js';
import { getAllRuns } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import { invalidWorkGraphParams, type WorkGraphRecord } from './interactive-edges.js';
import { workGraphRuntime } from './runtime-registry.js';

/** Statuses where a graph run no longer does work, so dismissing its plan cannot strand it. */
const SETTLED_RUN_STATUSES = new Set<RunStatus>([
  'done',
  'failed',
  'cancelled',
  'paused',
  'blocked',
  'human-gating',
]);

/** Graph runs still executing; their Run records are never touched by archive or delete. */
export function executingGraphRuns(graphId: string, runs: readonly Run[] = getAllRuns()): Run[] {
  return runs.filter((run) => run.workGraphId === graphId && !SETTLED_RUN_STATUSES.has(run.status));
}

function assertDismissible(snapshot: WorkGraphRecord, force: boolean | undefined, action: string) {
  const executing = executingGraphRuns(snapshot.graph.id);
  if (executing.length && force !== true)
    throw new Error(
      `${action} refused: ${executing.length} run(s) of this plan are still executing ` +
        `(${executing.map((run) => `${run.id} ${run.status}`).join(', ')}). Pass force to continue; runs are kept.`,
    );
}

/** Removes the graph's queued dispatch rows so the scheduler and dispatcher stop acting on it. */
async function cancelQueuedGraphRows(graphId: string, action: string): Promise<number> {
  const rows = getQueueSnapshot().filter(
    (item) => item.workGraphId === graphId && item.status === 'queued' && item.workNodeId,
  );
  let cancelled = 0;
  for (const row of rows) {
    const removed = await cancelGraphQueuedItem({
      workGraphId: graphId,
      workNodeId: row.workNodeId!,
      reason: `Plan ${graphId} was ${action}`,
    });
    if (removed) cancelled += 1;
  }
  return cancelled;
}

function requireDismissParams(params: { graphId?: unknown; force?: unknown }): void {
  if (typeof params.graphId !== 'string' || !params.graphId.trim())
    invalidWorkGraphParams('graphId is required');
  if (params.force !== undefined && typeof params.force !== 'boolean')
    invalidWorkGraphParams('force must be a boolean');
}

/**
 * `workGraph.archive`: hides the plan from default lists and stops scheduling it. Historical
 * runs stay; an active goal is paused so nothing dispatches from an archived plan.
 */
export async function archiveWorkGraph(
  params: WorkGraphArchiveParams,
  originator?: WorkOriginator,
): Promise<WorkGraphArchiveResult> {
  requireDismissParams(params);
  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    if (snapshot.graph.status === 'archived')
      return { graphId: params.graphId, status: 'archived', cancelledQueueItems: 0 };
    assertDismissible(snapshot, params.force, 'Archive');
    const cancelledQueueItems = await cancelQueuedGraphRows(params.graphId, 'archived');
    const now = new Date().toISOString();
    snapshot.graph.status = 'archived';
    snapshot.graph.updatedAt = now;
    const goal = snapshot.graph.executionPolicy;
    if (goal?.state === 'active')
      snapshot.graph.executionPolicy = { ...goal, state: 'paused', updatedAt: now };
    runtime.restampWorkGraph(snapshot, originator);
    await runtime.persistNow(snapshot);
    runtime.emit(snapshot);
    return { graphId: params.graphId, status: 'archived', cancelledQueueItems };
  });
}

/**
 * `workGraph.delete`: removes the plan record and its file. Backlog items are detached so they
 * can join another plan; Run records keep their historical `workGraphId`.
 */
export async function deleteWorkGraph(
  params: WorkGraphDeleteParams,
  originator?: WorkOriginator,
): Promise<WorkGraphDeleteResult> {
  requireDismissParams(params);
  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertDismissible(snapshot, params.force, 'Delete');
    const cancelledQueueItems = await cancelQueuedGraphRows(params.graphId, 'deleted');
    for (const node of snapshot.nodes) {
      if (!node.backlogItemId) continue;
      // Only an item still linked to this node is detached; a removed or relinked item has
      // nothing to release and must not block deleting the plan.
      const item = getBacklogItemSnapshot(node.backlogItemId);
      if (item?.workGraphId !== snapshot.graph.id || item.workNodeId !== node.id) continue;
      await detachBacklogItemFromWorkNode(
        { itemId: node.backlogItemId, graphId: snapshot.graph.id, nodeId: node.id },
        originator,
      );
    }
    await runtime.removeGraphRecord(params.graphId);
    return { graphId: params.graphId, status: 'deleted', cancelledQueueItems };
  });
}
