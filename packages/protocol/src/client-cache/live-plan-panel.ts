import type { RunStatus } from '../contracts/runs/status.js';
import type { WorkGraphProjection, WorkNode } from '../contracts/work-graph.js';
import { workGraphGoalDispatchHold } from '../contracts/work-graph-goal.js';
import { workNodeSessionRoute } from '../contracts/work-graph-session.js';
import type { NativeSessionSummary } from '../rpc/native-session.js';

/**
 * Shared Live Plan panel model (MANUAL-000245): one deterministic projection of the active Lead
 * WorkGraph, its ADR-079 child sessions and their runs into four sections. Command Center and
 * Companion render the same rows so the cockpit cannot drift between apps.
 */
export type LivePlanSession = Pick<NativeSessionSummary, 'id' | 'executionNodeId' | 'state'> &
  Partial<Pick<NativeSessionSummary, 'name' | 'hierarchy' | 'workLinks' | 'pendingRequestSince'>>;

export interface LivePlanRun {
  id: string;
  status: RunStatus;
  ticketOrPr: string;
  project?: string;
  prNumber?: number;
  slotId?: string | null;
  workGraphId?: string;
  workNodeId?: string;
  mergedAt?: string | null;
  completedAt?: string;
  updatedAt?: string;
}

export type LivePlanTarget =
  | { kind: 'session'; sessionId: string; executionNodeId: string }
  | { kind: 'run'; runId: string }
  | { kind: 'slot'; slotId: string }
  /** An open pull request linked to a session (ADR-079 work links); opens on the forge. */
  | { kind: 'pr'; url: string; number: number }
  | { kind: 'graph'; graphId: string; nodeId?: string };

export interface LivePlanRow {
  key: string;
  label: string;
  detail?: string;
  badge?: string;
  tone: 'attention' | 'active' | 'muted' | 'success';
  target?: LivePlanTarget;
}

export interface LivePlanSections {
  needsYourCall: LivePlanRow[];
  inFlight: LivePlanRow[];
  upNext: LivePlanRow[];
  shippedToday: { count: number; recent: LivePlanRow[] };
  goal?: { label: string; detail: string; tone: LivePlanRow['tone'] };
}

export interface LivePlanInput {
  graph?: WorkGraphProjection | null;
  /** Lead session plus its descendants (ADR-079 `hierarchy`). */
  sessions: readonly LivePlanSession[];
  runs: readonly LivePlanRun[];
  /** Local day boundary used for "Shipped Today" (ms since epoch). */
  startOfDayMs: number;
  /** Max rows per section; extra rows stay reachable through `#plan`. */
  limit?: number;
}

const ACTIVE_RUN = new Set<RunStatus>([
  'grading',
  'writing-task',
  'slot-finding',
  'preparing',
  'dispatching',
  'monitoring',
  'reviewing',
  'fixing',
  'review-failed',
  'reconciling',
  'completing',
  'ci-watching',
]);
const CALL_RUN = new Set<RunStatus>(['human-gating', 'needs-decision', 'blocked']);

/** Sessions in the tree rooted at `rootSessionId` (root included), following `hierarchy`. */
export function livePlanSessionTree<T extends LivePlanSession>(
  sessions: readonly T[],
  rootSessionId: string,
): T[] {
  const included = new Set([rootSessionId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const session of sessions) {
      const parent = session.hierarchy?.parentSessionId;
      if (!included.has(session.id) && parent && included.has(parent)) {
        included.add(session.id);
        grew = true;
      }
    }
  }
  return sessions.filter((session) => included.has(session.id));
}

function sessionRow(session: LivePlanSession, detail: string, tone: LivePlanRow['tone']) {
  return {
    key: `session:${session.executionNodeId}/${session.id}`,
    label: session.name?.trim() || session.hierarchy?.laneLabel || session.id.slice(0, 8),
    detail,
    badge: session.state,
    tone,
    target: {
      kind: 'session' as const,
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
    },
  } satisfies LivePlanRow;
}

function runRow(run: LivePlanRun, tone: LivePlanRow['tone']): LivePlanRow {
  return {
    key: `run:${run.id}`,
    label: run.prNumber ? `PR #${run.prNumber}` : run.ticketOrPr,
    detail: [run.project, run.slotId].filter(Boolean).join(' · ') || undefined,
    badge: run.status,
    tone,
    target: { kind: 'run', runId: run.id },
  };
}

