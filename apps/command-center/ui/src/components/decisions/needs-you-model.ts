// What the Needs You channel shows and counts. Pure: the sidebar badge and the page both read it,
// so they cannot disagree about what is waiting on a person.
import {
  awaitsHumanDecision,
  type CopilotRuntimeSession,
  decisionNeedsOperator,
  formatDecisionTypeLabel,
  HUMAN_GATE_DECISION_TYPE,
  type NativeSessionInfo,
  type PendingDecision,
  runDisplayTitle,
  type RunListRow,
  selectWaitingStandaloneNativeSessions,
  type SlotStatus,
  viewChoiceField,
} from '@farmslot/protocol';
import { evidenceOnlyDecisionIds } from '@farmslot/review-dispatch';

import type { GlobalFilters } from '../../state.js';
import type { ShortcutFocus, ShortcutKeyEvent } from '../../utils/keyboard-shortcuts-model.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { activePublicationReviewLabel } from '../../utils/review-gate-labels.js';
import { isPinnedNativeSessionVisible } from '../app-shell-nav-model.js';

import { filterDecisionsForGlobalFilters } from './decision-filters.js';

export type NeedsYouUrgency = 'urgent' | 'review_learnings';
export type NeedsYouSource = 'session' | 'run_gate' | 'review_learnings';

export const NEEDS_YOU_FILTERS = [
  'all_urgent',
  'sessions',
  'run_gates',
  'review_learnings',
] as const;
export type NeedsYouFilter = (typeof NEEDS_YOU_FILTERS)[number];

/** `#decisions?view=…`; the default, everything urgent, leaves the address as `#decisions`. */
export const NEEDS_YOU_FILTER_FIELD = viewChoiceField<NeedsYouFilter>(
  'view',
  'all_urgent',
  NEEDS_YOU_FILTERS,
);

interface NeedsYouItemBase {
  /** Stable across refreshes, so the active row survives them. */
  key: string;
  source: NeedsYouSource;
  title: string;
  kindLabel: string;
  /** When it started waiting; undefined when the source does not say. */
  sinceMs?: number;
  node?: string;
  project?: string;
}

export type NeedsYouItem = NeedsYouItemBase &
  (
    | { kind: 'session'; session: NativeSessionInfo }
    | { kind: 'decision'; decision: PendingDecision }
    | { kind: 'run'; run: RunListRow }
  );

export interface NeedsYouQueue {
  /** Waits on a person now, longest wait first. */
  urgent: NeedsYouItem[];
  /** Retrospectives, learnings and the like, newest first. */
  learnings: NeedsYouItem[];
}

export interface NeedsYouInput {
  decisions: readonly PendingDecision[];
  /** Standalone chats with an open approval or question, already in the global filters. */
  waitingSessions: readonly NativeSessionInfo[];
  /** The Active tab's runs, already in the global filters. */
  activeRuns: readonly RunListRow[];
  filters: GlobalFilters;
  slots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'project'>[];
}

export interface ShellWaitingHost {
  pinnedNativeSessionsByKey: ReadonlyMap<string, NativeSessionInfo>;
  pinnedCopilotSession: Pick<CopilotRuntimeSession, 'nativeSession'> | null;
  globalFilters: GlobalFilters;
  fleetSlots: readonly Pick<SlotStatus, 'machine' | 'health'>[];
}

/** The waiting chats the shell knows of, in the global filters. Co-Pilot's own chat is not one. */
export function selectShellWaitingSessions(host: ShellWaitingHost): NativeSessionInfo[] {
  const local = resolveLocalGatewayMachine(host.fleetSlots);
  return selectWaitingStandaloneNativeSessions(
    [...host.pinnedNativeSessionsByKey.values()],
    host.pinnedCopilotSession?.nativeSession,
  ).filter((session) => isPinnedNativeSessionVisible(session, host.globalFilters, local));
}

const BACKGROUND_DECISION_TYPES: ReadonlySet<string> = new Set([
  'retrospective',
  'improvement',
  'engine_learnings_draft',
]);

