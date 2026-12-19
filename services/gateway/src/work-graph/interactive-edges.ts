import { isDeepStrictEqual } from 'node:util';

import {
  isRunningWorkNode,
  isSchedulerAuthoritativeGraph,
  isStackedPrEdge,
  WORK_GRAPH_ERROR_CODES,
  type WorkEdge,
  type WorkGraphProjection,
  type WorkGraphRemoveEdgeParams,
  type WorkGraphSnapshot,
  type WorkGraphUpsertEdgeParams,
  type WorkGraphUpsertEdgeResult,
  type WorkNode,
} from '@farmslot/protocol';

import { getBacklogItemSnapshot } from '../backlog/store.js';
import { GatewayMethodError } from '../core/method-error.js';
import type { WorkOriginator } from '../security/work-originator.js';

import {
  assertNoCycle,
  assertStackEdge,
  assertValidEdgeCondition,
  stackUpstreamId,
} from './graph-validation.js';
import { stepHasLiveRun, withdrawQueuedStep } from './step-withdrawal.js';

export type WorkGraphRecord = WorkGraphSnapshot & { originator?: WorkOriginator };

export interface WorkGraphStoreRuntime {
  withMutation<T>(operation: () => Promise<T>): Promise<T>;
  requireGraph(graphId: string): WorkGraphRecord;
  normalizeId(prefix: string, input: string | undefined, title?: string): string;
  assertBacklogAvailableForNode(backlogItemId: string, graphId: string): void;
  restampWorkGraph(snapshot: WorkGraphRecord, originator: WorkOriginator | undefined): void;
  persistNow(snapshot: WorkGraphRecord): Promise<void>;
  emit(snapshot: WorkGraphRecord): void;
  project(snapshot: WorkGraphRecord): WorkGraphProjection;
  schedulerTick(params: { graphId: string }): Promise<unknown>;
}

export function invalidWorkGraphParams(message: string): never {
  throw new GatewayMethodError(WORK_GRAPH_ERROR_CODES.INVALID_PARAMS, message);
}

export function assertMutableWorkGraph(snapshot: WorkGraphRecord, action: string): void {
  if (snapshot.graph.status === 'archived') {
    throw new Error(`${action} cannot mutate an archived work graph`);
  }
}

export function shouldReconcileAfterEdgeMutation(
  status: WorkGraphRecord['graph']['status'],
): boolean {
  return isSchedulerAuthoritativeGraph(status) || status === 'needs-attention';
}

function backlogProject(node: WorkNode): string | undefined {
  return node.backlogItemId ? getBacklogItemSnapshot(node.backlogItemId)?.project : undefined;
}

export function clearOrphanedStackBase(
  snapshot: WorkGraphRecord,
  toNodeId: string,
  fromNodeId: string,
): void {
  const toNode = snapshot.nodes.find((node) => node.id === toNodeId);
  if (
    toNode &&
    toNode.upstreamBaseNodeIds?.[0] === fromNodeId &&
    !stackUpstreamId(snapshot, toNode)
  ) {
    delete toNode.upstreamBaseNodeIds;
  }
}

function findMatchingEdgeIndex(
  edges: readonly WorkEdge[],
  spec: WorkGraphUpsertEdgeParams['edge'],
): number {
  const explicitId = spec.id?.trim();
  const targetBlocks = spec.blocks ?? 'start';
  return edges.findIndex((candidate) =>
    explicitId
      ? candidate.id === explicitId
      : candidate.fromNodeId === spec.fromNodeId &&
        candidate.toNodeId === spec.toNodeId &&
        (candidate.blocks ?? 'start') === targetBlocks,
  );
}

function buildUpsertedEdge(
  runtime: WorkGraphStoreRuntime,
  graphId: string,
  spec: WorkGraphUpsertEdgeParams['edge'],
  existing: WorkEdge | undefined,
): WorkEdge {
  const conditionChanged =
    !existing ||
    existing.fromNodeId !== spec.fromNodeId ||
    existing.toNodeId !== spec.toNodeId ||
    !isDeepStrictEqual(existing.condition, spec.condition);
  const inheritBranchBase = spec.inheritBranchBase ?? existing?.inheritBranchBase;
  return {
    id:
      existing?.id ??
      runtime.normalizeId('we', spec.id?.trim(), `${spec.fromNodeId}-${spec.toNodeId}`),
    graphId,
    fromNodeId: spec.fromNodeId,
    toNodeId: spec.toNodeId,
    condition: structuredClone(spec.condition),
    blocks: spec.blocks ?? existing?.blocks ?? 'start',
    required: spec.required ?? existing?.required ?? true,
    ...(inheritBranchBase !== undefined ? { inheritBranchBase } : {}),
    status: conditionChanged ? 'pending' : existing.status,
    ...(conditionChanged || !existing?.evidence ? {} : { evidence: { ...existing.evidence } }),
    unlock: spec.unlock ?? existing?.unlock ?? { kind: 'enqueue' },
    ...(conditionChanged || !existing?.lastEvaluatedAt
      ? {}
      : { lastEvaluatedAt: existing.lastEvaluatedAt }),
  };
}

/**
 * The next tick reads a pending start link into admitted work as a regressed dependency and stops
 * the whole plan. Live plans therefore refuse the link once the step has a worker or a result, and
 * return true for a step that is only ready or queued, which must be withdrawn first.
 */
