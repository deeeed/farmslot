import { type Dispatch, type SetStateAction, useCallback } from 'react';

import {
  Methods,
  type Run,
  type RunAdoptPublishedPrResult,
  type RunDecision,
} from '@farmslot/protocol';

import { currentFarmConnection } from '../../lib/connection-authority';
import { pendingDecisionRead } from '../../lib/decision-resolve-freshness';
import { toast } from '../../lib/feedback';
import {
  ADOPT_PUBLISHED_PR_ACTION,
  adoptionFormProblem,
  adoptionOutcome,
  adoptionParams,
  type PublishedPrAdoptionForm,
} from '../../lib/gate-review-adoption';
import type { GatewayClient } from '../../lib/gateway-client';
import { assertNativeDecisionReady, assertNativeRunReady } from '../../lib/run-collections';
import { useConnectionStore } from '../../store/connection';

/**
 * Sends the operator's attested adoption. Resolves to the error the form shows, or null once the
 * adoption is recorded.
 */
export function useAdoptPublishedPr({
  client,
  run,
  decision,
  setSendingActionId,
}: {
  client: GatewayClient | null;
  run: Run | null;
  decision: RunDecision | null;
  setSendingActionId: Dispatch<SetStateAction<string | null>>;
}) {
  return useCallback(
    async (form: PublishedPrAdoptionForm): Promise<string | null> => {
      if (!client || !run || !decision || decision.resolvedAt)
        return 'This gate is no longer open.';
      const problem = adoptionFormProblem(form);
      if (problem) return problem;
      const currentConnection = currentFarmConnection(client, useConnectionStore.getState);
      setSendingActionId(ADOPT_PUBLISHED_PR_ACTION);
      try {
        await pendingDecisionRead();
        assertNativeDecisionReady(decision.id);
        assertNativeRunReady(run.id, run);
        // No deadline: the gateway reads GitHub and may finish the run before it replies.
        const result = await client.request<RunAdoptPublishedPrResult>(
          Methods.RUN_ADOPT_PUBLISHED_PR,
          adoptionParams(run.id, form),
          null,
        );
        if (currentConnection()) {
          const { adopted, message, incomplete } = adoptionOutcome(result);
          (incomplete ? toast.warn : toast.success)(adopted, message);
        }
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      } finally {
        setSendingActionId((current) => (current === ADOPT_PUBLISHED_PR_ACTION ? null : current));
      }
    },
    [client, decision, run, setSendingActionId],
  );
}
