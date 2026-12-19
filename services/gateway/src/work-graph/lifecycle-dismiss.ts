import {
  type Run,
  WORK_GRAPH_DISMISS_SETTLED_RUN_STATUSES,
  type WorkGraphArchiveParams,
  type WorkGraphArchiveResult,
  type WorkGraphDeleteParams,
  type WorkGraphDeleteResult,
} from '@farmslot/protocol';

import { cancelGraphQueuedItem, getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { detachBacklogItemFromWorkNode, getBacklogItemSnapshot } from '../backlog/store.js';
import { getAllRuns } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import { queueRowWorkGraphId } from './goal-policy.js';
import { invalidWorkGraphParams, type WorkGraphRecord } from './interactive-edges.js';
import { clearWorkGraphCardsOnArchive } from './plan-cards.js';
import { removePendingPlanCardIndexForGraph } from './plan-cards-reconcile.js';
import { workGraphRuntime } from './runtime-registry.js';
import { syncSessionNodeSubscriptions } from './session-nodes.js';

/** Graph runs still executing; their Run records are never touched by archive or delete. */
export function executingGraphRuns(graphId: string, runs: readonly Run[] = getAllRuns()): Run[] {
  return runs.filter(
    (run) =>
      run.workGraphId === graphId && !WORK_GRAPH_DISMISS_SETTLED_RUN_STATUSES.has(run.status),
  );
}

function assertDismissible(snapshot: WorkGraphRecord, force: boolean | undefined, action: string) {
  const executing = executingGraphRuns(snapshot.graph.id);
  if (executing.length && force !== true)
    throw new Error(
      `${action} refused: ${executing.length} run(s) of this plan are still executing ` +
        `(${executing.map((run) => `${run.id} ${run.status}`).join(', ')}). Pass force to continue; runs are kept.`,
    );
  // A parked run's pending restore can carry an operator decision and resumes when a slot frees.
  // Removing the plan would also lift its AFK hold, so dismissal waits until that restore is
  // dispatched or cancelled through the queue; force does not override this.
  const restores = getQueueSnapshot().filter(
    (row) =>
      row.status !== 'cancelled' &&
      row.restoreRunId !== undefined &&
      queueRowWorkGraphId(row) === snapshot.graph.id,
  );
  if (restores.length)
    throw new Error(
      `${action} refused: ${restores.length} parked run(s) of this plan have a pending restore ` +
        `(${restores.map((row) => row.restoreRunId).join(', ')}). Cancel or finish the restore first.`,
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
    const goal = snapshot.graph.executionPolicy;
    const nextPolicy =
      goal?.state === 'active' ? { ...goal, state: 'paused' as const, updatedAt: now } : goal;
    const candidate: WorkGraphRecord = {
      ...snapshot,
      graph: {
        ...snapshot.graph,
        status: 'archived',
        updatedAt: now,
        ...(nextPolicy ? { executionPolicy: nextPolicy } : {}),
      },
    };
    delete candidate.cards;
    runtime.restampWorkGraph(candidate, originator);
    await runtime.persistNow(candidate);
    snapshot.graph.status = 'archived';
    snapshot.graph.updatedAt = now;
    if (nextPolicy) snapshot.graph.executionPolicy = nextPolicy;
    if (candidate.originator) snapshot.originator = candidate.originator;
    clearWorkGraphCardsOnArchive(snapshot);
    runtime.emit(snapshot);
    syncSessionNodeSubscriptions();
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
    removePendingPlanCardIndexForGraph(params.graphId);
    syncSessionNodeSubscriptions();
    return { graphId: params.graphId, status: 'deleted', cancelledQueueItems };
  });
}