/**
 * A decision is urgent unless it is known background work, so a new gate type is never hidden.
 * A run queued for a busy slot offers actions but needs none; the gateway leaves it out of the
 * inbox, and one that arrives anyway does not count as urgent.
 */
export function decisionUrgency(
  decision: Pick<PendingDecision, 'type'> & { payload?: unknown },
): NeedsYouUrgency {
  return BACKGROUND_DECISION_TYPES.has(decision.type) || !decisionNeedsOperator(decision)
    ? 'review_learnings'
    : 'urgent';
}

/**
 * Whether a run is stopped at a gate only a person can open. Not while the review a person asked
 * for at the gate still runs, nor when all it has open is background work.
 */
export function runWaitsAtHumanGate(
  run: Pick<RunListRow, 'status' | 'decisions' | 'agentContexts' | 'archivedAt'>,
): boolean {
  if (run.archivedAt) return false;
  if (run.status !== 'needs-decision' && !awaitsHumanDecision(run)) return false;
  const open = run.decisions.filter((decision) => !decision.resolvedAt);
  if (open.length > 0) return open.some((decision) => decisionUrgency(decision) === 'urgent');
  return activePublicationReviewLabel(run) === null;
}

function parseTime(iso: string | undefined): number | undefined {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(time) ? undefined : time;
}

function sessionItem(session: NativeSessionInfo): NeedsYouItem {
  return {
    kind: 'session',
    key: `session:${session.executionNodeId}:${session.id}`,
    source: 'session',
    session,
    title: session.name?.trim() || `Chat ${session.id.slice(0, 8)}`,
    kindLabel: 'Chat waiting',
    sinceMs: parseTime(session.pendingRequestSince),
    node: session.executionNodeId,
    project: session.cwd.split('/').filter(Boolean).at(-1),
  };
}

type SlotIndex = ReadonlyMap<string, Pick<SlotStatus, 'machine' | 'project'>>;

function decisionItem(
  decision: PendingDecision,
  slots: SlotIndex,
  runs: ReadonlyMap<string, RunListRow>,
): NeedsYouItem {
  const run = decision.runMeta ? runs.get(decision.runMeta.runId) : undefined;
  const slot = slots.get(decision.slotId ?? run?.slotId ?? '');
  return {
    kind: 'decision',
    key: `decision:${decision.id}`,
    source: decisionUrgency(decision) === 'urgent' ? 'run_gate' : 'review_learnings',
    decision,
    title: decision.title,
    kindLabel:
      decision.type === HUMAN_GATE_DECISION_TYPE
        ? 'Run approval'
        : formatDecisionTypeLabel(decision.type),
    sinceMs: parseTime(decision.createdAt),
    node: slot?.machine,
    project: slot?.project ?? run?.project,
  };
}

function runItem(run: RunListRow, slots: SlotIndex): NeedsYouItem {
  const slot = slots.get(run.slotId ?? '');
  return {
    kind: 'run',
    key: `run:${run.id}`,
    source: 'run_gate',
    run,
    title: runDisplayTitle(run, 120, 'summary').title,
    kindLabel: 'Run approval',
    sinceMs: parseTime(
      run.decisions.filter((decision) => !decision.resolvedAt).at(-1)?.createdAt ??
        run.steps.find((step) => step.status === 'running')?.startedAt,
    ),
    node: slot?.machine,
    project: run.project,
  };
}

