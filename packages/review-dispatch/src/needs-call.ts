// What waits on a person now, longest wait first, and the screen that answers it. Pure.
import {
  awaitsHumanDecision,
  decisionBlocksRun,
  formatDecisionTypeLabel,
  HUMAN_GATE_DECISION_TYPE,
  type NativeSessionInfo,
  type PendingDecision,
  runDisplayTitle,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import { evidenceOnlyDecisionIds } from './result-decision.js';

interface NeedsCallBase {
  /** Stable across refreshes. */
  key: string;
  title: string;
  kindLabel: string;
  /** When it started waiting; undefined when the source does not say. */
  sinceMs?: number;
  /** Project and node. */
  place: string;
}

export type NeedsCallItem = NeedsCallBase &
  (
    | { kind: 'session'; session: NativeSessionInfo }
    | { kind: 'decision'; decision: PendingDecision }
    | { kind: 'run'; run: RunListRow }
  );

export interface NeedsCallInput {
  /** The inbox, already in the caller's filters. */
  decisions: readonly PendingDecision[];
  /** Standalone chats with an open approval or question. */
  waitingSessions: readonly NativeSessionInfo[];
  activeRuns: readonly RunListRow[];
  slots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'project'>[];
}

const REVIEW_RUNNING: ReadonlySet<string> = new Set(['launching', 'working', 'waiting']);

/**
 * Whether a run is stopped at a gate only a person can open. Not while a review asked for at the
 * gate still runs, nor when all it has open is background work.
 */
function runWaitsAtHumanGate(run: RunListRow): boolean {
  if (run.archivedAt) return false;
  if (run.status !== 'needs-decision' && !awaitsHumanDecision(run)) return false;
  const open = run.decisions.filter((decision) => !decision.resolvedAt);
  if (open.length) return open.some((decision) => decisionBlocksRun(decision));
  return !run.agentContexts?.some(
    ({ role, status }) =>
      (role === 'review' || role === 'review-fix') && REVIEW_RUNNING.has(status),
  );
}

function parseTime(iso: string | undefined): number | undefined {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(time) ? undefined : time;
}

const place = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');

/** Chats, blocking decisions and runs at a gate as one queue, each thing to answer once. */
export function needsCallItems(input: NeedsCallInput): NeedsCallItem[] {
  const slots = new Map(input.slots.map((slot) => [slot.slot, slot]));
  const runs = new Map(input.activeRuns.map((run) => [run.id, run]));
  // A held run's output review is the evidence under its result decision, not an item.
  const evidenceOnly = evidenceOnlyDecisionIds(input.decisions);
  const blocking = input.decisions.filter(
    (decision) => !evidenceOnly.has(decision.id) && decisionBlocksRun(decision),
  );
  // A run at a gate normally has its decision in the inbox already; only the others add an item.
  const answered = new Set(blocking.map((decision) => decision.runMeta?.runId));
  const items: NeedsCallItem[] = [
    ...input.waitingSessions.map(
      (session): NeedsCallItem => ({
        kind: 'session',
        key: `session:${session.executionNodeId}:${session.id}`,
        session,
        title: session.name?.trim() || `Chat ${session.id.slice(0, 8)}`,
        kindLabel: 'Chat waiting',
        sinceMs: parseTime(session.pendingRequestSince),
        place: place(session.cwd.split('/').filter(Boolean).at(-1), session.executionNodeId),
      }),
    ),
    ...blocking.map((decision): NeedsCallItem => {
      const run = runs.get(decision.runMeta?.runId ?? '');
      const slot = slots.get(decision.slotId ?? run?.slotId ?? '');
      return {
        kind: 'decision',
        key: `decision:${decision.id}`,
        decision,
        title: decision.title,
        kindLabel:
          decision.type === HUMAN_GATE_DECISION_TYPE
            ? 'Run approval'
            : formatDecisionTypeLabel(decision.type),
        sinceMs: parseTime(decision.createdAt),
        place: place(slot?.project ?? run?.project, slot?.machine),
      };
    }),
    ...input.activeRuns
      .filter((run) => !answered.has(run.id) && runWaitsAtHumanGate(run))
      .map(
        (run): NeedsCallItem => ({
          kind: 'run',
          key: `run:${run.id}`,
          run,
          title: runDisplayTitle(run, 120, 'summary').title,
          kindLabel: 'Run approval',
          sinceMs: parseTime(
            run.decisions.filter((decision) => !decision.resolvedAt).at(-1)?.createdAt ??
              run.steps.find((step) => step.status === 'running')?.startedAt,
          ),
          place: place(run.project, slots.get(run.slotId ?? '')?.machine),
        }),
      ),
  ];
  // Unknown ages go last; equal ages keep a fixed order between refreshes.
  return items.sort((a, b) => {
    const left = a.sinceMs ?? Infinity;
    const right = b.sinceMs ?? Infinity;
    return left === right ? a.key.localeCompare(b.key) : left < right ? -1 : 1;
  });
}

/** The screen that shows a decision in full and answers it. */
export type DecisionScreen =
  | { screen: 'run'; runId: string; label: string }
  | { screen: 'family'; familyId: string; runId: string; label: string }
  | { screen: 'roadmap'; route: string; label: string }
  /** The decision alone, for one that no other screen shows in full. */
  | { screen: 'decision'; label: string };

/** A run's delivered work or review, judged on the run's own screen. */
const RUN_REVIEW_KINDS: ReadonlySet<string> = new Set([
  'review',
  'ready',
  'output-review',
  'result-decision',
]);

/** Their proposal is on the decision itself; the run's screen does not show it. */
const DECISION_ONLY_TYPES: ReadonlySet<string> = new Set(['improvement', 'engine_learnings_draft']);

/** What each action of a roadmap request opens there, as a query parameter. Others answer it. */
const ROADMAP_REQUEST_VIEWS: ReadonlyMap<string, string> = new Map([
  ['review-promotion', 'promote'],
  ['open-roadmap', ''],
  ['revise-runner', 'runnerPicker'],
]);

/** The routes of a roadmap request, which names itself in its payload, its context or both. */
function roadmapRequest(
  decision: Pick<PendingDecision, 'context' | 'payload'>,
): { route?: string; promotionRoute?: string } | undefined {
  type Fields = { kind?: unknown; route?: unknown; promotionRoute?: unknown } | undefined;
  const context: Fields = decision.context;
  const payload: Fields = decision.payload;
  if (context?.kind !== 'roadmap-promotion' && payload?.kind !== 'roadmap-promotion')
    return undefined;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  return {
    route: text(payload?.route) ?? text(context?.route),
    promotionRoute: text(payload?.promotionRoute),
  };
}

/**
 * The Command Center route an action of a roadmap request opens. Undefined for an action that
 * answers the decision: opening the roadmap must leave the request pending.
 */
export function roadmapRequestRoute(
  decision: Pick<PendingDecision, 'context' | 'payload'>,
  actionId: string,
): string | undefined {
  const request = roadmapRequest(decision);
  const view = ROADMAP_REQUEST_VIEWS.get(actionId);
  if (!request || view === undefined) return undefined;
  if (view === 'promote' && request.promotionRoute) return request.promotionRoute;
  const route = request.route ?? '#roadmap';
  if (!view) return route;
  const [path, query = ''] = route.split('?');
  const params = new URLSearchParams(query);
  params.set(view, '1');
  return `${path}?${params.toString()}`;
}

/**
 * Where a decision is answered. Lists of what waits only link there: none of them shows enough to
 * answer from, so there is no decision they may resolve in place.
 */
export function decisionScreen(decision: PendingDecision): DecisionScreen {
  const route = roadmapRequest(decision)?.route;
  if (route) return { screen: 'roadmap', route, label: 'Open roadmap item' };
  const kind = decision.payload?.kind ?? '';
  const { runId, familyId } = decision.runMeta ?? {};
  if (!runId || DECISION_ONLY_TYPES.has(decision.type))
    return { screen: 'decision', label: 'Open decision' };
  if ((decision.type === 'retrospective' || kind === 'retrospective') && familyId)
    return { screen: 'family', familyId, runId, label: 'Open review' };
  return {
    screen: 'run',
    runId,
    label: RUN_REVIEW_KINDS.has(kind) ? 'Open run to review' : 'Open run',
  };
}

/** How long something has waited, such as `4m` or `2h 10m`. */
export function waitAgeLabel(sinceMs: number | undefined, nowMs: number): string {
  if (sinceMs === undefined) return '';
  const minutes = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const [whole, rest, units] =
    hours < 24 ? [hours, minutes % 60, 'hm'] : [Math.floor(hours / 24), hours % 24, 'dh'];
  return `${whole}${units[0]}${rest ? ` ${rest}${units[1]}` : ''}`;
}
