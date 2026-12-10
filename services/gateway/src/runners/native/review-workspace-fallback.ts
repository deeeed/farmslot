import { randomUUID } from 'node:crypto';

import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_READ,
  type NativeWorkerCancelResult,
} from '@farmslot/agent-runtime/native';
import { isNativeHostReplyUnknownError } from '@farmslot/agent-runtime/native/host-unavailable';
import type {
  AgentContext,
  NativeSessionReadResult,
  NativeWorkerSessionBinding,
  ReviewInterdiffReceipt,
  ReviewWorkspaceBinding,
  Run,
} from '@farmslot/protocol';

import { upsertAgentContext } from '../../agents/contexts.js';
import { isNodeTransportUnavailableError } from '../../fleet/node-rpc.js';
import { getRun, getRunWithArchived, persistRunNow, updateRun } from '../../runs/store.js';

import { routeNativeExecution } from './node.js';
import { releaseWorkspaceHandoffSource } from './review-workspace-handoff.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';

const CONTEXT_ID = 'review';

function bindingTarget(binding: NativeWorkerSessionBinding) {
  return {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    leaseId: binding.leaseId,
  };
}

function isConfirmedStoppedCancellation(
  cancelled: NativeWorkerCancelResult,
  binding: NativeWorkerSessionBinding,
): boolean {
  return (
    cancelled.cancelled === true &&
    cancelled.sessionId === binding.sessionId &&
    cancelled.leaseId === binding.leaseId &&
    (!cancelled.session ||
      (['closed', 'failed'].includes(cancelled.session.state) &&
        (!cancelled.session.processPid || Boolean(cancelled.session.processStopped))))
  );
}

function fallbackComparedRanges(latest: Run, interdiff?: ReviewInterdiffReceipt): string[] {
  if (interdiff) {
    return [
      ...(interdiff.oldBaseSha ? [`${interdiff.oldBaseSha}..${interdiff.oldHeadSha}`] : []),
      `${interdiff.newBaseSha}..${interdiff.newHeadSha}`,
    ];
  }
  const existing = latest.repeatReviewContext?.session?.fallback?.comparedRanges;
  if (existing?.length) return existing;
  const priorHead = latest.repeatReviewContext?.priorReviewedHeadSha;
  const currentHead =
    latest.repeatReviewContext?.currentHeadSha ?? latest.reviewWorkspaceSubject?.headSha;
  return priorHead && currentHead ? [`${priorHead}..${currentHead}`] : [];
}

function isMissingSessionCancelError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  return (
    code === 'NOT_FOUND' ||
    error.message.includes('Known native worker session is unavailable; stop cannot be confirmed')
  );
}

/**
 * When the host lost a stopped predecessor's journal before transfer landed, confirm the
 * predecessor's durable stop receipt and fence the unused successor reservation on the host.
 */
async function fenceUnusedReservationForStoppedMissingJournal(
  binding: NativeWorkerSessionBinding,
): Promise<boolean> {
  if (binding.handoffCompletedAt || !binding.handoffFrom) return false;
  const source = await getRunWithArchived(binding.handoffFrom.runId);
  const sourceNative = source?.agentContexts?.find(
    (entry) => entry.id === binding.handoffFrom!.contextId,
  )?.nativeSession;
  if (
    !source?.reviewWorkspace?.executionStoppedAt ||
    !sourceNative?.closedAt ||
    sourceNative.sessionId !== binding.sessionId ||
    sourceNative.leaseId !== binding.handoffFrom.leaseId ||
    sourceNative.ownerPrincipalId !== binding.ownerPrincipalId
  )
    return false;
  try {
    const fenced = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_CANCEL, {
      ...bindingTarget(binding),
    })) as NativeWorkerCancelResult;
    return isConfirmedStoppedCancellation(fenced, binding);
  } catch (error) {
    if (isNodeTransportUnavailableError(error) || isNativeHostReplyUnknownError(error))
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Retained native reviewer stop could not be confirmed before fallback; reservation is retained for reconciliation.',
        error,
      );
    throw error;
  }
}

