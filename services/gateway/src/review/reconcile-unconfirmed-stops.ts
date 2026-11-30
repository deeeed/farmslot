import { PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES } from '@farmslot/protocol';

import { markAgentContextStatus } from '../agents/contexts.js';
import { GatewayMethodError } from '../core/method-error.js';
import { clearNativeWorkerStopUnconfirmed } from '../runners/native/stop-unconfirmed.js';
import { getRun } from '../runs/store.js';

import { reviewContextRoundId, settleReviewRoundNoVerdict } from './review-round-budget.js';

/**
 * Reconcile any prior reviewer whose stop was unconfirmed before allowing budget checks,
 * gate continuations, or launching a new review. Keeps `stopUnconfirmedAt` durably persisted
 * until BOTH host cancellation and review-round settlement are recorded so a crash between
 * them converges on the next attempt.
 */
export async function reconcileUnconfirmedReviewStops(
  runId: string,
  options: { machineTransitionHeld?: boolean } = {},
): Promise<void> {
  const snapshot = getRun(runId);
  if (!snapshot) return;
  const unconfirmedStops = [
    ...(snapshot.agentContexts ?? []).filter(
      (ctx) =>
        ctx.role === 'review' &&
        Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
        !ctx.nativeSession?.releasedAt,
    ),
  ].reverse();
  if (unconfirmedStops.length === 0) return;
  const { cancelNativeWorkerContext } = await import('../runners/native/worker.js');
  for (const ctx of unconfirmedStops) {
    try {
      await cancelNativeWorkerContext(runId, ctx, {
        machineTransitionHeld: options.machineTransitionHeld,
        keepStopUnconfirmedMarker: true,
      });
    } catch (stopError) {
      const detail = stopError instanceof Error ? stopError.message : String(stopError);
      throw new GatewayMethodError(
        PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
        `Cannot start another review while prior reviewer ${ctx.id} stop is unconfirmed: ${detail}`,
        {
          userAction:
            'Restore the node connection and retry once the prior reviewer stop is confirmed.',
        },
      );
    }
    const roundId = reviewContextRoundId(ctx);
    if (roundId && getRun(runId)?.reviewRoundSettlements?.[roundId]?.kind === 'pending') {
      await settleReviewRoundNoVerdict(
        runId,
        roundId,
        'unconfirmed reviewer stop reconciled before review launch',
      );
    }
    if (ctx.status === 'waiting') {
      await markAgentContextStatus(runId, 'review', 'failed', { id: ctx.id });
    }
    await clearNativeWorkerStopUnconfirmed(runId, ctx);
  }
}
