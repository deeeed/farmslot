import type { WorkGraphProjection, WorkNode } from '../contracts/work-graph.js';

import type { LivePlanTarget } from './live-plan-panel.js';

/**
 * Shared node presentation for `#plan` (Command Center) and `PlanScreen` (Companion): titles,
 * session meta, one-tap destinations and pending dependencies, so both clients show the same
 * text and open the same targets for one node.
 */
export function workGraphNodeTitle(
  node: WorkNode,
  titleById?: ReadonlyMap<string, string>,
): string {
  const known = titleById?.get(node.id);
  if (known) return known;
  if (node.kind === 'session')
    return node.session?.label?.trim() || node.session?.nativeSessionId.slice(0, 8) || node.id;
  if (node.kind === 'reference') return node.reference?.title || node.id;
  return node.id;
}

export function workGraphSessionRole(node: WorkNode): string {
  return node.session?.role ?? 'session';
}

/** One-line session meta: role, observed state, pending answer, bound run status. */
export function workGraphSessionMeta(node: WorkNode, runStatus?: string): string {
  const session = node.session;
  return [
    `${workGraphSessionRole(node)} session`,
    session?.observedState ?? 'not observed yet',
    session?.pendingRequest ? 'waiting on your answer' : undefined,
    runStatus
      ? `run ${runStatus}`
      : session?.observedRunStatus
        ? `run ${session.observedRunStatus}`
        : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

export interface WorkGraphNodeLink {
  kind: 'session' | 'run' | 'slot';
  label: string;
  target: LivePlanTarget;
}

/** One-tap destinations: the chat, then the bound (or latest) run, then the bound (or pinned) slot. */
export function workGraphNodeLinks(node: WorkNode): WorkGraphNodeLink[] {
  const links: WorkGraphNodeLink[] = [];
  const session = node.kind === 'session' ? node.session : undefined;
  if (session)
    links.push({
      kind: 'session',
      label: 'Open chat',
      target: {
        kind: 'session',
        sessionId: session.nativeSessionId,
        executionNodeId: session.executionNodeId,
      },
    });
  const runId = session?.runId ?? node.latestRunId;
  if (runId) links.push({ kind: 'run', label: 'Open run', target: { kind: 'run', runId } });
  const slotId = session?.slotId ?? node.pinnedSlotId;
  if (slotId) links.push({ kind: 'slot', label: 'Open slot', target: { kind: 'slot', slotId } });
  return links;
}

export interface WorkGraphNodeDependencies {
  /** Upstream node titles whose required edges are still pending. */
  blockedBy: string[];
  /** Downstream node titles waiting on this node. */
  unblocks: string[];
}

export function workGraphNodeDependencies(
  projection: Pick<WorkGraphProjection, 'nodes' | 'edges'>,
  titleById?: ReadonlyMap<string, string>,
): Map<string, WorkGraphNodeDependencies> {
  const titles = new Map(
    projection.nodes.map((node) => [node.id, workGraphNodeTitle(node, titleById)]),
  );
  const deps = new Map<string, WorkGraphNodeDependencies>(
    projection.nodes.map((node) => [node.id, { blockedBy: [], unblocks: [] }]),
  );
  for (const edge of projection.edges) {
    if (edge.status !== 'pending' || !edge.required) continue;
    const from = titles.get(edge.fromNodeId);
    const to = titles.get(edge.toNodeId);
    if (from) deps.get(edge.toNodeId)?.blockedBy.push(from);
    if (to) deps.get(edge.fromNodeId)?.unblocks.push(to);
  }
  return deps;
}

/** Nodes that need the operator: attention, gated, failed, or a pending session request. */
export function workGraphNodeNeedsAttention(node: WorkNode): boolean {
  return (
    node.status === 'needs-attention' ||
    node.status === 'gated' ||
    node.status === 'failed' ||
    node.session?.pendingRequest === true
  );
}
