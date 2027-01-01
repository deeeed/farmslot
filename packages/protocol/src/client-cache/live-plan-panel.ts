import type { BacklogItem } from '../contracts/backlog.js';
import type { RunStatus } from '../contracts/runs/status.js';
import type { WorkGraphCard, WorkGraphProjection } from '../contracts/work-graph.js';
import { workGraphGoalDispatchHold } from '../contracts/work-graph-goal.js';
import { workNodeSessionRoute } from '../contracts/work-graph-session.js';
import type { ConversationArtifactItem } from '../native-session-models/artifacts.js';
import type { NativeSessionSummary } from '../rpc/native-session.js';
import type { RunListRow } from '../runs/list-row.js';

import { addGraphRows } from './live-plan-graph-rows.js';
import {
  type LivePlanMonitor,
  type LivePlanPrFacts,
  livePlanPrFacts,
} from './live-plan-pr-facts.js';
import {
  addBlockedRepairRows,
  addGraphCardRows,
  addRunRows,
  addSessionRows,
  chatCardRows,
  type LivePlanBuckets,
  type LivePlanScope,
  shippedRows,
} from './live-plan-rows.js';

export type { LivePlanMonitor };

/**
 * Shared Live Plan panel model (MANUAL-000245): one deterministic projection of the active Lead
 * WorkGraph, its ADR-079 child sessions and their runs into four sections. Command Center and
 * Companion render the same rows so the cockpit cannot drift between apps.
 */
export type LivePlanSession = Pick<NativeSessionSummary, 'id' | 'executionNodeId' | 'state'> &
  Partial<
    Pick<
      NativeSessionSummary,
      | 'name'
      | 'hierarchy'
      | 'workLinks'
      | 'pendingRequestSince'
      | 'queuedCount'
      | 'project'
      | 'observableWork'
      | 'closedAt'
    >
  >;

export interface LivePlanRun extends Partial<
  Pick<
    RunListRow,
    | 'flowType'
    | 'prPublications'
    | 'reviewRoundAdmissions'
    | 'reviewRoundOwners'
    | 'reviewRoundSettlements'
    | 'reviewBudgetExtensions'
  >
> {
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
  decisions?: readonly Pick<RunListRow['decisions'][number], 'title' | 'resolvedAt'>[];
}

/** An open decision card of the chat the panel is attached to. */
export type LivePlanChatCard = Pick<
  ConversationArtifactItem,
  'cardKey' | 'kindLabel' | 'title' | 'summary' | 'decisionState'
>;

export type LivePlanTarget =
  | { kind: 'session'; sessionId: string; executionNodeId: string }
  | { kind: 'run'; runId: string }
  | { kind: 'slot'; slotId: string }
  /** An open pull request linked to a session (ADR-079 work links); opens on the forge. */
  | { kind: 'pr'; url: string; number: number }
  | { kind: 'graph'; graphId: string; nodeId?: string };

export interface LivePlanLink {
  label: string;
  target: LivePlanTarget;
}

export interface LivePlanRow {
  key: string;
  label: string;
  detail?: string;
  badge?: string;
  tone: 'attention' | 'active' | 'muted' | 'success';
  target?: LivePlanTarget;
  /** Further one-tap jumps: the row's PR, run or chat besides `target`. */
  links?: LivePlanLink[];
  /** Repo the row belongs to; In Flight rows of one group are adjacent. */
  group?: string;
  /** Set on a decision card of this chat, which opens in place rather than at a route. */
  cardKey?: string;
}

export interface LivePlanSections {
  needsYourCall: LivePlanRow[];
  inFlight: LivePlanRow[];
  upNext: LivePlanRow[];
  shippedToday: { count: number; recent: LivePlanRow[]; summary: string };
  /** Rows past the section limit, so a full section never looks complete. */
  hidden: { needsYourCall: number; inFlight: number; upNext: number };
  goal?: { label: string; detail: string; tone: LivePlanRow['tone'] };
}

