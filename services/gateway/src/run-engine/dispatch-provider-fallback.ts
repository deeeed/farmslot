// DISPATCH, holding a provider failure on an operator card when a fallback is allowed.
import { PipelineSteps } from '@farmslot/protocol';

import { RunnerExecutionError } from '../runners/runner-execution-error.js';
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
function withFallbackReceipt(runId: string, generation: number, io: StepIO): StepIO {
  const receipt = getRun(runId)?.providerFallbacks?.find(
    ({ outcome, dispatchGeneration }) =>
      outcome === 'approved' && dispatchGeneration === generation,
  );
  return receipt ? { ...io, outputs: { ...io.outputs, providerFallback: receipt } } : io;
}

export async function executeDispatchWithProviderFallback(
  runId: string,
  generation: number,
  emit: (event: string, payload: unknown) => void,
  context: DispatchStepContext,
): Promise<StepIO> {
  try {
    return withFallbackReceipt(runId, generation, await executeDispatchStep(runId, context));
  } catch (error) {
    // Out of quota, or the runner's own check says its provider cannot be used.
    const exhausted = isProviderUsageLimitError(error);
    if (!exhausted && !(error instanceof RunnerExecutionError)) throw error;
    const offer = await tryOfferProviderFallback(
      {
        runId,
        step: PipelineSteps.DISPATCH,
        cause: exhausted ? 'usage_limit' : 'runner_unavailable',
        detail: error.message,
      },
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
            description:
              'Dispatch again on the configured provider, for example once it is restored.',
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
