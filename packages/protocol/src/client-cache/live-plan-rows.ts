import type { RunStatus } from '../contracts/runs/status.js';
import { collectPinnedPlanCards } from '../contracts/work-graph-cards.js';
import { nativeSessionPrKey, type NativeSessionPrLink } from '../rpc/native-session-links.js';
import { nativeSessionObservableWorkView } from '../rpc/native-session-observable-work.js';
import { nativeSessionHasPendingRequest } from '../rpc/native-session-supervision.js';

import { laneIdleLabel, laneProgress, sessionLaneName } from './child-lanes.js';
import type {
  LivePlanChatCard,
  LivePlanInput,
  LivePlanRow,
  LivePlanRun,
  LivePlanSections,
  LivePlanSession,
  LivePlanTarget,
} from './live-plan-panel.js';
import {
  livePlanDistinctLinks,
  type LivePlanMonitor,
  type LivePlanPrFacts,
  livePlanPrLink,
  livePlanPrOpen,
  livePlanPrStatus,
} from './live-plan-pr-facts.js';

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

export interface LivePlanBuckets {
  needsYourCall: LivePlanRow[];
  inFlight: LivePlanRow[];
  /** Child lanes between turns; shown last under In Flight. */
  idle: LivePlanRow[];
  upNext: LivePlanRow[];
}

export interface LivePlanScope {
  facts: LivePlanPrFacts;
  runsById: ReadonlyMap<string, LivePlanRun>;
  sessionByRun: ReadonlyMap<string, LivePlanSession>;
  nowMs: number;
}

const IDLE_STATES = new Set<LivePlanSession['state']>(['idle', 'closing', 'closed']);
const PRS_PER_SESSION = 3;
const SHIPPED_LIMIT = 20;

function sessionTarget(session: LivePlanSession): LivePlanTarget {
  return {
    kind: 'session',
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
  };
}

function sessionRow(
  session: LivePlanSession,
  detail: string | undefined,
  tone: LivePlanRow['tone'],
  scope: LivePlanScope,
): LivePlanRow {
  const group =
    session.workLinks?.repo ??
    session.project?.repo ??
    scope.facts.repoForProject(session.workLinks?.project);
  const links = livePlanDistinctLinks(
    openPrs(session, scope).slice(0, PRS_PER_SESSION).map(livePlanPrLink),
  );
  return {
    key: `session:${session.executionNodeId}/${session.id}`,
    label: sessionLaneName(session),
    ...(detail ? { detail } : {}),
    badge: session.state,
    tone,
    target: sessionTarget(session),
    ...(links.length ? { links } : {}),
    ...(group ? { group } : {}),
  };
}

function runRow(run: LivePlanRun, tone: LivePlanRow['tone'], scope: LivePlanScope): LivePlanRow {
  const pr = scope.facts.prForRun(run);
  const chat = scope.sessionByRun.get(run.id);
  const links = [
    ...(pr ? [livePlanPrLink(pr)] : []),
    ...(chat ? [{ label: 'Chat', target: sessionTarget(chat) }] : []),
  ];
  const group = pr?.repo ?? scope.facts.repoForProject(run.project);
  const status = livePlanPrStatus(scope.facts.monitorForRun(run), run);
  return {
    key: `run:${run.id}`,
    // The row opens the run, so its PR stays the name of the jump beside it.
    label: run.prNumber && !pr ? `PR #${run.prNumber}` : run.ticketOrPr,
    detail: [run.project, run.slotId, status].filter(Boolean).join(' · ') || undefined,
    badge: run.status,
    tone,
    target: { kind: 'run', runId: run.id },
    ...(links.length ? { links } : {}),
    ...(group ? { group } : {}),
  };
}

/**
 * PRs the session worked on that nothing reports as finished: not its monitor, nor the merge of a
 * run linked to that same session. A PR it only reviewed belongs to another lane.
 */