function startLinkHoldsBack(snapshot: WorkGraphRecord, toNode: WorkNode, edge: WorkEdge): boolean {
  if (snapshot.graph.status === 'planning' || toNode.kind !== 'backlog') return false;
  if (edge.blocks === 'completion' || !edge.required || edge.status !== 'pending') return false;
  if (isRunningWorkNode(toNode) || toNode.status === 'succeeded' || stepHasLiveRun(toNode))
    throw new Error(
      `Step ${toNode.id} is already ${toNode.status === 'succeeded' ? 'done' : 'running'}; ` +
        'link a step that has not started, or use a completion link.',
    );
  return toNode.status === 'ready' || toNode.status === 'queued';
}

export async function upsertWorkGraphEdgeInteractive(
  runtime: WorkGraphStoreRuntime,
  params: WorkGraphUpsertEdgeParams,
  originator?: WorkOriginator,
): Promise<WorkGraphUpsertEdgeResult> {
  if (!params?.graphId?.trim() || !params.edge || typeof params.edge !== 'object') {
    invalidWorkGraphParams('workGraph.upsertEdge requires graphId and edge');
  }
  const { edge: spec } = params;
  const committed = await runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.upsertEdge');
    const fromNode = snapshot.nodes.find((node) => node.id === spec.fromNodeId);
    if (!fromNode) throw new Error(`fromNode not found: ${spec.fromNodeId}`);
    const toNode = snapshot.nodes.find((node) => node.id === spec.toNodeId);
    if (!toNode) throw new Error(`toNode not found: ${spec.toNodeId}`);
    if (fromNode.id === toNode.id) {
      throw new GatewayMethodError(
        WORK_GRAPH_ERROR_CODES.CYCLE,
        `Work graph contains a cycle: ${fromNode.id} -> ${toNode.id}`,
      );
    }
    assertValidEdgeCondition(spec.condition, fromNode);
    const existingIndex = findMatchingEdgeIndex(snapshot.edges, spec);
    const existing = existingIndex >= 0 ? snapshot.edges[existingIndex] : undefined;
    if (isStackedPrEdge(spec)) {
      assertStackEdge(snapshot, fromNode, toNode, backlogProject, existing?.id);
    }
    const nextEdge = buildUpsertedEdge(runtime, snapshot.graph.id, spec, existing);
    const holdsBack = startLinkHoldsBack(snapshot, toNode, nextEdge);
    const candidateEdges =
      existingIndex >= 0
        ? snapshot.edges.map((candidate, index) => (index === existingIndex ? nextEdge : candidate))
        : [...snapshot.edges, nextEdge];
    // Fail closed before mutating snapshot or persisting anything.
    assertNoCycle({ nodes: snapshot.nodes, edges: candidateEdges });
    if (holdsBack) await withdrawQueuedStep(snapshot, toNode, originator);
    snapshot.edges = candidateEdges;
    if (existing && isStackedPrEdge(existing)) {
      clearOrphanedStackBase(snapshot, existing.toNodeId, existing.fromNodeId);
    }
    if (isStackedPrEdge(nextEdge)) {
      toNode.upstreamBaseNodeIds = [fromNode.id];
    }
    snapshot.graph.updatedAt = new Date().toISOString();
    runtime.restampWorkGraph(snapshot, originator);
    await runtime.persistNow(snapshot);
    runtime.emit(snapshot);
    return {
      edgeId: nextEdge.id,
      created: !existing,
      reconcile: shouldReconcileAfterEdgeMutation(snapshot.graph.status),
    };
  });
  if (committed.reconcile) await runtime.schedulerTick({ graphId: params.graphId });
  const latest = runtime.project(runtime.requireGraph(params.graphId));
  const edge = latest.edges.find((candidate) => candidate.id === committed.edgeId)!;
  return { graph: latest, edge, created: committed.created };
}

export async function removeWorkGraphEdgeInteractive(
  runtime: WorkGraphStoreRuntime,
  params: WorkGraphRemoveEdgeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  const edgeId = params?.edgeId?.trim();
  const fromNodeId = params?.fromNodeId?.trim();
  const toNodeId = params?.toNodeId?.trim();
  if (!params?.graphId?.trim() || (!edgeId && (!fromNodeId || !toNodeId))) {
    invalidWorkGraphParams(
      'workGraph.removeEdge requires graphId and either edgeId or fromNodeId+toNodeId',
    );
  }
  const shouldReconcile = await runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.removeEdge');
    const edgeIndex = snapshot.edges.findIndex((edge) =>
      edgeId
        ? edge.id === edgeId
        : edge.fromNodeId === fromNodeId &&
          edge.toNodeId === toNodeId &&
          (!params.blocks || (edge.blocks ?? 'start') === params.blocks),
    );
    if (edgeIndex < 0) {
      throw new Error(
        edgeId
          ? `Work edge not found: ${edgeId}`
          : `Work edge not found: ${fromNodeId} -> ${toNodeId}`,
      );
    }
    const [removed] = snapshot.edges.splice(edgeIndex, 1);
    if (removed && isStackedPrEdge(removed)) {
      clearOrphanedStackBase(snapshot, removed.toNodeId, removed.fromNodeId);
    }
    snapshot.graph.updatedAt = new Date().toISOString();
    runtime.restampWorkGraph(snapshot, originator);
    await runtime.persistNow(snapshot);
    runtime.emit(snapshot);
    return shouldReconcileAfterEdgeMutation(snapshot.graph.status);
  });
  if (shouldReconcile) await runtime.schedulerTick({ graphId: params.graphId });
  return { graph: runtime.project(runtime.requireGraph(params.graphId)) };
}
