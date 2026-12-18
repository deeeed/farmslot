import {
  type DispatchQueueAddResult,
  type EventFrame,
  isReviewCapacityRefusal,
  Methods,
  type Run,
} from '@farmslot/protocol';

import { bold, green } from '../colors.js';
import type { CommandContext } from '../context.js';
import type { createEmitter } from '../envelope.js';
import { GatewayRpcError } from '../gateway-client.js';
import { withNativeSessionClaim } from '../native-session-attribution.js';
import { withStreamProgress } from '../progress.js';

/**
 * Create the run, or queue a static review whose machine has no free review slot.
 * Returns undefined when the review was queued and already reported.
 */
export async function createRunOrQueueReview(
  ctx: CommandContext,
  emit: ReturnType<typeof createEmitter>,
  params: Record<string, unknown>,
): Promise<{ run: Run } | undefined> {
  try {
    return await withStreamProgress(
      'Creating run',
      (onData) =>
        ctx.client.callWithEvents<{ run: Run }>(
          params.transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
          // Only a direct create is checked against the caller; a queued start stays unattributed.
          withNativeSessionClaim(params),
          (event: EventFrame) => {
            const payload = event.payload;
            if (payload && typeof payload === 'object' && 'data' in payload) {
              const data = payload.data;
              if (typeof data === 'string') onData(data);
            }
          },
        ),
      !emit.machine,
    );
  } catch (error) {
    // A full review machine is a wait, not a refusal: the gateway queue starts it once a slot frees.
    if (
      !(error instanceof GatewayRpcError) ||
      !isReviewCapacityRefusal(error) ||
      params.flowType !== 'review-pr' ||
      // Queued requests persist; local patch bytes are only sealed by a direct create.
      (Array.isArray(params.sourceSelections) &&
        params.sourceSelections.some(
          (selection: { selection?: unknown }) => selection.selection === 'local-patch',
        ))
    )
      throw error;
    const { item } = await ctx.client.call<DispatchQueueAddResult>(
      Methods.DISPATCH_QUEUE_ADD,
      params,
    );
    if (emit.machine) emit.ok({ queued: item, reason: error.message });
    else
      ctx.output.write(
        `${error.message}; ${green('queued')} ${bold(item.id.slice(0, 8))} to start when a review slot frees\n`,
      );
    return undefined;
  }
}
