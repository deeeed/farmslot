import { PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import {
  clearNativeWorkerStopUnconfirmed,
  type ExpectedNativeStopIntent,
} from '../runners/native/stop-unconfirmed.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';
import { getRun } from '../runs/store.js';

import { reviewContextRoundId, settleReviewRoundNoVerdict } from './review-round-budget.js';

/**
 * Reconcile any prior reviewer whose stop was unconfirmed before allowing budget checks,
 * gate continuations, or launching a new review. Keeps `stopUnconfirmedAt` durably persisted
 * until BOTH host cancellation and review-round settlement are recorded so a crash between
 * them converges on the next attempt.
 *
 * Propagates a typed `NativeWorkerOperationUncertainError('stop', ...)` with the exact
 * context and lease so run-engine recovery holds the run in `review-failed` instead of
 * running generic step failure cleanup. Publication-gate entry points translate this via
 * `reconcileUnconfirmedReviewStopsForPublicationGate`.
 */
export async function reconcileUnconfirmedReviewStops(
  runId: string,
  options: { machineTransitionHeld?: boolean } = {},
): Promise<string[]> {
  const snapshot = getRun(runId);
  if (!snapshot) return [];
  const unconfirmedStops = [
    ...(snapshot.agentContexts ?? []).filter(
      (ctx) =>
        ctx.role === 'review' &&
        Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
        !ctx.nativeSession?.releasedAt,
    ),
  ].reverse();
  if (unconfirmedStops.length === 0) return [];
  const { cancelNativeWorkerContext } = await import('../runners/native/worker.js');
  const reconciledIds: string[] = [];
  for (const ctx of unconfirmedStops) {
    const originalSession = ctx.nativeSession;
    if (!originalSession?.stopUnconfirmedAt) continue;
    const expectedStopIntent: ExpectedNativeStopIntent = {
      sessionId: originalSession.sessionId,
      leaseId: originalSession.leaseId,
      generation: originalSession.generation,
      stopUnconfirmedAt: originalSession.stopUnconfirmedAt,
    };
    let cancelResult: { confirmed: boolean; generation?: string };
    try {
      cancelResult = await cancelNativeWorkerContext(runId, ctx, {
        machineTransitionHeld: options.machineTransitionHeld,
        keepStopUnconfirmedMarker: true,
        expectedStopIntent,
      });
    } catch (stopError) {
      const detail = stopError instanceof Error ? stopError.message : String(stopError);
      throw new NativeWorkerOperationUncertainError(
        'stop',
        `Cannot start another review while prior reviewer ${ctx.id} stop is unconfirmed: ${detail}`,
        stopError,
        { contextId: ctx.id, leaseId: originalSession.leaseId },
      );
    }
    const postCancelSession = getRun(runId)?.agentContexts?.find(
      (entry) => entry.id === ctx.id,
    )?.nativeSession;
    const stopWasConfirmed = cancelResult === undefined ? true : cancelResult.confirmed;
    const confirmedGeneration =
      cancelResult === undefined ? postCancelSession?.generation : cancelResult.generation;
    if (!stopWasConfirmed) {
      if (
        postCancelSession &&
        postCancelSession.sessionId === expectedStopIntent.sessionId &&
        postCancelSession.leaseId === expectedStopIntent.leaseId &&
        postCancelSession.stopUnconfirmedAt === expectedStopIntent.stopUnconfirmedAt
      ) {
        throw new NativeWorkerOperationUncertainError(
          'stop',
          `Cannot start another review while prior reviewer ${ctx.id} stop is still unconfirmed after generation transition`,
          undefined,
          { contextId: ctx.id, leaseId: originalSession.leaseId },
        );
      }
      // Another concurrent reconciler already settled and cleared this exact stop intent.
      continue;
    }
    if (
      !postCancelSession ||
      postCancelSession.sessionId !== expectedStopIntent.sessionId ||
      postCancelSession.leaseId !== expectedStopIntent.leaseId ||
      postCancelSession.generation !== confirmedGeneration ||
      postCancelSession.stopUnconfirmedAt !== expectedStopIntent.stopUnconfirmedAt
    ) {
      // Another concurrent reconciler already settled and cleared this exact stop intent.
      continue;
    }
    const settledIntent: ExpectedNativeStopIntent = {
      sessionId: expectedStopIntent.sessionId,
      leaseId: expectedStopIntent.leaseId,
      generation: confirmedGeneration,
      stopUnconfirmedAt: expectedStopIntent.stopUnconfirmedAt,
    };
    const roundId = reviewContextRoundId(ctx);
    if (roundId && getRun(runId)?.reviewRoundSettlements?.[roundId]?.kind === 'pending') {
      await settleReviewRoundNoVerdict(
        runId,
        roundId,
        'unconfirmed reviewer stop reconciled before review launch',
      );
    }
    const cleared = await clearNativeWorkerStopUnconfirmed(runId, ctx, {
      expectedIntent: settledIntent,
      markFailedIfNonTerminal: true,
    });
    if (cleared) {
      reconciledIds.push(ctx.id);
    }
  }
  return reconciledIds;
}

/**
 * Publication-gate boundary wrapper: translates unconfirmed reviewer stop failures into a
 * structured publication review launch rejection so gate UI shows an actionable retry banner.
 */
export async function reconcileUnconfirmedReviewStopsForPublicationGate(
  runId: string,
  options: { machineTransitionHeld?: boolean } = {},
): Promise<void> {
  try {
    await reconcileUnconfirmedReviewStops(runId, options);
  } catch (error) {
    if (error instanceof NativeWorkerOperationUncertainError && error.operation === 'stop') {
      throw new GatewayMethodError(
        PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
        error.message,
        {
          userAction:
            'Restore the node connection and retry once the prior reviewer stop is confirmed.',
        },
      );
    }
    throw error;
  }
}
