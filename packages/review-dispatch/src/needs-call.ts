// What waits on a person now, longest wait first, and which of it is answered in place. Pure.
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

import { evidenceOnlyDecisionIds, isResultDecision } from './result-decision.js';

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

const OWN_SCREEN_KINDS: ReadonlySet<string> = new Set([
  'review',
  'ready',
  'retrospective',
  // Its answer needs a chosen slot.
  'slot_picker',
]);

/** Whether the decision's buttons are all it needs. Others are answered on their own screen. */
export function decisionAnswersInPlace(decision: PendingDecision): boolean {
  const context: { kind?: unknown } | undefined = decision.context;
  return (
    !isResultDecision(decision) &&
    decision.type !== 'improvement' &&
    !OWN_SCREEN_KINDS.has(decision.payload?.kind ?? '') &&
    context?.kind !== 'roadmap-promotion' &&
    decision.actions.length > 0
  );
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
