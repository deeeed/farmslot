import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  buildRunDecisionActionRequest,
  type DecisionResolveParams,
  Methods,
  type PendingDecision,
  type ResourcePostureGateChoice,
  type RunDecisionActionRequest,
} from '@farmslot/protocol';
import { companionRouteFromViewRoute } from '@farmslot/protocol/surfaces/view-links';
import { roadmapRequestRoute } from '@farmslot/review-dispatch';

/**
 * The written reason a gate action sends: evidence attestation's, or accepting review
 * findings' (ADR-065 Amendment 8). Every other action sends none.
 */
export { publicationApprovalReasonFields as gateActionReasons } from '@farmslot/protocol';

/** The roadmap item here only reads, so an action that needs more says where that is done. */
const ROADMAP_ACTION_NOTICES: ReadonlyMap<string, string> = new Map([
  ['review-promotion', 'Promote it from Ideas on Home, or in Command Center.'],
  ['revise-runner', 'Choose the runner in Command Center.'],
]);

/** What a roadmap request's action opens here; undefined when the action answers it. */
export function roadmapRequestTarget(
  decision: Pick<PendingDecision, 'context' | 'payload'>,
  actionId: string,
): { path: string; notice?: string } | undefined {
  if (!roadmapRequestRoute(decision, actionId)) return undefined;
  const item = roadmapRequestRoute(decision, 'open-roadmap');
  return {
    path: companionRouteFromViewRoute(item) ?? '/(tabs)/roadmap',
    notice: ROADMAP_ACTION_NOTICES.get(actionId),
  };
}

export type DecisionResolveRequest =
  | RunDecisionActionRequest
  | { method: typeof Methods.DECISION_RESOLVE; params: DecisionResolveParams };

/**
 * The resolve call every Companion decision surface sends. A decision known with
 * its run goes through the shared run action request: bound to the package on
 * screen, with an improvement's Apply routed to `improvement.apply`. Any other
 * resolves through `decision.resolve`, which has nowhere to carry a posture
 * choice or a selection.
 */
export function decisionResolveRequest(
  decision: Pick<PendingDecision, 'id' | 'payload' | 'runMeta'> &
    Partial<Pick<PendingDecision, 'type'>>,
  actionId: string,
  resourcePosture?: ResourcePostureGateChoice | null,
  selectionData?: Record<string, unknown>,
  evidenceAttestationReason?: string,
  /** Written reason for a result decision or for accepting review findings; both require one. */
  reason?: string,
): DecisionResolveRequest {
  if (!decision.runMeta) {
    if (actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION)
      throw new Error('Load the publish run before attesting evidence.');
    if (actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION)
      throw new Error('Load the publish run before accepting review findings.');
    if (decision.payload?.kind === 'review' && actionId === 'post')
      throw new Error('Load the review run before posting selected findings.');
    return { method: Methods.DECISION_RESOLVE, params: { decisionId: decision.id, actionId } };
  }
  return buildRunDecisionActionRequest({
    runId: decision.runMeta.runId,
    decision,
    actionId,
    ...(evidenceAttestationReason !== undefined ? { evidenceAttestationReason } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(selectionData ? { selectionData } : {}),
    ...(resourcePosture ? { resourcePosture } : {}),
  });
}

/**
 * Sends a confirmed resolve through the literal transport `decisionResolveRequest` produced.
 * A claim override is never a resolve; it keeps its own guarded path.
 */
export function sendDecisionResolveRequest<T = unknown>(
  client: { request<R>(method: string, params?: unknown, timeout?: number | null): Promise<R> },
  request: DecisionResolveRequest,
  timeout?: number | null,
): Promise<T> {
  switch (request.method) {
    case Methods.RUN_RESOLVE_DECISION:
      return client.request<T>(Methods.RUN_RESOLVE_DECISION, request.params, timeout);
    case Methods.IMPROVEMENT_APPLY:
      return client.request<T>(Methods.IMPROVEMENT_APPLY, request.params, timeout);
    case Methods.DECISION_RESOLVE:
      return client.request<T>(Methods.DECISION_RESOLVE, request.params, timeout);
    default:
      return Promise.reject(new Error(`A decision resolve does not send ${request.method}`));
  }
}