function nodeLabel(node: WorkNode, runsById: ReadonlyMap<string, LivePlanRun>): string {
  if (node.kind === 'session') return node.session?.label || node.id;
  if (node.kind === 'reference') return node.reference?.title || node.id;
  const run = node.latestRunId ? runsById.get(node.latestRunId) : undefined;
  return run?.ticketOrPr || node.id;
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

/** Goal envelope summary for a graph, or `undefined` when it has no AFK goal. */
export function livePlanGoalSummary(graph: WorkGraphProjection): LivePlanSections['goal'] {
  const policy = graph.graph.executionPolicy;
  if (!policy) return undefined;
  const usage = policy.usage;
  const parts = [
    `${usage?.inFlightSlots ?? 0}/${policy.maxConcurrentSlots} slots`,
    policy.maxSpendUsd !== undefined
      ? `$${(usage?.spentUsd ?? 0).toFixed(2)} / $${policy.maxSpendUsd.toFixed(2)}`
      : undefined,
    policy.maxDurationMin !== undefined
      ? `${Math.floor(usage?.elapsedMin ?? 0)} / ${policy.maxDurationMin} min`
      : undefined,
  ].filter(Boolean);
  const hold = workGraphGoalDispatchHold(policy, usage?.inFlightSlots ?? 0);
  const tone: LivePlanRow['tone'] =
    policy.state === 'active' ? 'active' : policy.state === 'exhausted' ? 'attention' : 'muted';
  return {
    label: `AFK goal: ${policy.state}`,
    detail: hold ? `${parts.join(' · ')} - ${hold}` : parts.join(' · '),
    tone,
  };
}

interface SectionBuckets {
  needsYourCall: LivePlanRow[];
  inFlight: LivePlanRow[];
  upNext: LivePlanRow[];
  shipped: LivePlanRow[];
}

const IDLE_STATES = new Set<LivePlanSession['state']>(['idle', 'closing', 'closed']);
const PRS_PER_IDLE_SESSION = 3;

/**
 * Keeps an idle lane's linked PRs reachable: a PR the session opened stays In Flight until a run
 * linked to that same session records its merge. The panel has no forge state for a link, so the
 * row says `linked` rather than claiming the PR is open, and CI/review status stays on the PR.
 */
function idleSessionPrRows(
  session: LivePlanSession,
  runsById: ReadonlyMap<string, LivePlanRun>,
): LivePlanRow[] {
  if (!IDLE_STATES.has(session.state)) return [];
  const label = session.name?.trim() || session.hierarchy?.laneLabel || session.id.slice(0, 8);
  const merged = new Set(
    (session.workLinks?.runIds ?? []).flatMap((runId) => {
      const run = runsById.get(runId);
      return run?.mergedAt && run.prNumber ? [run.prNumber] : [];
    }),
  );
  return (session.workLinks?.prs ?? [])
    .filter((pr) => pr.role !== 'reviewed' && !merged.has(pr.number))
    .slice(0, PRS_PER_IDLE_SESSION)
    .map((pr) => ({
      key: `pr:${pr.repo}#${pr.number}`,
      label: `PR #${pr.number}`,
      detail: `${pr.repo} · from ${label} (chat idle)`,
      badge: 'linked',
      tone: 'active' as const,
      target: { kind: 'pr' as const, url: pr.url, number: pr.number },
    }));
}

function addSessionRows(
  buckets: SectionBuckets,
  sessions: readonly LivePlanSession[],
  runsById: ReadonlyMap<string, LivePlanRun>,
): void {
  const listedPrs = new Set<string>();
  for (const session of sessions) {
    for (const row of idleSessionPrRows(session, runsById)) {
      if (listedPrs.has(row.key)) continue;
      listedPrs.add(row.key);
      buckets.inFlight.push(row);
    }
    if (session.state === 'waiting' || session.pendingRequestSince)
      buckets.needsYourCall.push(sessionRow(session, 'Waiting on your answer', 'attention'));
    else if (session.state === 'failed')
      buckets.needsYourCall.push(sessionRow(session, 'Session failed', 'attention'));
    else if (session.state === 'running' || session.state === 'starting') {
      const prs = session.workLinks?.prs.map((pr) => `#${pr.number}`).join(' ');
      buckets.inFlight.push(sessionRow(session, prs ? `Working · ${prs}` : 'Working', 'active'));
    }
  }
}

/** Shipped means a recorded merge; a finished run with an unmerged PR is not shipped yet. */
function runShippedAt(run: LivePlanRun): number {
  return run.mergedAt ? Date.parse(run.mergedAt) : Number.NaN;
}

function addRunRows(buckets: SectionBuckets, runs: readonly LivePlanRun[], startOfDayMs: number) {
  for (const run of runs) {
    if (CALL_RUN.has(run.status)) buckets.needsYourCall.push(runRow(run, 'attention'));
    else if (ACTIVE_RUN.has(run.status)) buckets.inFlight.push(runRow(run, 'active'));
    else if (run.status === 'done' && run.prNumber && !run.mergedAt)
      buckets.inFlight.push({ ...runRow(run, 'active'), badge: 'awaiting merge' });
    if (runShippedAt(run) >= startOfDayMs) buckets.shipped.push(runRow(run, 'success'));
  }
}

function upNextDetail(
  node: WorkNode,
  nodesById: ReadonlyMap<string, WorkNode>,
  runsById: ReadonlyMap<string, LivePlanRun>,
): string {
  const blockers = node.waitingOn
    .map((reason) => (reason.upstreamNodeId ? nodesById.get(reason.upstreamNodeId) : undefined))
    .filter((upstream): upstream is WorkNode => Boolean(upstream))
    .map((upstream) => nodeLabel(upstream, runsById));
  if (blockers.length) return `Waits on ${blockers.join(', ')}`;
  return node.waitingOn[0]?.detail ?? 'Ready to start';
}

const UP_NEXT_STATUSES = new Set<WorkNode['status']>(['waiting', 'ready', 'queued']);

function addGraphRows(
  buckets: SectionBuckets,
  graph: WorkGraphProjection,
  runsById: ReadonlyMap<string, LivePlanRun>,
): void {
  const graphId = graph.graph.id;
  const policy = graph.graph.executionPolicy;
  if (policy?.state === 'draft')
    buckets.needsYourCall.push({
      key: `goal:${graphId}`,
      label: 'Approve AFK goal',
      detail: `${policy.maxConcurrentSlots} slot(s), on failure: ${policy.onFailure}`,
      badge: 'draft',
      tone: 'attention',
      target: { kind: 'graph', graphId },
    });
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const listedSessions = new Set(buckets.inFlight.map((row) => row.key));
  for (const node of graph.nodes) {
    const row = {
      key: `node:${node.id}`,
      label: nodeLabel(node, runsById),
      badge: node.status,
      target: nodeTarget(graphId, node),
    };
    const manualGate = node.waitingOn.some((reason) => reason.kind === 'manual-gate');
    if (node.status === 'needs-attention' || manualGate)
      buckets.needsYourCall.push({ ...row, detail: node.waitingOn[0]?.detail, tone: 'attention' });
    // An idle chat is not queued work; live lanes show under In Flight instead.
    else if (UP_NEXT_STATUSES.has(node.status) && node.kind !== 'session')
      buckets.upNext.push({
        ...row,
        detail: upNextDetail(node, nodesById, runsById),
        tone: 'muted',
      });
    else if (
      node.kind === 'session' &&
      node.status === 'running' &&
      !listedSessions.has(
        `session:${node.session?.executionNodeId}/${node.session?.nativeSessionId}`,
      )
    )
      buckets.inFlight.push({ ...row, tone: 'active' });
  }
}

export function buildLivePlanSections(input: LivePlanInput): LivePlanSections {
  const limit = input.limit ?? 8;
  const graph = input.graph ?? null;
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const sessionRunIds = new Set(
    input.sessions.flatMap((session) => session.workLinks?.runIds ?? []),
  );
  const buckets: SectionBuckets = { needsYourCall: [], inFlight: [], upNext: [], shipped: [] };
  addSessionRows(buckets, input.sessions, runsById);
  addRunRows(
    buckets,
    input.runs.filter(
      (run) => (graph && run.workGraphId === graph.graph.id) || sessionRunIds.has(run.id),
    ),
    input.startOfDayMs,
  );
  if (graph) addGraphRows(buckets, graph, runsById);
  const shipped = buckets.shipped.sort((a, b) => a.key.localeCompare(b.key));
  const goal = graph ? livePlanGoalSummary(graph) : undefined;
  return {
    needsYourCall: buckets.needsYourCall.slice(0, limit),
    inFlight: buckets.inFlight.slice(0, limit),
    upNext: buckets.upNext.slice(0, limit),
    shippedToday: { count: shipped.length, recent: shipped.slice(0, 5) },
    ...(goal ? { goal } : {}),
  };
}

/** First graph holding a session node for `sessionId`: the Live Plan binding for that chat. */
export function livePlanGraphForSession<T extends Pick<WorkGraphProjection, 'nodes'>>(
  graphs: readonly T[] | null | undefined,
  sessionId: string,
): T | undefined {
  if (!sessionId) return undefined;
  return graphs?.find((graph) =>
    graph.nodes.some(
      (node) => node.kind === 'session' && node.session?.nativeSessionId === sessionId,
    ),
  );
}

/**
 * The graph whose gateway AFK goal is in force: the focused graph when one is focused,
 * otherwise any non-archived graph with an active goal. Replaces the old client-only flag.
 */
export function resolveActiveAfkGoalGraph<T extends Pick<WorkGraphProjection, 'graph'>>(
  graphs: readonly T[],
  focusedGraphId: string | null | undefined,
): T | undefined {
  const isActive = (entry: T) => entry.graph.executionPolicy?.state === 'active';
  const focused = focusedGraphId
    ? graphs.find((entry) => entry.graph.id === focusedGraphId)
    : undefined;
  if (focused) return isActive(focused) ? focused : undefined;
  return graphs.find((entry) => entry.graph.status !== 'archived' && isActive(entry));
}

/** Local midnight, the "Shipped Today" boundary. */
export function livePlanStartOfDay(nowMs: number): number {
  const day = new Date(nowMs);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** Command Center hash route for a panel target. */
export function livePlanTargetRoute(target: LivePlanTarget): string {
  switch (target.kind) {
    case 'session':
      return workNodeSessionRoute({
        nativeSessionId: target.sessionId,
        executionNodeId: target.executionNodeId,
      });
    case 'run':
      return `#run/${encodeURIComponent(target.runId)}`;
    case 'slot':
      return `#slot/${encodeURIComponent(target.slotId)}`;
    case 'pr':
      return target.url;
    case 'graph':
      return `#plan?${new URLSearchParams({
        graph: target.graphId,
        ...(target.nodeId ? { node: target.nodeId } : {}),
      }).toString()}`;
  }
}