function openPrs(
  session: LivePlanSession,
  { facts, runsById }: LivePlanScope,
): NativeSessionPrLink[] {
  const merged = new Set(
    (session.workLinks?.runIds ?? []).flatMap((runId) => {
      const run = runsById.get(runId);
      return run?.mergedAt && run.prNumber ? [run.prNumber] : [];
    }),
  );
  return (session.workLinks?.prs ?? []).filter(
    (pr) =>
      pr.role !== 'reviewed' &&
      !pr.finished &&
      !merged.has(pr.number) &&
      livePlanPrOpen(facts.monitorFor(pr)),
  );
}

/** Work under way, or finished work whose PR is still open. */
function runInFlight(run: LivePlanRun, facts: LivePlanPrFacts): boolean {
  if (run.status !== 'done') return ACTIVE_RUN.has(run.status);
  return Boolean(run.prNumber) && !run.mergedAt && livePlanPrOpen(facts.monitorForRun(run));
}

/** A linked run that has its own row already shows this PR, its status and the jump to this chat. */
function shownByLinkedRun(
  session: LivePlanSession,
  pr: NativeSessionPrLink,
  { facts, runsById, sessionByRun }: LivePlanScope,
): boolean {
  return (session.workLinks?.runIds ?? []).some((runId) => {
    const run = sessionByRun.get(runId) === session ? runsById.get(runId) : undefined;
    if (!run || !(CALL_RUN.has(run.status) || runInFlight(run, facts))) return false;
    const runPr = facts.prForRun(run);
    return runPr !== undefined && nativeSessionPrKey(runPr) === nativeSessionPrKey(pr);
  });
}

/**
 * Keeps an idle lane's open PRs reachable. Without a monitor the panel has no forge state for a
 * link, so the row says `linked` rather than claiming the PR is open.
 */
function idleSessionPrRows(session: LivePlanSession, scope: LivePlanScope): LivePlanRow[] {
  if (!IDLE_STATES.has(session.state)) return [];
  const progress =
    session.state === 'idle'
      ? [laneIdleLabel(session, scope.nowMs), laneProgress(session.observableWork)]
      : [session.state];
  const from = `from ${sessionLaneName(session)} (chat ${progress.filter(Boolean).join(' · ')})`;
  return openPrs(session, scope)
    .filter((pr) => !shownByLinkedRun(session, pr, scope))
    .slice(0, PRS_PER_SESSION)
    .map((pr) => {
      const monitor = scope.facts.monitorFor(pr);
      return {
        key: `pr:${pr.repo}#${pr.number}`,
        label: `PR #${pr.number}`,
        detail: [livePlanPrStatus(monitor), from].filter(Boolean).join(' · '),
        badge: monitor?.observation ? (monitor.observation.draft ? 'draft' : 'open') : 'linked',
        tone: 'active' as const,
        target: livePlanPrLink(pr).target,
        links: [{ label: 'Chat', target: sessionTarget(session) }],
        group: pr.repo,
      };
    });
}

/** A child lane between turns whose parent may not have been told: what it is at, and how long. */
function idleLaneRow(session: LivePlanSession, scope: LivePlanScope): LivePlanRow {
  const progress = laneProgress(session.observableWork) || undefined;
  return {
    ...sessionRow(session, progress, 'muted', scope),
    badge: laneIdleLabel(session, scope.nowMs),
  };
}

/** A lane that waits for an answer, with what it is at. */
function waitingLaneRow(
  session: LivePlanSession,
  ask: string | undefined,
  scope: LivePlanScope,
): LivePlanRow {
  const { observableWork: work } = session;
  const view = work && nativeSessionObservableWorkView(work);
  const progress = view?.counts && `${view.counts} ${view.label}`;
  const detail = [ask ?? 'Waiting on your answer', progress];
  return {
    ...sessionRow(session, detail.filter(Boolean).join(' · '), 'attention', scope),
    ...(session.state === 'idle' ? { badge: laneIdleLabel(session, scope.nowMs) } : {}),
  };
}

