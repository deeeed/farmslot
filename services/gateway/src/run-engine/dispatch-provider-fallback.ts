// DISPATCH, holding a provider usage limit on an operator card when a fallback is allowed.
import { PipelineSteps } from '@farmslot/protocol';

import { isProviderUsageLimitError } from '../runners/usage-limit-error.js';
import { getRun } from '../runs/store.js';

import {
  type DispatchStepContext,
  executeDispatchStep,
  type StepIO,
} from './dispatch-lifecycle-steps.js';
import { createEngineDecision } from './engine-decisions.js';
import {
  PROVIDER_FALLBACK_REASON,
  RETRY_PROVIDER_ACTION,
  tryOfferProviderFallback,
} from './provider-fallback.js';
import { CANCEL_RUN_ACTION } from './worker-left-running.js';

/** The dispatch receipt of an approved fallback names what was asked for and who approved it. */
function withFallbackReceipt(runId: string, io: StepIO): StepIO {
  const run = getRun(runId);
  const receipt = run?.providerFallbacks?.at(-1);
  // A later dispatch that the operator moved to another runner by hand is not this fallback.
  if (receipt?.outcome !== 'approved' || receipt.answer?.target?.runner !== run?.metrics.runner)
    return io;
  return { ...io, outputs: { ...io.outputs, providerFallback: receipt } };
}

export async function executeDispatchWithProviderFallback(
  runId: string,
  generation: number,
  emit: (event: string, payload: unknown) => void,
  context: DispatchStepContext,
): Promise<StepIO> {
  try {
    return withFallbackReceipt(runId, await executeDispatchStep(runId, context));
  } catch (error) {
    if (!isProviderUsageLimitError(error)) throw error;
    const offer = await tryOfferProviderFallback(
      { runId, step: PipelineSteps.DISPATCH, cause: 'usage_limit', detail: error.message },
      emit,
    );
    if (offer)
      await createEngineDecision(
        runId,
        PROVIDER_FALLBACK_REASON,
        `${error.message} Nothing switches until you choose.`,
        [
          ...offer.actions,
          {
            id: RETRY_PROVIDER_ACTION,
            label: `Retry ${offer.payload.requested.runner}`,
            style: 'secondary',
            description: 'Dispatch again on the configured provider, for example after its reset.',
          },
          { id: CANCEL_RUN_ACTION, label: 'Cancel run', style: 'danger' },
        ],
        offer.payload,
        { canReplay: () => false, generation },
      );
    // Every answer replays or cancels the run, so this superseded step only reports its failure.
    throw error;
  }
}
