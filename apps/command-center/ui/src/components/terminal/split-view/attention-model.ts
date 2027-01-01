import type {
  CopilotRuntimeSession,
  NativeSessionEvent,
  NativeSessionInfo,
  RunListRow,
  RunStatus,
  SlotStatus,
  TmuxWorkerRef,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import {
  ACTIVE_RUN_STATUSES,
  decisionNeedsOperator,
  deriveNativeSessionLiveness,
  hasUnsettledRunExecution,
  nativeSessionHasPendingRequest,
  QUEUED_FOR_SLOT_LABEL,
  runSlotQueueWait,
  tmuxWorkerRefsMatch,
} from '@farmslot/protocol';

import { runProgressSummary } from '../../runs/run-list-model.js';
import type { NativeSessionPaneRef, TerminalPane } from '../split-view-model.js';

export type SessionAttentionKind = 'needs-input' | 'stalled' | 'working' | 'idle';

/** `active` is everything doing or needing something; `attention` is the part that needs a person. */
export type SessionAttentionFilter = 'all' | 'attention' | 'active' | SessionAttentionKind;

export interface SessionAttentionStatus {
  kind: SessionAttentionKind;
  label: string;
  detail?: string;
}

export interface NativeSessionActivityHint {
  pendingRequestsCount?: number;
  events?: readonly NativeSessionEvent[];
  lastEventAt?: string;
}

export type SessionAlertTarget =
  | { kind: 'native'; ref: NativeSessionPaneRef }
  | { kind: 'run'; runId: string; slotId?: string | null; hasReviewWorkspace: boolean }
  | { kind: 'worker'; ref: TmuxWorkerRef };

export interface SessionAlertItem {
  id: string;
  title: string;
  status: SessionAttentionStatus;
  target: SessionAlertTarget;
}

export interface SessionsAttentionSummary {
  needsInputCount: number;
  stalledCount: number;
  runningCount: number;
  idleCount: number;
  /** Needs input, stalled and running together. */
  activeCount: number;
  attentionCount: number;
  untiledAlerts: SessionAlertItem[];
}

export interface AttentionLookupContext {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  nativeSessions: readonly NativeSessionInfo[];
  copilotSession: CopilotRuntimeSession | null;
  tmuxWorkers: readonly TmuxWorkerSummary[];
  nativeActivity?: (
    ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
  ) => NativeSessionActivityHint | undefined;
  nowMs?: number;
}

const RUN_NEEDS_INPUT_STATUSES: ReadonlySet<RunStatus> = new Set([
  'blocked',
  'human-gating',
  'needs-decision',
  'review-failed',
]);

const RUN_STATUS_LABELS: Partial<Record<RunStatus, string>> = {
  blocked: 'Blocked',
  'human-gating': 'Needs approval',
  'needs-decision': 'Needs decision',
  'review-failed': 'Review failed',
};

const ACTIVE_RUN_STATUS_SET: ReadonlySet<RunStatus> = new Set(ACTIVE_RUN_STATUSES);

function formatPendingRequestsDetail(count: number): string {
  return `${count} pending ${count === 1 ? 'request' : 'requests'}`;
}

export function matchesAttentionFilter(
  kind: SessionAttentionKind,
  filter: SessionAttentionFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'attention') return kind === 'needs-input' || kind === 'stalled';
  if (filter === 'active') return kind !== 'idle';
  return kind === filter;
}

export function classifyNativeSessionAttention(
  session:
    | Pick<
        NativeSessionInfo,
        | 'id'
        | 'executionNodeId'
        | 'state'
        | 'error'
        | 'approvalModePending'
        | 'pendingRequestSince'
        | 'queuedCount'
      >
    | undefined,
  options?: NativeSessionActivityHint & { nowMs?: number },
): SessionAttentionStatus {
  const pendingCount = options?.pendingRequestsCount ?? 0;
  if (pendingCount > 0) {
    return {
      kind: 'needs-input',
      label: 'Needs approval',
      detail: formatPendingRequestsDetail(pendingCount),
    };
  }
  if (!session) {
    return { kind: 'idle', label: 'Offline' };
  }
  if (session.state === 'closed' || session.state === 'closing') {
    return { kind: 'idle', label: session.state };
  }
  if (nativeSessionHasPendingRequest(session)) {
    return {
      kind: 'needs-input',
      label: 'Needs input',
      detail: 'Waiting for operator response',
    };
  }
  if (session.approvalModePending) {
    return {
      kind: 'needs-input',
      label: 'Approval pending',
      detail: `Confirming ${session.approvalModePending} mode`,
    };
  }
  if (session.state === 'failed' || session.error) {
    return {
      kind: 'needs-input',
      label: 'Failed',
      detail: session.error || 'Chat session failed',
    };
  }
  if (session.state === 'running' || session.state === 'starting' || session.state === 'waiting') {
    const liveness = deriveNativeSessionLiveness({
      state: session.state === 'waiting' ? 'running' : session.state,
      events: options?.events,
      lastEventAt: options?.lastEventAt,
      nowMs: options?.nowMs,
    });
    if (liveness?.tone === 'stale') {
      return {
        kind: 'stalled',
        label: 'Stalled',
        detail: liveness.detail,
      };
    }
    return {
      kind: 'working',
      label: liveness?.label ?? 'Running',
      detail:
        liveness?.detail ??
        (session.state === 'waiting' ? 'Submitting message' : `Chat session ${session.state}`),
    };
  }
  if (session.state === 'idle' && (session.queuedCount ?? 0) > 0) {
    return {
      kind: 'working',
      label: 'Queued',
      detail:
        session.queuedCount === 1 ? '1 queued message' : `${session.queuedCount} queued messages`,
    };
  }
  return { kind: 'idle', label: session.state };
}