const workGoesOn = ({ observableWork: work }: LivePlanSession): boolean =>
  work !== undefined && ['queued', 'running', 'blocked'].includes(work.state);

export function addSessionRows(
  buckets: LivePlanBuckets,
  sessions: readonly LivePlanSession[],
  scope: LivePlanScope,
): void {
  const listedPrs = new Set<string>();
  const ids = new Set(sessions.map(({ id }) => id));
  /** Idle lanes with nothing open come last. */
  const resting: LivePlanRow[] = [];
  for (const session of sessions) {
    let listed = false;
    for (const row of idleSessionPrRows(session, scope)) {
      if (listedPrs.has(row.key)) continue;
      listedPrs.add(row.key);
      listed = true;
      buckets.inFlight.push(row);
    }
    const ask = session.state === 'closed' ? undefined : session.observableWork?.ask?.text;
    const hasPendingRequest = nativeSessionHasPendingRequest(session);
    const hasQueuedInput = session.state === 'idle' && (session.queuedCount ?? 0) > 0;
    if (session.state === 'failed')
      buckets.needsYourCall.push(sessionRow(session, 'Session failed', 'attention', scope));
    else if (hasPendingRequest || ask)
      buckets.needsYourCall.push(waitingLaneRow(session, ask, scope));
    else if (
      session.state === 'running' ||
      session.state === 'starting' ||
      session.state === 'waiting' ||
      hasQueuedInput
    ) {
      const prs = openPrs(session, scope).map((pr) =>
        [`#${pr.number}`, livePlanPrStatus(scope.facts.monitorFor(pr))].filter(Boolean).join(' '),
      );
      const step = session.observableWork?.currentStep ?? (hasQueuedInput ? 'Queued' : 'Working');
      const row = sessionRow(session, [step, ...prs].join(' · '), 'active', scope);
      buckets.inFlight.push(
        session.state === 'waiting'
          ? { ...row, badge: 'running' }
          : hasQueuedInput
            ? { ...row, badge: 'queued' }
            : row,
      );
    } else if (
      session.state === 'idle' &&
      !listed &&
      // The Lead's own chat is where this panel is open.
      ids.has(session.hierarchy?.parentSessionId ?? '')
    )
      (workGoesOn(session) ? buckets.idle : resting).push(idleLaneRow(session, scope));
  }
  buckets.idle.push(...resting);
}

export function addRunRows(
  buckets: LivePlanBuckets,
  runs: readonly LivePlanRun[],
  scope: LivePlanScope,
) {
  for (const run of runs) {
    if (CALL_RUN.has(run.status)) {
      const row = runRow(run, 'attention', scope);
      const gate = run.decisions?.filter(({ resolvedAt }) => !resolvedAt).at(-1)?.title;
      const detail = [gate, row.detail].filter(Boolean).join(' · ');
      buckets.needsYourCall.push(detail ? { ...row, detail } : row);
    } else if (runInFlight(run, scope.facts)) {
      const row = runRow(run, 'active', scope);
      buckets.inFlight.push(run.status === 'done' ? { ...row, badge: 'awaiting merge' } : row);
    }
  }
}

/** Only `open` decisions wait on the operator. */
export function chatCardRows(chatCards: readonly LivePlanChatCard[]): LivePlanRow[] {
  return chatCards
    .filter(({ decisionState }) => decisionState === 'open')
    .map((card) => ({
      key: `card:${card.cardKey}`,
      label: card.title || card.kindLabel,
      ...(card.summary ? { detail: card.summary } : {}),
      badge: card.kindLabel,
      tone: 'attention',
      cardKey: card.cardKey,
    }));
}