export interface LivePlanInput {
  graph?: WorkGraphProjection | null;
  /** Lead session plus its descendants (ADR-079 `hierarchy`). */
  sessions: readonly LivePlanSession[];
  runs: readonly LivePlanRun[];
  /** The farm's PR monitors (`prWatch.list`), the source of CI and review state. */
  monitors?: readonly LivePlanMonitor[];
  /** Titles for queued backlog nodes. */
  backlog?: readonly Pick<BacklogItem, 'id' | 'title'>[];
  /** Lead cards pinned to the graph (`workGraph.card.list`). */
  graphCards?: readonly WorkGraphCard[];
  /** Local day boundary used for "Shipped Today" (ms since epoch). */
  startOfDayMs: number;
  /** Max rows per section; extra rows stay reachable through `#plan`. */
  limit?: number;
}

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

/** Rows of one repo stay together, in the order each repo first appears. */
function groupedByRepo(rows: readonly LivePlanRow[]): LivePlanRow[] {
  const groups = new Map<string, LivePlanRow[]>();
  for (const row of rows) {
    const group = groups.get(row.group ?? '');
    if (group) group.push(row);
    else groups.set(row.group ?? '', [row]);
  }
  return [...groups.values()].flat();
}

/** Monitors of the PRs this Lead's sessions, runs or graph work on. */
function scopedMonitors(
  sessions: readonly LivePlanSession[],
  runs: readonly LivePlanRun[],
  facts: LivePlanPrFacts,
): LivePlanMonitor[] {
  return [
    ...new Set(
      [
        ...sessions.flatMap((session) =>
          (session.workLinks?.prs ?? [])
            .filter((pr) => pr.role !== 'reviewed')
            .map((pr) => facts.monitorFor(pr)),
        ),
        ...runs.map((run) => facts.monitorForRun(run)),
      ].filter((monitor) => monitor !== undefined),
    ),
  ];
}

const SECTION_LIMIT = 8;

/**
 * Puts the open decision cards of the chat first under Needs Your Call. Separate from the farm
 * projection because a chat hands over new cards on every streamed delta.
 */
export function withLivePlanChatCards(
  sections: LivePlanSections,
  chatCards: readonly LivePlanChatCard[],
  limit = SECTION_LIMIT,
): LivePlanSections {
  const cards = chatCardRows(chatCards);
  if (!cards.length) return sections;
  const rows = [...cards, ...sections.needsYourCall];
  const needsYourCall = sections.hidden.needsYourCall + Math.max(0, rows.length - limit);
  return {
    ...sections,
    needsYourCall: rows.slice(0, limit),
    hidden: { ...sections.hidden, needsYourCall },
  };
}

export function buildLivePlanSections(input: LivePlanInput): LivePlanSections {
  const limit = input.limit ?? SECTION_LIMIT;
  const graph = input.graph ?? null;
  const sessionByRun = new Map(
    input.sessions.flatMap((session) =>
      (session.workLinks?.runIds ?? []).map((runId) => [runId, session] as const),
    ),
  );
  const scope: LivePlanScope = {
    facts: livePlanPrFacts(input.monitors ?? [], input.sessions),
    runsById: new Map(input.runs.map((run) => [run.id, run])),
    sessionByRun,
  };
  const runs = input.runs.filter(
    (run) => (graph && run.workGraphId === graph.graph.id) || sessionByRun.has(run.id),
  );
  const monitors = scopedMonitors(input.sessions, runs, scope.facts);
  const buckets: LivePlanBuckets = { needsYourCall: [], inFlight: [], upNext: [] };
  addGraphCardRows(buckets, input);
  addSessionRows(buckets, input.sessions, scope);
  addRunRows(buckets, runs, scope);
  addBlockedRepairRows(buckets, monitors);
  if (graph) addGraphRows(buckets, graph, { ...scope, backlog: input.backlog ?? [] });
  const goal = graph ? livePlanGoalSummary(graph) : undefined;
  const over = (rows: readonly LivePlanRow[]) => Math.max(0, rows.length - limit);
  return {
    needsYourCall: buckets.needsYourCall.slice(0, limit).map(({ group: _group, ...row }) => row),
    inFlight: groupedByRepo(buckets.inFlight).slice(0, limit),
    upNext: buckets.upNext.slice(0, limit),
    hidden: {
      needsYourCall: over(buckets.needsYourCall),
      inFlight: over(buckets.inFlight),
      upNext: over(buckets.upNext),
    },
    shippedToday: shippedRows(input, runs, monitors, scope),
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
