import {
  type EdgeCondition,
  isStackedPrEdge,
  type NodeFailurePolicy,
  WORK_GRAPH_ERROR_CODES,
  type WorkEdge,
  workGraphGoalEnforcedCaps,
  type WorkGraphSnapshot,
  type WorkNode,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

export function wouldCreateCycle(nodes: readonly WorkNode[], edges: readonly WorkEdge[]): string[] {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node.id, []);
  for (const edge of edges) {
    if (!nodeIds.has(edge.fromNodeId) || !nodeIds.has(edge.toNodeId)) {
      return [edge.id];
    }
    adjacency.get(edge.fromNodeId)?.push(edge.toNodeId);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycle: string[] = [];
  const visit = (nodeId: string): boolean => {
    if (visiting.has(nodeId)) {
      cycle.push(nodeId);
      return true;
    }
    if (visited.has(nodeId)) return false;
    visiting.add(nodeId);
    for (const next of adjacency.get(nodeId) ?? []) {
      if (visit(next)) {
        cycle.push(nodeId);
        return true;
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  };
  for (const node of nodes) {
    if (visit(node.id)) return cycle.reverse();
  }
  return [];
}

export function assertNoCycle(snapshot: Pick<WorkGraphSnapshot, 'nodes' | 'edges'>): void {
  const cycle = wouldCreateCycle(snapshot.nodes, snapshot.edges);
  if (cycle.length > 0) {
    throw new GatewayMethodError(
      WORK_GRAPH_ERROR_CODES.CYCLE,
      `Work graph contains a cycle: ${cycle.join(' -> ')}`,
    );
  }
}

export function assertValidEdgeCondition(
  condition: EdgeCondition | undefined,
  fromNode: WorkNode,
): void {
  if (!condition || typeof condition !== 'object') {
    throw new GatewayMethodError(
      WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
      'Work edge requires a condition',
    );
  }
  if (condition.kind === 'reference-status' && fromNode.kind !== 'reference') {
    throw new Error('reference-status edges must originate from reference nodes');
  }
  if (condition.kind === 'manual' && !condition.gateId?.trim()) {
    throw new GatewayMethodError(
      WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
      'manual edge condition requires a non-empty gateId',
    );
  }
  if (
    condition.kind === 'published' &&
    condition.trigger !== undefined &&
    condition.trigger !== 'pr-opened'
  ) {
    throw new GatewayMethodError(
      WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
      `Invalid published edge trigger: ${String(condition.trigger)}`,
    );
  }
}

/**
 * The node this one stacks on. `upstreamBaseNodeIds` alone does not opt in:
 * only a published/pr-opened stack edge from that node does, so graphs that set
 * the field before stacked runs existed keep their old behaviour.
 */
export function stackUpstreamId(
  snapshot: Pick<WorkGraphSnapshot, 'edges'>,
  node: WorkNode,
  ignoreEdgeId?: string,
): string | undefined {
  const upstreamId = node.upstreamBaseNodeIds?.[0];
  if (!upstreamId) return undefined;
  const optedIn = snapshot.edges.some(
    (edge) =>
      edge.id !== ignoreEdgeId &&
      edge.toNodeId === node.id &&
      edge.fromNodeId === upstreamId &&
      isStackedPrEdge(edge),
  );
  return optedIn ? upstreamId : undefined;
}

export function assertStackEdge(
  snapshot: Pick<WorkGraphSnapshot, 'edges'>,
  fromNode: WorkNode,
  toNode: WorkNode,
  backlogProject: (node: WorkNode) => string | undefined,
  ignoreEdgeId?: string,
): void {
  if (fromNode.kind !== 'backlog' || toNode.kind !== 'backlog') {
    throw new Error(
      'published edges connect backlog nodes: the upstream must be able to open a PR',
    );
  }
  if (backlogProject(fromNode) !== backlogProject(toNode)) {
    throw new Error('published edges connect nodes of the same project: a stack shares one repo');
  }
  const existing = stackUpstreamId(snapshot, toNode, ignoreEdgeId);
  if (existing && existing !== fromNode.id) {
    throw new Error(
      `Work node ${toNode.id} already stacks on ${existing}; a branch has exactly one base`,
    );
  }
}

export function effectiveFailurePolicy(
  snapshot: WorkGraphSnapshot,
  node: WorkNode,
): NodeFailurePolicy {
  // The approved AFK goal envelope (active, paused, exhausted, or held behind an unapproved
  // expansion) replaces the graph default failure policy (ADR-078); a fresh draft does not.
  const goal = snapshot.graph.executionPolicy;
  const goalPolicy = goal ? workGraphGoalEnforcedCaps(goal)?.onFailure : undefined;
  return node.onFailure ?? goalPolicy ?? snapshot.graph.defaultFailurePolicy ?? 'halt';
}

export interface IsolatedSkipReason {
  rootFailedNodeId: string;
  policy: Exclude<NodeFailurePolicy, 'halt'>;
  edgeId: string;
}

/**
 * Walk forward from every failed node whose effective failure policy is
 * `'isolate'` or `'skip-dependents'` along required outbound edges, collecting
 * all direct and transitive downstream dependents to skip cleanly without
 * halting independent sibling branches (ADR-075).
 */
export function computeIsolatedDownstreamSkips(
  snapshot: WorkGraphSnapshot,
): Map<string, IsolatedSkipReason> {
  const skipped = new Map<string, IsolatedSkipReason>();
  const queue: Array<{
    nodeId: string;
    rootFailedNodeId: string;
    policy: Exclude<NodeFailurePolicy, 'halt'>;
  }> = [];

  for (const node of snapshot.nodes) {
    if (node.status !== 'failed') continue;
    const policy = effectiveFailurePolicy(snapshot, node);
    if (policy === 'halt') continue;
    queue.push({ nodeId: node.id, rootFailedNodeId: node.id, policy });
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of snapshot.edges) {
      if (edge.fromNodeId !== current.nodeId || !edge.required) continue;
      if (skipped.has(edge.toNodeId)) continue;
      const target = snapshot.nodes.find((candidate) => candidate.id === edge.toNodeId);
      if (!target || target.status === 'failed') continue;
      skipped.set(edge.toNodeId, {
        rootFailedNodeId: current.rootFailedNodeId,
        policy: current.policy,
        edgeId: edge.id,
      });
      queue.push({
        nodeId: edge.toNodeId,
        rootFailedNodeId: current.rootFailedNodeId,
        policy: current.policy,
      });
    }
  }
  return skipped;
}
