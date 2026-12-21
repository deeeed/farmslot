import {
  buildRunDecisionActionRequest,
  isPublishApprovalAction,
  Methods,
  type PendingDecision,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { DECISION_RESOLVE_TIMEOUT_MS } from '../../gateway-request-timeout.js';
import { getResourceCache } from '../../resource-cache.js';
import { decisionsQuery } from '../../state.js';
import { readCurrent } from '../shared/read-current.js';

export async function assertInboxDecisionReady(
  decisionId: string,
  actionId?: string,
): Promise<PendingDecision> {
  const cache = getResourceCache();
  // Run writes reread the inbox at most every 30 s; an answer reads it first.
  if (cache && gateway.connectionState === 'connected') await readCurrent(cache, [decisionsQuery]);
  const state = getResourceCache()?.read(decisionsQuery);
  const decision = state?.data?.decisions.find(({ id }) => id === decisionId);
  if (gateway.connectionState !== 'connected' || state?.status !== 'ready' || !decision)
    throw new Error('Wait for current decisions before acting.');
  if (actionId && !decision.actions.some(({ id }) => id === actionId))
    throw new Error('The decision changed. Review its current actions before retrying.');
  return decision;
}

/**
 * Answers a decision as the operator saw it. `visibleDecision` is the one on screen; without it
 * the cached one from before the reread stands in. The gateway refuses a package or review that
 * changed since, so the reread must never replace what the operator approved.
 */
export async function resolveInboxDecision(
  decisionId: string,
  actionId: string,
  visibleDecision?: PendingDecision,
): Promise<void> {
  const preReadDecision =
    visibleDecision ??
    getResourceCache()
      ?.read(decisionsQuery)
      ?.data?.decisions.find(({ id }) => id === decisionId);
  const currentDecision = await assertInboxDecisionReady(decisionId, actionId);
  if (!preReadDecision && isPublishApprovalAction(actionId))
    throw new Error(
      'This decision was not loaded when you approved it. Refresh and inspect its package before approving.',
    );
  const target = preReadDecision ?? currentDecision;
  const runId = target.runMeta?.runId;
  if (runId) {
    const request = buildRunDecisionActionRequest({ runId, decision: target, actionId });
    await gateway.request(
      request.method,
      request.params,
      request.method === Methods.RUN_RESOLVE_DECISION ? DECISION_RESOLVE_TIMEOUT_MS : undefined,
    );
  } else await gateway.request(Methods.DECISION_RESOLVE, { decisionId, actionId });
  // Run writes reread the list at most every 30 s; the user's own answer is read at once, by a
  // read that starts after it.
  const cache = getResourceCache();
  void (cache?.retryAfterPending?.(decisionsQuery) ?? cache?.retry(decisionsQuery))?.catch(
    () => undefined,
  );
}
