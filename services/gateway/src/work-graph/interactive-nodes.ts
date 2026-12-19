import {
  EDITABLE_WORK_GRAPH_STATUSES,
  isRemovableWorkNode,
  type WorkGraphProjection,
  type WorkGraphRemoveNodeParams,
  type WorkNode,
  type WorkReferenceStatus,
} from '@farmslot/protocol';

import { getQueueSnapshot } from '../backlog/dispatch-queue.js';
import {
  assertBacklogItemAttachedToWorkNode,
  detachBacklogItemFromWorkNode,
  getBacklogItemSnapshot,
} from '../backlog/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import {
  assertMutableWorkGraph,
  clearOrphanedStackBase,
  shouldReconcileAfterEdgeMutation,
  type WorkGraphRecord,
  type WorkGraphStoreRuntime,
} from './interactive-edges.js';
import { referenceStatusToNodeStatus } from './node-kinds.js';

export function assertAcceptsNewSteps(snapshot: WorkGraphRecord, action: string): void {
  if (EDITABLE_WORK_GRAPH_STATUSES.has(snapshot.graph.status)) return;
  throw new Error(
    `${action} cannot add steps to a plan that is ${snapshot.graph.status}; clone it into a new draft`,
  );
}

/** Draft plans hold steps as `planned`; live plans hand them straight to the scheduler. */
export function initialNodeStatus(
  snapshot: WorkGraphRecord,
  referenceStatus: WorkReferenceStatus | undefined,
): WorkNode['status'] {
  if (snapshot.graph.status === 'planning') return 'planned';
  return referenceStatus ? referenceStatusToNodeStatus(referenceStatus) : 'waiting';
}

function hasExecutionFacts(snapshot: WorkGraphRecord, node: WorkNode): boolean {
  return (
    Boolean(node.currentRootRunId || node.currentFamilyId || node.latestRunId) ||
    snapshot.ledger.some((entry) => entry.nodeId === node.id) ||
    getQueueSnapshot().some(
      (entry) => entry.workGraphId === snapshot.graph.id && entry.workNodeId === node.id,
    ) ||
    Boolean(node.backlogItemId && getBacklogItemSnapshot(node.backlogItemId)?.runId)
  );
}

function assertNodeRemovable(snapshot: WorkGraphRecord, node: WorkNode): void {
  const draft = snapshot.graph.status === 'planning';
  if (!draft && !isRemovableWorkNode(node)) {
    throw new Error(
      `Cannot remove step ${node.id}: it is ${node.status} and its work is already under way`,
    );
  }
  if (draft && !snapshot.graph.retryHistory?.length) return;
  if (hasExecutionFacts(snapshot, node)) {
    throw new Error(
      draft
        ? 'Cannot remove a retried graph node with retained execution facts'
        : `Cannot remove step ${node.id}: it has recorded queue or run history`,
    );
  }
}

/** Unlinks a step that has not started, with its links, from a draft or live plan. */
export async function removeWorkGraphNodeInteractive(
  runtime: WorkGraphStoreRuntime,
  params: WorkGraphRemoveNodeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  const reconcile = await runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.removeNode');
    const node = snapshot.nodes.find((candidate) => candidate.id === params.nodeId);
    if (!node) throw new Error(`Work node not found: ${params.nodeId}`);
    assertNodeRemovable(snapshot, node);
    const link = { itemId: node.backlogItemId ?? '', graphId: snapshot.graph.id, nodeId: node.id };
    if (node.backlogItemId) assertBacklogItemAttachedToWorkNode(link);
    const previousNodes = structuredClone(snapshot.nodes);
    const previousEdges = snapshot.edges;
    const downstream = snapshot.edges.filter((edge) => edge.fromNodeId === node.id);
    snapshot.nodes = snapshot.nodes.filter((candidate) => candidate.id !== node.id);
    snapshot.edges = snapshot.edges.filter(
      (edge) => edge.fromNodeId !== node.id && edge.toNodeId !== node.id,
    );
    for (const edge of downstream) clearOrphanedStackBase(snapshot, edge.toNodeId, node.id);
    snapshot.graph.updatedAt = new Date().toISOString();
    try {
      if (node.backlogItemId) await detachBacklogItemFromWorkNode(link, originator);
      runtime.restampWorkGraph(snapshot, originator);
      await runtime.persistNow(snapshot);
    } catch (err) {
      snapshot.nodes = previousNodes;
      snapshot.edges = previousEdges;
      throw err;
    }
    runtime.emit(snapshot);
    return shouldReconcileAfterEdgeMutation(snapshot.graph.status);
  });
  if (reconcile) await runtime.schedulerTick({ graphId: params.graphId });
  return { graph: runtime.project(runtime.requireGraph(params.graphId)) };
}
