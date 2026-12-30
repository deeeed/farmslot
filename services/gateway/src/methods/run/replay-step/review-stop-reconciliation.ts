import { PipelineSteps as PS, type Run } from '@farmslot/protocol';

import { uncertainReviewerToAdopt } from '../../../review/uncertain-reviewer.js';
import { getRun } from '../../../runs/store.js';

import type { ReplayPlan } from './types.js';

export interface ReconcileReviewStopsInput {
  runId: string;
  existing: Run;
  plan: Pick<
    ReplayPlan,
    'targetIdx' | 'reselectsSlot' | 'nativeFreshRestart' | 'triggeredBy' | 'adoptedReviewer'
  >;
  machineTransitionHeld: boolean;
  assertNativeReplayCurrent: () => void;
}

const LIVE_REVIEWER_STATUSES: ReadonlySet<string> = new Set(['launching', 'working', 'waiting']);

/**
 * An operator replay of a `reviewing` run, or of one whose reviewer start stayed unconfirmed,
 * replaces its reviewer unless it adopts that one. Each live unclosed reviewer gets a
 * durable stop intent first, so the stop below either confirms and retires it, or fails closed with
 * the marker kept and the lease protected until reconciled. Otherwise the replay's new generation
 * would launch a second reviewer beside the old, possibly hung, one.
 */
async function markLiveReviewersForStop(
  { runId, existing, plan, assertNativeReplayCurrent }: ReconcileReviewStopsInput,
  reviewStepIdx: number,
): Promise<void> {
  const unconfirmedId = uncertainReviewerToAdopt(existing)?.id;
  if (
    plan.triggeredBy !== 'operator' ||
    plan.adoptedReviewer ||
    (existing.status !== 'reviewing' && !unconfirmedId) ||
    reviewStepIdx < 0 ||
    plan.targetIdx < 0 ||
    plan.targetIdx > reviewStepIdx
  )
    return;
  const { markNativeWorkerStopUnconfirmed } =
    await import('../../../runners/native/stop-unconfirmed.js');
  const live = (getRun(runId)?.agentContexts ?? []).filter(
    (ctx) =>
      ctx.role === 'review' &&
      (LIVE_REVIEWER_STATUSES.has(ctx.status) || ctx.id === unconfirmedId) &&
      ctx.nativeSession &&
      !ctx.nativeSession.closedAt &&
      !ctx.nativeSession.releasedAt &&
      !ctx.nativeSession.stopUnconfirmedAt,
  );
  for (const ctx of live) {
    await markNativeWorkerStopUnconfirmed(runId, ctx);
    assertNativeReplayCurrent();
  }
}

/**
 * Reconcile any unconfirmed reviewer stop BEFORE slot release or fresh-dispatch worker
 * restart so a warm handoff destination lease is cancelled before stored-order cleanup
 * can touch an older source lease. Consults BOTH the review step output and the durable
 * `nativeSession.stopUnconfirmedAt` marker so a crash before step output write still
 * requires stop confirmation before replay proceeds.
 */