/** Open cards pinned to Plan; a queued reply (`pendingCommand`) already has an answer. */
export function addGraphCardRows(
  buckets: LivePlanBuckets,
  { graphCards, graph }: LivePlanInput,
): void {
  // Plan shows only pinned cards of a live graph, so only those can be answered there.
  const pinned = graph ? collectPinnedPlanCards([{ graph: graph.graph, cards: graphCards }]) : [];
  for (const { graphId, card: pin } of pinned) {
    const { id, card, receiptStatus, pendingCommand } = pin;
    const kind = CARD_KIND_LABELS.get(card.kind);
    if (!kind || receiptStatus !== 'open' || pendingCommand) continue;
    buckets.needsYourCall.push({
      key: `plan-card:${graphId}/${id}`,
      label: card.title || kind,
      detail: 'Pinned to Plan',
      badge: kind,
      tone: 'attention',
      target: { kind: 'graph', graphId },
    });
  }
}

const CARD_KIND_LABELS: ReadonlyMap<string, string> = new Map([
  ['choice', 'Choice'],
  ['confirm', 'Confirm'],
  ['review-gate', 'Review gate'],
]);

/** A PR repair the monitor stopped needs a person; the monitor says why. */
export function addBlockedRepairRows(
  buckets: LivePlanBuckets,
  monitors: readonly LivePlanMonitor[],
): void {
  for (const { config, repairs, lifecycle } of monitors) {
    const latest = lifecycle === 'finished' ? undefined : repairs?.at(-1);
    if (latest?.state !== 'blocked') continue;
    buckets.needsYourCall.push({
      key: `repair:${nativeSessionPrKey(config.pr)}`,
      label: `PR #${config.pr.number} repair blocked`,
      ...(latest.waitingReason ? { detail: latest.waitingReason } : {}),
      badge: 'blocked',
      tone: 'attention',
      target: livePlanPrLink(config.pr).target,
    });
  }
}

const inWindow = (at: string | null | undefined, startMs: number) =>
  Boolean(at) && Date.parse(at!) >= startMs;

/** Recorded merges, merges a monitor saw today, and lanes closed today. A PR counts once. */
export function shippedRows(
  input: LivePlanInput,
  runs: readonly LivePlanRun[],
  monitors: readonly LivePlanMonitor[],
  scope: LivePlanScope,
): LivePlanSections['shippedToday'] {
  const prs = new Map<string, LivePlanRow>();
  const recorded = new Set<string>();
  for (const run of runs) {
    if (!run.mergedAt) continue;
    const pr = scope.facts.prForRun(run);
    const key = pr ? nativeSessionPrKey(pr) : `run:${run.id}`;
    recorded.add(key);
    if (inWindow(run.mergedAt, input.startOfDayMs))
      prs.set(key, { ...runRow(run, 'success', scope), badge: 'merged' });
  }
  for (const { config, observation } of monitors) {
    const key = nativeSessionPrKey(config.pr);
    // The monitor stops at the read that saw the merge, so its last check dates it.
    if (recorded.has(key) || observation?.state !== 'merged') continue;
    if (!inWindow(observation.checkedAt, input.startOfDayMs)) continue;
    prs.set(key, {
      key: `pr:${config.pr.repo}#${config.pr.number}`,
      label: `PR #${config.pr.number}`,
      detail: [observation.title, config.pr.repo].filter(Boolean).join(' · '),
      badge: 'merged',
      tone: 'success',
      target: livePlanPrLink(config.pr).target,
    });
  }
  const closed = input.sessions
    .filter(
      (session) => session.state === 'closed' && inWindow(session.closedAt, input.startOfDayMs),
    )
    .map((session) => sessionRow(session, 'Session closed', 'success', scope));
  const rows = [...prs.values(), ...closed];
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  return {
    count: rows.length,
    recent: rows.slice(0, SHIPPED_LIMIT),
    summary: `${plural(prs.size, 'PR')} merged · ${plural(closed.length, 'session')} closed`,
  };
}