async function cancelOnce(
  binding: NativeWorkerSessionBinding,
  generation: string | undefined,
): Promise<NativeWorkerCancelResult> {
  try {
    return (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_CANCEL, {
      ...bindingTarget(binding),
      generation,
      ...(binding.recovery ? { resumeCommandId: binding.recovery.commandId } : {}),
      ...(!binding.handoffCompletedAt && binding.handoffFrom
        ? { sourceLeaseId: binding.handoffFrom.leaseId }
        : {}),
    })) as NativeWorkerCancelResult;
  } catch (error) {
    if (isNodeTransportUnavailableError(error) || isNativeHostReplyUnknownError(error))
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Retained native reviewer stop could not be confirmed before fallback; reservation is retained for reconciliation.',
        error,
      );
    throw error;
  }
}

async function confirmReservedLeaseStopped(
  binding: NativeWorkerSessionBinding,
  createdGeneration?: string,
): Promise<void> {
  let cancelGeneration = createdGeneration ?? binding.generation;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let cancelled: NativeWorkerCancelResult;
    try {
      cancelled = await cancelOnce(binding, cancelGeneration);
    } catch (error) {
      if (isMissingSessionCancelError(error)) {
        if (await fenceUnusedReservationForStoppedMissingJournal(binding)) return;
      }
      throw error;
    }
    if (isConfirmedStoppedCancellation(cancelled, binding)) return;
    if (
      binding.recovery &&
      cancelled.cancelled === false &&
      cancelled.reason === 'generation-changed'
    ) {
      let observed: NativeSessionReadResult;
      try {
        observed = (await routeNativeExecution(
          binding.ownerPrincipalId,
          NATIVE_WORKER_READ,
          bindingTarget(binding),
        )) as NativeSessionReadResult;
      } catch (error) {
        if (isNodeTransportUnavailableError(error))
          throw new NativeWorkerOperationUncertainError(
            'launch',
            'Retained native reviewer stop could not be confirmed before fallback; reservation is retained for reconciliation.',
            error,
          );
        throw error;
      }
      if (observed.session.generation && observed.session.generation !== cancelGeneration) {
        cancelGeneration = observed.session.generation;
        continue;
      }
    }
    const cancelReason =
      'reason' in cancelled && typeof cancelled.reason === 'string'
        ? cancelled.reason
        : 'Retained native reviewer stop is unconfirmed';
    throw new NativeWorkerOperationUncertainError(
      'launch',
      'Retained native reviewer could not be confirmed stopped before fallback; reservation is retained for reconciliation.',
      new Error(cancelReason),
    );
  }
  throw new NativeWorkerOperationUncertainError(
    'launch',
    'Retained native reviewer generation did not settle during stop before fallback; reservation is retained for reconciliation.',
    new Error('Retained native reviewer stop did not settle'),
  );
}

function appendAbandonedNativeState(
  workspace: ReviewWorkspaceBinding,
  binding: NativeWorkerSessionBinding,
  runner: string | null | undefined,
  runnerSessionId: string | null | undefined,
  runnerSessionPath: string | null | undefined,
): ReviewWorkspaceBinding {
  if (!binding.stateDirectory) return workspace;
  const existing = workspace.abandonedNativeStates ?? [];
  if (existing.some((entry) => entry.nativeSessionId === binding.sessionId)) return workspace;
  return {
    ...workspace,
    abandonedNativeStates: [
      ...existing,
      {
        stateDirectory: binding.stateDirectory,
        nativeSessionId: binding.sessionId,
        ownerPrincipalId: binding.ownerPrincipalId,
        ...(runner ? { runner } : {}),
        ...(runnerSessionId ? { runnerSessionId } : {}),
        ...(runnerSessionPath ? { runnerSessionPath } : {}),
      },
    ],
  };
}

/**
 * Reconcile a missing `infrastructure-fallback` round settlement if the gateway exited
 * after persisting the COLD replacement reservation and before settling the admitted round.
 */
export async function reconcileWorkspaceFallbackSettlement(
  runId: string,
  context: AgentContext,
  binding: NativeWorkerSessionBinding,
): Promise<void> {
  if (context.reviewFallback?.reason !== 'session-unavailable' || binding.acceptedAt) return;
  const run = getRun(runId);
  const roundId = run?.reviewRoundAdmissions?.at(-1);
  const settlement = roundId ? run?.reviewRoundSettlements?.[roundId] : undefined;
  if (!roundId || (settlement && settlement.kind !== 'pending')) return;
  const { settleReviewRoundNoVerdict } = await import('../../review/review-round-budget.js');
  await settleReviewRoundNoVerdict(
    runId,
    roundId,
    context.reviewFallback.detail,
    'infrastructure-fallback',
  );
}