/** Oldest first with unknown ages last; equal ages keep a fixed order between refreshes. */
function byAge(a: NeedsYouItem, b: NeedsYouItem): number {
  const left = a.sinceMs ?? Infinity;
  const right = b.sinceMs ?? Infinity;
  if (left !== right) return left < right ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function newestFirst(a: NeedsYouItem, b: NeedsYouItem): number {
  return (b.sinceMs ?? -Infinity) === (a.sinceMs ?? -Infinity)
    ? byAge(a, b)
    : (b.sinceMs ?? -Infinity) - (a.sinceMs ?? -Infinity);
}

/** Chats, open decisions and runs at a gate as one ranked queue, each thing to answer once. */
export function buildNeedsYouQueue(input: NeedsYouInput): NeedsYouQueue {
  const slots = new Map(input.slots.map((slot) => [slot.slot, slot]));
  const runs = new Map(input.activeRuns.map((run) => [run.id, run]));
  // A held run's output review is the evidence under its result decision, not an item.
  const evidenceOnly = evidenceOnlyDecisionIds(input.decisions);
  const decisions = filterDecisionsForGlobalFilters(
    input.decisions.filter((decision) => !evidenceOnly.has(decision.id)),
    input.filters,
    input.slots,
  ).map((decision) => decisionItem(decision, slots, runs));
  const urgentDecisions = decisions.filter((item) => item.source === 'run_gate');
  // A run at a gate normally has its decision in the inbox already; only the others add an item.
  const answered = new Set(
    urgentDecisions.flatMap((item) =>
      item.kind === 'decision' && item.decision.runMeta ? [item.decision.runMeta.runId] : [],
    ),
  );
  const gatedRuns = input.activeRuns.filter(
    (run) => !answered.has(run.id) && runWaitsAtHumanGate(run),
  );
  return {
    urgent: [
      ...input.waitingSessions.map(sessionItem),
      ...urgentDecisions,
      ...gatedRuns.map((run) => runItem(run, slots)),
    ].sort(byAge),
    learnings: decisions.filter((item) => item.source === 'review_learnings').sort(newestFirst),
  };
}

export function needsYouItems(queue: NeedsYouQueue, filter: NeedsYouFilter): NeedsYouItem[] {
  switch (filter) {
    case 'all_urgent':
      return queue.urgent;
    case 'sessions':
      return queue.urgent.filter((item) => item.source === 'session');
    case 'run_gates':
      return queue.urgent.filter((item) => item.source === 'run_gate');
    case 'review_learnings':
      return queue.learnings;
  }
}

export function needsYouFilterCounts(queue: NeedsYouQueue): Record<NeedsYouFilter, number> {
  const sessions = needsYouItems(queue, 'sessions').length;
  return {
    all_urgent: queue.urgent.length,
    sessions,
    run_gates: queue.urgent.length - sessions,
    review_learnings: queue.learnings.length,
  };
}

/** How long something has waited, such as `4m` or `2h 10m`. */
export function waitAgeLabel(sinceMs: number | undefined, nowMs: number): string {
  if (sinceMs === undefined) return '';
  const minutes = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** The row `j` or `k` moves to: the first or last when none is active, and never past an end. */
export function stepNeedsYouKey(
  keys: readonly string[],
  active: string,
  direction: -1 | 1,
): string {
  if (keys.length === 0) return '';
  const current = keys.indexOf(active);
  if (current < 0) return direction > 0 ? keys[0]! : keys.at(-1)!;
  return keys[Math.max(0, Math.min(keys.length - 1, current + direction))]!;
}

/** The active row after a refresh: once answered, whatever moved into its place. */
export function retainNeedsYouKey(
  previous: readonly string[],
  next: readonly string[],
  active: string,
): string {
  if (!active || next.includes(active)) return active;
  const index = previous.indexOf(active);
  return index < 0 ? '' : (next[Math.min(index, next.length - 1)] ?? '');
}

export type NeedsYouKeyAction = 'next' | 'previous' | 'open' | 'clear';

/** One key press on the page that no page-wide shortcut took. */
export function needsYouKeyAction(
  event: ShortcutKeyEvent,
  focus: ShortcutFocus & { control: boolean },
): NeedsYouKeyAction | null {
  if (event.defaultPrevented || event.isComposing || focus.editable || focus.terminal) return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (event.key === 'j') return 'next';
  if (event.key === 'k') return 'previous';
  if (event.repeat) return null;
  if (event.key === 'Enter') return focus.control ? null : 'open';
  return event.key === 'Escape' ? 'clear' : null;
}