export async function reconcileReviewStopsBeforeReplay(
  input: ReconcileReviewStopsInput,
): Promise<void> {
  const { runId, existing, plan, machineTransitionHeld, assertNativeReplayCurrent } = input;
  const { targetIdx, reselectsSlot, nativeFreshRestart } = plan;

  const reviewStepIdx = existing.steps.findIndex((candidate) => candidate.name === PS.REVIEW);
  const reviewStepHasUncertainStop =
    reviewStepIdx >= 0 &&
    targetIdx >= 0 &&
    targetIdx <= reviewStepIdx &&
    existing.steps[reviewStepIdx]?.outputs?.nativeWorkerOperationUncertain === 'stop';
  await markLiveReviewersForStop(input, reviewStepIdx);
  const currentRunForReviewStop = getRun(runId) ?? existing;
  const durableUnconfirmedReviewContexts = [
    ...(currentRunForReviewStop.agentContexts ?? []).filter(
      (ctx) =>
        ctx.role === 'review' &&
        Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
        !ctx.nativeSession?.releasedAt,
    ),
  ].reverse();
  // Require any unresolved review snapshot write fence on this slot to settle before
  // replaying into the same artifact directory or releasing the slot.
  if (
    existing.slotId &&
    (reselectsSlot || (reviewStepIdx >= 0 && targetIdx >= 0 && targetIdx <= reviewStepIdx))
  ) {
    const { reconcileSlotSnapshotWriteFences } =
      await import('../../../review/snapshot-write-fence.js');
    await reconcileSlotSnapshotWriteFences(existing.slotId);
  }
  if (reviewStepHasUncertainStop || durableUnconfirmedReviewContexts.length > 0) {
    const { cancelNativeWorkerContext } = await import('../../../runners/native/worker.js');
    const { clearNativeWorkerStopUnconfirmed } =
      await import('../../../runners/native/stop-unconfirmed.js');
    const { reviewContextRoundId, settleReviewRoundNoVerdict } =
      await import('../../../review/review-round-budget.js');
    const reviewStepOutputs = reviewStepHasUncertainStop
      ? existing.steps[reviewStepIdx]?.outputs
      : undefined;
    const targetContextId =
      typeof reviewStepOutputs?.nativeWorkerOperationUncertainContextId === 'string'
        ? reviewStepOutputs.nativeWorkerOperationUncertainContextId
        : undefined;
    const targetLeaseId =
      typeof reviewStepOutputs?.nativeWorkerOperationUncertainLeaseId === 'string'
        ? reviewStepOutputs.nativeWorkerOperationUncertainLeaseId
        : undefined;
    const allReviewContexts = (getRun(runId)?.agentContexts ?? []).filter(
      (ctx) => ctx.role === 'review',
    );
    const stepMatchedContexts = reviewStepHasUncertainStop
      ? targetContextId
        ? allReviewContexts.filter(
            (ctx) =>
              ctx.id === targetContextId &&
              (!targetLeaseId || ctx.nativeSession?.leaseId === targetLeaseId),
          )
        : // Pre-upgrade holds without a persisted target context: reconcile newest binding first
          // so a warm handoff destination is cancelled before any older source lease.
          [...allReviewContexts].reverse()
      : [];
    const seenContextIds = new Set<string>();
    const reviewContexts = [...durableUnconfirmedReviewContexts, ...stepMatchedContexts].filter(
      (ctx) => {
        if (seenContextIds.has(ctx.id)) return false;
        seenContextIds.add(ctx.id);
        return true;
      },
    );
    for (const reviewCtx of reviewContexts) {
      const expectedStopIntent = reviewCtx.nativeSession?.stopUnconfirmedAt
        ? {
            sessionId: reviewCtx.nativeSession.sessionId,
            leaseId: reviewCtx.nativeSession.leaseId,
            generation: reviewCtx.nativeSession.generation,
            stopUnconfirmedAt: reviewCtx.nativeSession.stopUnconfirmedAt,
          }
        : undefined;
      let cancelResult: { confirmed: boolean; generation?: string } | undefined;
      if (
        reviewCtx.nativeSession &&
        !reviewCtx.nativeSession.releasedAt &&
        (reviewCtx.nativeSession.stopUnconfirmedAt ||
          !reviewCtx.nativeSession.closedAt ||
          reviewCtx.nativeSession.recovery ||
          (reviewCtx.nativeSession.handoffFrom &&
            !reviewCtx.nativeSession.handoffCompletedAt &&
            !reviewCtx.nativeSession.handoffSourceReleasedAt))
      ) {
        cancelResult = await cancelNativeWorkerContext(runId, reviewCtx, {
          machineTransitionHeld,
          keepStopUnconfirmedMarker: true,
          ...(expectedStopIntent ? { expectedStopIntent } : {}),
        });
        assertNativeReplayCurrent();
      }
      const postCancelSession = getRun(runId)?.agentContexts?.find(
        (entry) => entry.id === reviewCtx.id,
      )?.nativeSession;
      const stopWasConfirmed = cancelResult === undefined ? true : cancelResult.confirmed;
      const confirmedGeneration =
        cancelResult === undefined ? postCancelSession?.generation : cancelResult.generation;
      if (expectedStopIntent) {
        if (!stopWasConfirmed) {
          if (
            postCancelSession &&
            postCancelSession.sessionId === expectedStopIntent.sessionId &&
            postCancelSession.leaseId === expectedStopIntent.leaseId &&
            postCancelSession.stopUnconfirmedAt === expectedStopIntent.stopUnconfirmedAt
          ) {
            throw new Error(
              `Cannot replay while prior reviewer ${reviewCtx.id} stop is still unconfirmed after generation transition`,
            );
          }
          continue;
        }
        if (
          !postCancelSession ||
          postCancelSession.sessionId !== expectedStopIntent.sessionId ||
          postCancelSession.leaseId !== expectedStopIntent.leaseId ||
          postCancelSession.generation !== confirmedGeneration ||
          postCancelSession.stopUnconfirmedAt !== expectedStopIntent.stopUnconfirmedAt
        ) {
          continue;
        }
      }
      // Settle any still-pending round receipt even if closedAt was already persisted
      // before a crash between cancelNativeWorkerContext and settleReviewRoundNoVerdict.
      const roundId = reviewContextRoundId(reviewCtx);
      if (roundId && getRun(runId)?.reviewRoundSettlements?.[roundId]?.kind === 'pending') {
        await settleReviewRoundNoVerdict(
          runId,
          roundId,
          'reviewer process stop confirmed on replay',
        );
      }
      if (expectedStopIntent && stopWasConfirmed) {
        await clearNativeWorkerStopUnconfirmed(runId, reviewCtx, {
          expectedIntent: {
            sessionId: expectedStopIntent.sessionId,
            leaseId: expectedStopIntent.leaseId,
            generation: confirmedGeneration,
            stopUnconfirmedAt: expectedStopIntent.stopUnconfirmedAt,
          },
          markFailedIfNonTerminal: true,
        });
      }
    }
  }
  if (
    nativeFreshRestart &&
    getRun(runId)?.agentContexts?.some((context) => context.nativeSession?.recovery)
  ) {
    throw new Error('Reconcile the pending native recovery before restarting its task');
  }
}
