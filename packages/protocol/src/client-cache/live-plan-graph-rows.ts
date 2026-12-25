import type { BacklogItem } from '../contracts/backlog.js';
import type { WorkEdge, WorkGraphProjection, WorkNode } from '../contracts/work-graph.js';

import type { LivePlanLink, LivePlanRow, LivePlanRun, LivePlanTarget } from './live-plan-panel.js';
import { type LivePlanPrFacts, livePlanPrLink } from './live-plan-pr-facts.js';
import type { LivePlanBuckets } from './live-plan-rows.js';

interface GraphScope {
  facts: LivePlanPrFacts;
  runsById: ReadonlyMap<string, LivePlanRun>;
  backlog: readonly Pick<BacklogItem, 'id' | 'title'>[];
}

interface GraphIndex extends GraphScope {
  graph: WorkGraphProjection;
  nodes: ReadonlyMap<string, WorkNode>;
  titles: ReadonlyMap<string, string>;
}

function nodeRun(node: WorkNode, { runsById }: GraphScope): LivePlanRun | undefined {
  const runId = node.latestRunId ?? node.session?.runId;
  return runId ? runsById.get(runId) : undefined;
}

function nodeLabel(node: WorkNode, index: GraphIndex): string {
  if (node.kind === 'session') return node.session?.label || node.id;
  if (node.kind === 'reference') return node.reference?.title || node.id;
  return index.titles.get(node.backlogItemId ?? '') || nodeRun(node, index)?.ticketOrPr || node.id;
}

function nodeTarget(graphId: string, node: WorkNode): LivePlanTarget {
  if (node.kind === 'session' && node.session)
    return {
      kind: 'session',
      sessionId: node.session.nativeSessionId,
      executionNodeId: node.session.executionNodeId,
    };
  if (node.latestRunId) return { kind: 'run', runId: node.latestRunId };
  return { kind: 'graph', graphId, nodeId: node.id };
}

/** Pending edges that hold a node back. */
const pending = (edges: readonly WorkEdge[]) =>
  edges.filter((edge) => edge.required && edge.status === 'pending');

/** `PR #12 to merge` when the edge waits on a known PR, else the upstream node's title. */
function blocker(upstream: WorkNode, edge: WorkEdge | undefined, index: GraphIndex) {
  const run = nodeRun(upstream, index);
  const pr = run && index.facts.prForRun(run);
  const number = edge?.evidence?.prNumber ?? pr?.number ?? run?.prNumber;
  const label = nodeLabel(upstream, index);
  const link: LivePlanLink[] = pr ? [livePlanPrLink(pr)] : [];
  if (edge?.condition.kind === 'merged')
    return { text: number ? `PR #${number} to merge` : `${label} to merge`, link };
  if (edge?.condition.kind === 'published') return { text: `${label} to open its PR`, link };
  return { text: label, link };
}

function upNextRow(row: LivePlanRow, node: WorkNode, index: GraphIndex): LivePlanRow {
  const edges = pending(index.graph.edges);
  const byUpstream = new Map<string, WorkEdge | undefined>(
    node.waitingOn.flatMap(({ upstreamNodeId, edgeId }) =>
      upstreamNodeId
        ? [[upstreamNodeId, index.graph.edges.find((edge) => edge.id === edgeId)] as const]
        : [],
    ),
  );
  for (const edge of edges)
    if (edge.toNodeId === node.id && !byUpstream.get(edge.fromNodeId))
      byUpstream.set(edge.fromNodeId, edge);
  const blockers = [...byUpstream].flatMap(([id, edge]) => {
    const upstream = index.nodes.get(id);
    return upstream ? [blocker(upstream, edge, index)] : [];
  });
  const unblocks = edges.flatMap((edge) => {
    const downstream = edge.fromNodeId === node.id ? index.nodes.get(edge.toNodeId) : undefined;
    return downstream ? [nodeLabel(downstream, index)] : [];
  });
  const waits = blockers.length
    ? `Waits on ${blockers.map(({ text }) => text).join(', ')}`
    : (node.waitingOn[0]?.detail ?? (node.status === 'planned' ? 'Planned' : 'Ready to start'));
  const links = blockers.flatMap(({ link }) => link);
  return {
    ...row,
    detail: unblocks.length ? `${waits} · unblocks ${unblocks.join(', ')}` : waits,
    ...(links.length ? { links } : {}),
  };
}

/** What can start next comes first; a plan that is not started yet comes last. */
const UP_NEXT_ORDER: readonly WorkNode['status'][] = ['queued', 'ready', 'waiting', 'planned'];
const CALL_STATUSES = new Set<WorkNode['status']>(['needs-attention', 'gated', 'failed']);

function addGoalApproval(buckets: LivePlanBuckets, { graph }: WorkGraphProjection): void {
  const policy = graph.executionPolicy;
  if (policy?.state !== 'draft') return;
  buckets.needsYourCall.push({
    key: `goal:${graph.id}`,
    label: 'Approve AFK goal',
    detail: `${policy.maxConcurrentSlots} slot(s), on failure: ${policy.onFailure}`,
    badge: 'draft',
    tone: 'attention',
    target: { kind: 'graph', graphId: graph.id },
  });
}

export function addGraphRows(
  buckets: LivePlanBuckets,
  graph: WorkGraphProjection,
  scope: GraphScope,
): void {
  const graphId = graph.graph.id;
  addGoalApproval(buckets, graph);
  const index: GraphIndex = {
    ...scope,
    graph,
    nodes: new Map(graph.nodes.map((node) => [node.id, node])),
    titles: new Map(scope.backlog.map(({ id, title }) => [id, title])),
  };
  // A node whose run or chat already has a row is not listed a second time, unless it now asks.
  const asking = new Set(buckets.needsYourCall.map(({ key }) => key));
  const flying = new Set(buckets.inFlight.map(({ key }) => key));
  const upNext: { order: number; row: LivePlanRow }[] = [];
  for (const node of graph.nodes) {
    const { session } = node;
    const keys = [
      `run:${node.latestRunId}`,
      `session:${session?.executionNodeId}/${session?.nativeSessionId}`,
    ];
    const manualGate = node.waitingOn.find((reason) => reason.kind === 'manual-gate');
    const calls = CALL_STATUSES.has(node.status) || manualGate;
    if (keys.some((key) => asking.has(key) || (!calls && flying.has(key)))) continue;
    const row: LivePlanRow = {
      key: `node:${node.id}`,
      label: nodeLabel(node, index),
      badge: node.status,
      tone: 'muted',
      target: nodeTarget(graphId, node),
    };
    const order = UP_NEXT_ORDER.indexOf(node.status);
    if (calls) {
      const detail = (manualGate ?? node.waitingOn[0])?.detail;
      buckets.needsYourCall.push({ ...row, ...(detail ? { detail } : {}), tone: 'attention' });
    }
    // An idle chat is not queued work; live lanes show under In Flight instead.
    else if (order >= 0 && node.kind !== 'session')
      upNext.push({ order, row: upNextRow(row, node, index) });
    else if (node.kind === 'session' && node.status === 'running')
      buckets.inFlight.push({ ...row, tone: 'active' });
  }
  upNext.sort((a, b) => a.order - b.order);
  buckets.upNext.push(...upNext.map(({ row }) => row));
}
