import type {
  LivePlanTarget,
  WorkGraphExecutionPolicy,
  WorkGraphProjection,
  WorkNode,
} from '@farmslot/protocol';

/** One tappable destination on an expanded Plan graph node. */
export interface PlanNodeLink {
  key: 'session' | 'run' | 'slot';
  label: string;
  target: LivePlanTarget;
}

/** Display model for one expanded node row in the Companion Plan graph card. */
export interface PlanGraphNodeView {
  id: string;
  title: string;
  kind: WorkNode['kind'];
  meta: string;
  attention: boolean;
  /** Upstream node titles whose required edges are still pending. */
  blockedBy: string[];
  /** Downstream node titles waiting on this node. */
  unblocks: string[];
  links: PlanNodeLink[];
}

export function planGraphNodeTitle(
  node: WorkNode,
  titleById?: ReadonlyMap<string, string>,
): string {
  return (
    titleById?.get(node.id) ??
    node.session?.label ??
    node.reference?.title ??
    node.backlogItemId ??
    node.id
  );
}

function sessionMeta(node: WorkNode): string {
  const session = node.session;
  const parts = [
    `${session?.role ?? 'other'} session`,
    session?.observedState ?? 'unobserved',
    session?.pendingRequest ? 'needs your answer' : undefined,
    session?.observedRunStatus ? `run ${session.observedRunStatus}` : undefined,
    node.status,
  ];
  return parts.filter(Boolean).join(' · ');
}

function nodeLinks(node: WorkNode): PlanNodeLink[] {
  const links: PlanNodeLink[] = [];
  const session = node.session;
  if (node.kind === 'session' && session)
    links.push({
      key: 'session',
      label: 'Session',
      target: {
        kind: 'session',
        sessionId: session.nativeSessionId,
        executionNodeId: session.executionNodeId,
      },
    });
  const runId = session?.runId ?? node.latestRunId;
  if (runId) links.push({ key: 'run', label: 'Run', target: { kind: 'run', runId } });
  const slotId = session?.slotId ?? node.pinnedSlotId;
  if (slotId) links.push({ key: 'slot', label: 'Slot', target: { kind: 'slot', slotId } });
  return links;
}

/**
 * Expanded node rows for one graph: session nodes show role and gateway-observed state, every
 * node lists the pending dependency edges that block it and the nodes it unblocks.
 */
export function planGraphNodeViews(
  projection: Pick<WorkGraphProjection, 'nodes' | 'edges'>,
  titleById?: ReadonlyMap<string, string>,
): PlanGraphNodeView[] {
  const titles = new Map(
    projection.nodes.map((node) => [node.id, planGraphNodeTitle(node, titleById)]),
  );
  const blockedBy = new Map<string, string[]>();
  const unblocks = new Map<string, string[]>();
  for (const edge of projection.edges) {
    if (edge.status !== 'pending' || !edge.required) continue;
    const from = titles.get(edge.fromNodeId);
    const to = titles.get(edge.toNodeId);
    if (from) blockedBy.set(edge.toNodeId, [...(blockedBy.get(edge.toNodeId) ?? []), from]);
    if (to) unblocks.set(edge.fromNodeId, [...(unblocks.get(edge.fromNodeId) ?? []), to]);
  }
  return projection.nodes.map((node) => ({
    id: node.id,
    title: titles.get(node.id) ?? node.id,
    kind: node.kind,
    meta:
      node.kind === 'session'
        ? sessionMeta(node)
        : `${node.status}${node.onFailure ? ` · onFailure:${node.onFailure}` : ''}`,
    attention:
      node.status === 'needs-attention' ||
      node.status === 'gated' ||
      node.status === 'failed' ||
      node.session?.pendingRequest === true,
    blockedBy: blockedBy.get(node.id) ?? [],
    unblocks: unblocks.get(node.id) ?? [],
    links: nodeLinks(node),
  }));
}

/** Goal controls the operator may use in the current goal state. */
export function planGoalControls(policy: WorkGraphExecutionPolicy | undefined): {
  canActivate: boolean;
  canPause: boolean;
} {
  return {
    canActivate: policy?.state === 'draft' || policy?.state === 'paused',
    canPause: policy?.state === 'active',
  };
}