export function classifyCopilotAttention(
  copilot: CopilotRuntimeSession | null | undefined,
  linkedSession?: NativeSessionInfo,
  options?: NativeSessionActivityHint & { nowMs?: number },
): SessionAttentionStatus {
  if (!copilot) return { kind: 'idle', label: 'Offline' };
  if (linkedSession) {
    return classifyNativeSessionAttention(linkedSession, options);
  }
  const pendingCount = options?.pendingRequestsCount ?? 0;
  if (pendingCount > 0) {
    return {
      kind: 'needs-input',
      label: 'Needs approval',
      detail: formatPendingRequestsDetail(pendingCount),
    };
  }
  if (copilot.status === 'failed') {
    return { kind: 'needs-input', label: 'Failed', detail: 'Co-Pilot failed' };
  }
  if (
    copilot.status === 'running' ||
    copilot.status === 'starting' ||
    copilot.status === 'reconnecting'
  ) {
    return { kind: 'working', label: copilot.status };
  }
  return { kind: 'idle', label: copilot.status };
}

function runLinkedNativeActivity(
  run: RunListRow,
  context?: Pick<AttentionLookupContext, 'nativeSessions' | 'nativeActivity'>,
): { session?: NativeSessionInfo; hint?: NativeSessionActivityHint } {
  const activeContexts = run.agentContexts ?? [];
  const binding =
    activeContexts.find((ctx) => ctx.status === 'working' && ctx.nativeSession)?.nativeSession ??
    activeContexts.find((ctx) => ctx.nativeSession && !ctx.nativeSession.closedAt)?.nativeSession;
  if (!binding) return {};
  const session = context?.nativeSessions.find(
    (item) => item.id === binding.sessionId && item.executionNodeId === binding.executionNodeId,
  );
  const hint = context?.nativeActivity?.({
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
  });
  return { session, hint };
}

export function classifyRunAttention(
  run: RunListRow | undefined,
  options?: {
    nativeSessions?: readonly NativeSessionInfo[];
    nativeActivity?: AttentionLookupContext['nativeActivity'];
    nowMs?: number;
  },
): SessionAttentionStatus {
  if (!run) return { kind: 'idle', label: 'Idle' };

  const pendingDecision = (run.decisions ?? []).find(decisionNeedsOperator);
  if (pendingDecision) {
    return {
      kind: 'needs-input',
      label: 'Needs decision',
      detail: pendingDecision.title || 'Pending operator decision',
    };
  }
  if (run.waitingForOperator) {
    return {
      kind: 'needs-input',
      label: 'Needs input',
      detail: run.waitingForOperator.reason || 'Worker waiting for operator',
    };
  }
  if (RUN_NEEDS_INPUT_STATUSES.has(run.status)) {
    return {
      kind: 'needs-input',
      label: RUN_STATUS_LABELS[run.status] ?? 'Needs input',
      detail: run.error || `Run is ${run.status}`,
    };
  }
  if ((run.agentContexts ?? []).some((ctx) => ctx.status === 'blocked')) {
    return {
      kind: 'needs-input',
      label: 'Blocked',
      detail: 'Worker context is blocked',
    };
  }

  const linked = runLinkedNativeActivity(run, {
    nativeSessions: options?.nativeSessions ?? [],
    nativeActivity: options?.nativeActivity,
  });
  if (linked.session || linked.hint) {
    const nativeStatus = classifyNativeSessionAttention(linked.session, {
      ...linked.hint,
      nowMs: options?.nowMs,
    });
    if (nativeStatus.kind === 'needs-input' || nativeStatus.kind === 'stalled') {
      return nativeStatus;
    }
  }

  // Reuse the Runs page's shared progress/staleness model so both views agree on gate and stale states.
  const progress = runProgressSummary(run, options?.nowMs);
  if (progress?.kind === 'gate' && run.status !== 'paused') {
    return {
      kind: 'needs-input',
      label: 'Needs input',
      detail: progress.text,
    };
  }
  if (progress?.kind === 'stale' && ACTIVE_RUN_STATUS_SET.has(run.status)) {
    return {
      kind: 'stalled',
      label: 'Stalled',
      detail: progress.text,
    };
  }

  if (ACTIVE_RUN_STATUS_SET.has(run.status)) {
    return {
      kind: 'working',
      label: runSlotQueueWait(run) ? QUEUED_FOR_SLOT_LABEL : run.status,
      detail: progress?.text || `${run.ticketOrPr} · ${run.status}`,
    };
  }

  return { kind: 'idle', label: run.status };
}

