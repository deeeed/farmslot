import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  TmuxWorkerRef,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import { hasUnsettledRunExecution } from '@farmslot/protocol';

import {
  type NativeSessionPaneRef,
  nativeSessionTitle,
  sameNativeSessionPane,
  workerTitle,
} from '../split-view-model.js';

import {
  type AttentionLookupContext,
  classifyCopilotAttention,
  classifyNativeSessionAttention,
  classifyRunAttention,
  classifyTmuxWorkerAttention,
  type SessionAlertItem,
  type SessionAttentionKind,
  type SessionsAttentionSummary,
} from './attention-model.js';

export interface SummarizeSessionsAttentionInput {
  standaloneNative: readonly NativeSessionInfo[];
  copilotSession: CopilotRuntimeSession | null;
  copilotActive: boolean;
  allNativeSessions: readonly NativeSessionInfo[];
  tmuxWorkers: readonly TmuxWorkerSummary[];
  activeRuns: readonly RunListRow[];
  selectedNativeSessions: readonly NativeSessionPaneRef[];
  selectedRuns: readonly string[];
  selectedWorkers: readonly TmuxWorkerRef[];
  selectedSlots: readonly string[];
  nativeActivity?: AttentionLookupContext['nativeActivity'];
  nowMs?: number;
}

interface AttentionAccumulator {
  needsInputCount: number;
  stalledCount: number;
  runningCount: number;
  idleCount: number;
  untiledAlerts: SessionAlertItem[];
}

function recordAttentionCount(counts: AttentionAccumulator, kind: SessionAttentionKind): void {
  if (kind === 'needs-input') counts.needsInputCount += 1;
  else if (kind === 'stalled') counts.stalledCount += 1;
  else if (kind === 'working') counts.runningCount += 1;
  else counts.idleCount += 1;
}

function collectCopilotAttention(
  input: SummarizeSessionsAttentionInput,
  acc: AttentionAccumulator,
): void {
  if (!input.copilotActive || !input.copilotSession) return;
  const ref = input.copilotSession.nativeSession?.sessionId
    ? {
        sessionId: input.copilotSession.nativeSession.sessionId,
        executionNodeId: input.copilotSession.nativeSession.executionNodeId ?? 'local',
        label: 'Co-Pilot',
        copilot: true,
      }
    : null;
  const linked = ref
    ? input.allNativeSessions.find(
        (item) => item.id === ref.sessionId && item.executionNodeId === ref.executionNodeId,
      )
    : undefined;
  const hint = ref ? input.nativeActivity?.(ref) : undefined;
  const status = classifyCopilotAttention(input.copilotSession, linked, {
    ...hint,
    nowMs: input.nowMs,
  });
  recordAttentionCount(acc, status.kind);
  const tiled = Boolean(
    ref && input.selectedNativeSessions.some((item) => sameNativeSessionPane(item, ref)),
  );
  if (ref && !tiled && (status.kind === 'needs-input' || status.kind === 'stalled')) {
    acc.untiledAlerts.push({
      id: `copilot:${ref.executionNodeId}:${ref.sessionId}`,
      title: 'Co-Pilot',
      status,
      target: { kind: 'native', ref },
    });
  }
}

function collectNativeAttention(
  input: SummarizeSessionsAttentionInput,
  acc: AttentionAccumulator,
): void {
  for (const session of input.standaloneNative) {
    const ref: NativeSessionPaneRef = {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      label: nativeSessionTitle(session),
    };
    const hint = input.nativeActivity?.(ref);
    const status = classifyNativeSessionAttention(session, { ...hint, nowMs: input.nowMs });
    recordAttentionCount(acc, status.kind);
    const tiled = input.selectedNativeSessions.some((item) => sameNativeSessionPane(item, ref));
    if (!tiled && (status.kind === 'needs-input' || status.kind === 'stalled')) {
      acc.untiledAlerts.push({
        id: `native:${session.executionNodeId}:${session.id}`,
        title: nativeSessionTitle(session),
        status,
        target: { kind: 'native', ref },
      });
    }
  }
}

