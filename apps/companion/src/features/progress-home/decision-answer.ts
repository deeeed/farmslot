import { Methods, type PendingDecision } from '@farmslot/protocol';

import { decisionResolveRequest, sendDecisionResolveRequest } from '../../lib/decision-resolve';
import { nativeDecisionsQuery } from '../../lib/gateway-run-sync';
import { assertNativeDecisionReady, retryNativeDecisions } from '../../lib/run-collections';

import { homeConnection, readNow } from './home-connection';

/** Resolving a gate can run its next step before the gateway answers. */
const RESOLVE_TIMEOUT_MS = 600_000;

/**
 * Answers the decision as the operator saw it. The list is read again first, so an answer never
 * lands on a decision someone else already closed or changed.
 */
export async function answerDecision(shown: PendingDecision, actionId: string): Promise<void> {
  const connection = homeConnection();
  const { decisions } = await readNow(connection, nativeDecisionsQuery);
  assertNativeDecisionReady(shown.id);
  const listed = decisions.find(({ id }) => id === shown.id);
  if (!listed?.actions.some(({ id }) => id === actionId))
    throw new Error('This decision changed. Read it again before you answer.');
  const request = decisionResolveRequest(shown, actionId);
  await sendDecisionResolveRequest(
    connection.client,
    request,
    request.method === Methods.RUN_RESOLVE_DECISION ? RESOLVE_TIMEOUT_MS : undefined,
  );
  // The list is otherwise reread at a paced rate; the operator's own answer shows at once.
  void retryNativeDecisions();
}