const BARE_TMUX_SHELL_LABEL_RE = /^(?:zsh|bash|sh|fish) in tmux$/i;

function isBareTmuxShellStatus(status: TmuxWorkerSummary['status']): boolean {
  return (
    status.source === 'tmux' &&
    !status.requiresAttention &&
    BARE_TMUX_SHELL_LABEL_RE.test(status.label.trim())
  );
}

export function classifyTmuxWorkerAttention(
  worker: TmuxWorkerSummary | undefined,
): SessionAttentionStatus {
  if (!worker) return { kind: 'idle', label: 'Unavailable' };
  const { status } = worker;
  if (status.attentionReason === 'observability-degraded') {
    return { kind: 'stalled', label: 'Observability degraded', detail: status.label };
  }
  if (status.state === 'stale' || status.stale || status.attentionReason === 'stale-signal') {
    return { kind: 'stalled', label: 'Stalled', detail: status.label };
  }
  if (status.attentionReason === 'idle') {
    return { kind: 'idle', label: status.label };
  }
  if (status.requiresAttention) {
    return {
      kind: 'needs-input',
      label: status.attentionReason === 'waiting' ? 'Needs input' : 'Needs attention',
      detail: status.label,
    };
  }
  if (status.state === 'waiting') {
    if (isBareTmuxShellStatus(status)) {
      return { kind: 'idle', label: status.label };
    }
    return { kind: 'needs-input', label: 'Needs input', detail: status.label };
  }
  if (status.state === 'active') {
    return { kind: 'working', label: status.label };
  }
  return { kind: 'idle', label: status.label };
}

function findRunForSlot(
  slot: SlotStatus | undefined,
  runs: readonly RunListRow[],
): RunListRow | undefined {
  if (!slot) return undefined;
  if (slot.currentRunId) {
    const direct = runs.find((run) => run.id === slot.currentRunId);
    if (direct) return direct;
  }
  const bySlot = runs.find((run) => run.slotId === slot.slot && hasUnsettledRunExecution(run));
  if (bySlot) return bySlot;
  for (const ctx of slot.agentContexts ?? []) {
    if (!ctx.runId) continue;
    const match = runs.find((run) => run.id === ctx.runId && hasUnsettledRunExecution(run));
    if (match) return match;
  }
  return undefined;
}

export function classifySlotAttention(
  slot: SlotStatus | undefined,
  runs: readonly RunListRow[],
  options?: {
    nativeSessions?: readonly NativeSessionInfo[];
    nativeActivity?: AttentionLookupContext['nativeActivity'];
    nowMs?: number;
  },
): SessionAttentionStatus {
  if (!slot) return { kind: 'idle', label: 'Idle' };
  const activeRun = findRunForSlot(slot, runs);
  if (activeRun) {
    return classifyRunAttention(activeRun, options);
  }
  if (
    slot.phase === 'review-gate' ||
    (slot.agentContexts ?? []).some((ctx) => ctx.status === 'blocked')
  ) {
    return {
      kind: 'needs-input',
      label: 'Needs input',
      detail: `${slot.slot} waiting at review gate`,
    };
  }
  if (slot.lifecycle === 'busy' || slot.agent === 'working') {
    return { kind: 'working', label: slot.phase ?? 'working', detail: `${slot.slot} active` };
  }
  return { kind: 'idle', label: slot.lifecycle };
}

export function classifyPaneAttention(
  pane: TerminalPane,
  context: AttentionLookupContext,
): SessionAttentionStatus {
  const options = {
    nativeSessions: context.nativeSessions,
    nativeActivity: context.nativeActivity,
    nowMs: context.nowMs,
  };
  if (pane.type === 'native') {
    const session = context.nativeSessions.find(
      (candidate) =>
        candidate.id === pane.ref.sessionId &&
        candidate.executionNodeId === pane.ref.executionNodeId,
    );
    const hint = context.nativeActivity?.(pane.ref);
    if (pane.ref.copilot) {
      return classifyCopilotAttention(context.copilotSession, session, {
        ...hint,
        nowMs: context.nowMs,
      });
    }
    return classifyNativeSessionAttention(session, { ...hint, nowMs: context.nowMs });
  }
  if (pane.type === 'run') {
    const run = context.runs.find((candidate) => candidate.id === pane.runId);
    return classifyRunAttention(run, options);
  }
  if (pane.type === 'worker') {
    const worker = context.tmuxWorkers.find((candidate) =>
      tmuxWorkerRefsMatch(candidate.ref, pane.ref),
    );
    return classifyTmuxWorkerAttention(worker);
  }
  if (!pane.slotId) return { kind: 'idle', label: 'Empty' };
  const slot = context.slots.find((candidate) => candidate.slot === pane.slotId);
  return classifySlotAttention(slot, context.runs, options);
}