function collectRunAttention(
  input: SummarizeSessionsAttentionInput,
  acc: AttentionAccumulator,
): { countedRunIds: Set<string>; countedSlotIds: Set<string> } {
  const countedRunIds = new Set<string>();
  const countedSlotIds = new Set<string>();
  for (const run of input.activeRuns) {
    if (!hasUnsettledRunExecution(run)) continue;
    countedRunIds.add(run.id);
    if (run.slotId) countedSlotIds.add(run.slotId);
    const status = classifyRunAttention(run, {
      nativeSessions: input.allNativeSessions,
      nativeActivity: input.nativeActivity,
      nowMs: input.nowMs,
    });
    recordAttentionCount(acc, status.kind);
    const hasReviewWorkspace = Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt);
    const tiled =
      input.selectedRuns.includes(run.id) ||
      Boolean(run.slotId && input.selectedSlots.includes(run.slotId));
    if (
      !tiled &&
      (run.slotId || hasReviewWorkspace) &&
      (status.kind === 'needs-input' || status.kind === 'stalled')
    ) {
      acc.untiledAlerts.push({
        id: `run:${run.id}`,
        title: run.slotId ? `${run.slotId} (${run.ticketOrPr})` : run.ticketOrPr,
        status,
        target: { kind: 'run', runId: run.id, slotId: run.slotId, hasReviewWorkspace },
      });
    }
  }
  return { countedRunIds, countedSlotIds };
}

function collectWorkerAttention(
  input: SummarizeSessionsAttentionInput,
  acc: AttentionAccumulator,
  countedRunIds: Set<string>,
  countedSlotIds: Set<string>,
): void {
  for (const worker of input.tmuxWorkers) {
    if (worker.linkedRunId && countedRunIds.has(worker.linkedRunId)) continue;
    if (worker.linkedSlotId && countedSlotIds.has(worker.linkedSlotId)) continue;
    const status = classifyTmuxWorkerAttention(worker);
    recordAttentionCount(acc, status.kind);
    const tiled =
      input.selectedWorkers.some(
        (selected) =>
          selected.nodeId === worker.ref.nodeId && selected.session === worker.ref.session,
      ) || Boolean(worker.linkedSlotId && input.selectedSlots.includes(worker.linkedSlotId));
    if (!tiled && (status.kind === 'needs-input' || status.kind === 'stalled')) {
      acc.untiledAlerts.push({
        id: `worker:${worker.ref.nodeId}:${worker.ref.session}:${worker.ref.target}`,
        title: workerTitle(worker),
        status,
        target: { kind: 'worker', ref: worker.ref },
      });
    }
  }
}

export function summarizeSessionsAttention(
  input: SummarizeSessionsAttentionInput,
): SessionsAttentionSummary {
  const acc: AttentionAccumulator = {
    needsInputCount: 0,
    stalledCount: 0,
    runningCount: 0,
    idleCount: 0,
    untiledAlerts: [],
  };
  collectCopilotAttention(input, acc);
  collectNativeAttention(input, acc);
  const { countedRunIds, countedSlotIds } = collectRunAttention(input, acc);
  collectWorkerAttention(input, acc, countedRunIds, countedSlotIds);

  acc.untiledAlerts.sort((a, b) => {
    if (a.status.kind === b.status.kind) return a.title.localeCompare(b.title);
    return a.status.kind === 'needs-input' ? -1 : 1;
  });

  return {
    needsInputCount: acc.needsInputCount,
    stalledCount: acc.stalledCount,
    runningCount: acc.runningCount,
    idleCount: acc.idleCount,
    activeCount: acc.needsInputCount + acc.stalledCount + acc.runningCount,
    attentionCount: acc.needsInputCount + acc.stalledCount,
    untiledAlerts: acc.untiledAlerts,
  };
}