/**
 * After a confirmed WARM resume refusal, confirm the reserved lease is stopped/fenced,
 * settle the admitted round as `infrastructure-fallback`, and atomically transition the
 * same attempt to a fresh COLD-delta native session reservation.
 */
export async function fallbackWarmReviewWorkspaceToFreshSession(input: {
  runId: string;
  workspace: ReviewWorkspaceBinding;
  binding: NativeWorkerSessionBinding;
  createdGeneration?: string;
  interdiff?: ReviewInterdiffReceipt;
  detail: string;
  check: () => Promise<Run>;
}): Promise<void> {
  const { runId, workspace, binding, createdGeneration, interdiff, detail, check } = input;
  await check();
  await confirmReservedLeaseStopped(binding, createdGeneration);
  if (binding.handoffFrom) await releaseWorkspaceHandoffSource(binding.handoffFrom.runId, binding);
  const beforeReplace = await check();
  const admittedRoundId = beforeReplace.reviewRoundAdmissions?.at(-1);
  if (admittedRoundId) {
    const { settleReviewRoundNoVerdict } = await import('../../review/review-round-budget.js');
    await settleReviewRoundNoVerdict(runId, admittedRoundId, detail, 'infrastructure-fallback');
  }
  await check();
  // Persist the confirmed stop on the retiring reservation before replacing its sessionId/leaseId
  // so the store ownership guard sees the binding closed rather than discarded while held.
  const closedAt = new Date().toISOString();
  await upsertAgentContext(
    runId,
    'review',
    { id: CONTEXT_ID },
    {
      resolvePatch: (existing) => {
        if (
          !existing?.nativeSession ||
          existing.nativeSession.sessionId !== binding.sessionId ||
          existing.nativeSession.leaseId !== binding.leaseId ||
          existing.nativeSession.acceptedAt
        )
          throw new Error('Static review reservation changed before fresh delta fallback');
        return {
          nativeSession: {
            ...existing.nativeSession,
            closedAt: existing.nativeSession.closedAt ?? closedAt,
            recovery: undefined,
          },
        };
      },
    },
  );
  await upsertAgentContext(
    runId,
    'review',
    { id: CONTEXT_ID },
    {
      resolvePatch: (existing) => {
        if (
          !existing?.nativeSession ||
          existing.nativeSession.sessionId !== binding.sessionId ||
          existing.nativeSession.leaseId !== binding.leaseId ||
          existing.nativeSession.acceptedAt
        )
          throw new Error('Static review reservation changed before fresh delta fallback');
        const latest = getRun(runId);
        if (!latest) throw new Error('Static review run disappeared before fresh delta fallback');
        const priorTrace = latest.repeatReviewContext?.session;
        const comparedRanges = fallbackComparedRanges(latest, interdiff);
        const fallback = { reason: 'session-unavailable' as const, detail, comparedRanges };
        const nextRepeatContext = latest.repeatReviewContext
          ? {
              ...latest.repeatReviewContext,
              mode: 'cold' as const,
              ...(priorTrace
                ? {
                    session: {
                      ...priorTrace,
                      mode: 'cold' as const,
                      continuity: 'fresh' as const,
                      sessionId: undefined,
                      fallback,
                    },
                  }
                : {}),
            }
          : undefined;
        const nextWorkspace = latest.reviewWorkspace
          ? appendAbandonedNativeState(
              latest.reviewWorkspace,
              binding,
              existing.runner,
              existing.runnerSessionId,
              existing.runnerSessionPath,
            )
          : undefined;
        updateRun(runId, {
          reviewMode: 'cold',
          ...(nextRepeatContext ? { repeatReviewContext: nextRepeatContext } : {}),
          ...(nextWorkspace ? { reviewWorkspace: nextWorkspace } : {}),
        });
        return {
          status: 'launching',
          runnerSessionId: undefined,
          reviewFallback: fallback,
          nativeSession: {
            sessionId: randomUUID(),
            leaseId: randomUUID(),
            commandId: randomUUID(),
            executionNodeId: workspace.executionNodeId,
            ownerPrincipalId: binding.ownerPrincipalId,
            profile: binding.profile,
            safetyTier: 'sandboxed',
            effort: binding.effort,
          },
        };
      },
    },
  );
  await persistRunNow(await check(), 'warm review confirmed resume refusal cold delta fallback');
}
