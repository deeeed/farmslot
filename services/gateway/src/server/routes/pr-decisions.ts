// pr-decisions.ts — Pull request, acceptance-evidence, and decision RPC routes

import {
  type AcceptanceEvidenceAnalyzeParams,
  type AcceptanceEvidenceGetParams,
  type DecisionAdviceAnalyzeParams,
  type DecisionAdviceGetParams,
  type DecisionResolveParams,
  Events,
  Methods,
  type PRAddCommentParams,
  type PRDeleteCommentParams,
  type PREditCommentParams,
  type PRForSlotParams,
  type PRListParams,
  type PRResolveThreadParams,
  type PRReviewCommentsParams,
  type PRStatusParams,
  type PRSubmitReviewParams,
} from '@farmslot/protocol';
import { entitySyncRead, resourceCollectorQuery } from '@farmslot/protocol/client-cache';

import { GatewayMethodError } from '../../core/method-error.js';
import {
  acceptanceEvidenceAnalyze,
  acceptanceEvidenceGet,
} from '../../methods/acceptance-evidence.js';
import { decisionAdviceAnalyze, decisionAdviceGet } from '../../methods/decision-advice.js';
import { decisionList, decisionResolve } from '../../methods/decisions.js';
import { prList, prMonitor, readPRForSlot, readPRStatus } from '../../methods/pr.js';
import { prListIds, prListVersions } from '../../methods/pr/pr-entity-sync.js';
import {
  prAddComment,
  prDeleteComment,
  prEditComment,
  prResolveThread,
  prReviewComments,
  prSubmitReview,
} from '../../methods/pr/review-comments.js';
import { prPushMethod } from '../../methods/pr-push.js';
import { prReviewHeldMethod } from '../../methods/pr-review-held.js';
import { prRulesMethod } from '../../methods/pr-rules.js';
import { routePRWatchMethod } from '../../methods/pr-watch.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';

import type { DomainRouteHandler, DomainRouteTable } from './types.js';

/** The pr.list scope an entity read names; the same selectors the view accepts. */
function prListEntityScope(view: Record<string, unknown>): string | undefined {
  let scope: unknown;
  try {
    scope = resourceCollectorQuery(Methods.PR_LIST, view).params;
  } catch (error) {
    // The registry's own validation is the answer: the caller sent an invalid selector.
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : String(error),
    );
  }
  const project = scope && typeof scope === 'object' ? Reflect.get(scope, 'project') : undefined;
  return typeof project === 'string' ? project : undefined;
}

const delegatePrPush: DomainRouteHandler = (p, { method }) => prPushMethod(method, p);
const delegatePrRules: DomainRouteHandler = (p, { method }) => prRulesMethod(method, p);
const delegateHeldReviews: DomainRouteHandler = (p, { method, authRuntime }) =>
  prReviewHeldMethod(method, p, authRuntime);
const delegatePrWatch: DomainRouteHandler = async (p, { method }) =>
  (await routePRWatchMethod(method, p)).value;

export const prDecisionsRoutes: DomainRouteTable = {
  // PR push
  [Methods.PR_PUSH_REGISTER]: delegatePrPush,
  [Methods.PR_PUSH_UNREGISTER]: delegatePrPush,
  [Methods.PR_PUSH_LIST]: delegatePrPush,
  [Methods.PR_PUSH_ACKNOWLEDGE]: delegatePrPush,

  // PR rules & review requests
  [Methods.PR_RULES_LIST]: delegatePrRules,
  [Methods.PR_RULE_PROJECT_IMPORT]: delegatePrRules,
  [Methods.PR_TEAM_SAVE]: delegatePrRules,
  [Methods.PR_RULE_SAVE]: delegatePrRules,
  [Methods.PR_RULE_PREVIEW]: delegatePrRules,
  [Methods.PR_RULE_SET_ENABLED]: delegatePrRules,
  [Methods.PR_RULE_SCAN]: delegatePrRules,
  [Methods.PR_RULE_ACTION_ACKNOWLEDGE]: delegatePrRules,
  [Methods.PR_REVIEW_ACCEPT]: delegatePrRules,
  [Methods.PR_REVIEW_DEFER]: delegatePrRules,
  [Methods.PR_REVIEW_PUBLISH]: delegatePrRules,
  [Methods.PR_REVIEW_REQUEST]: delegatePrRules,
  [Methods.PR_REVIEW_REQUEST_GET]: delegatePrRules,
  [Methods.PR_REVIEW_REQUEST_CANCEL]: delegatePrRules,
  [Methods.PR_REVIEW_HELD_LIST]: delegateHeldReviews,
  [Methods.PR_REVIEW_HELD_ACCEPT]: delegateHeldReviews,
  [Methods.PR_REVIEW_HELD_DECLINE]: delegateHeldReviews,

  // PR watch
  [Methods.PR_WATCH_LIST]: delegatePrWatch,
  [Methods.PR_WATCH_GET]: delegatePrWatch,
  [Methods.PR_WATCH_SUBSCRIBE]: delegatePrWatch,
  [Methods.PR_WATCH_CONFIGURE]: delegatePrWatch,
  [Methods.PR_WATCH_LIFECYCLE]: delegatePrWatch,
  [Methods.PR_WATCH_ACKNOWLEDGE]: delegatePrWatch,
  [Methods.PR_WATCH_REFRESH]: delegatePrWatch,
  [Methods.PR_WATCH_REPAIR]: delegatePrWatch,
  [Methods.PR_WATCH_HANDOFF]: delegatePrWatch,
  [Methods.PR_WATCH_ESCALATE]: delegatePrWatch,
  [Methods.PR_WATCH_PRUNE_WORKSPACE]: delegatePrWatch,
  [Methods.PR_WATCH_PROJECT_POLICY_SET]: delegatePrWatch,

  // PR status, listing, comments, reviews
  [Methods.PR_STATUS]: (p, { state }) =>
    readPRStatus(p as PRStatusParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.PR_STATUS),
    }),
  [Methods.PR_LIST]: (p, { state }) => {
    const interest = {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.PR_LIST),
    };
    const read = entitySyncRead(p);
    if (!read.ok) throw new GatewayMethodError('INVALID_PARAMS', `pr.list ${read.message}`);
    if (!read.shape) return prList(p as PRListParams, undefined, interest);
    const project = prListEntityScope(read.view);
    return 'versions' in read.shape
      ? prListVersions(project, interest)
      : prListIds(project, read.shape.ids, interest);
  },
  [Methods.PR_MONITOR]: (p, { emit }) => prMonitor(p as PRStatusParams | undefined, emit),
  [Methods.PR_REVIEW_COMMENTS]: (p, { state }) =>
    prReviewComments(p as PRReviewCommentsParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.PR_REVIEW_COMMENTS),
    }),
  [Methods.PR_ADD_COMMENT]: (p) => prAddComment(p as PRAddCommentParams),
  [Methods.PR_EDIT_COMMENT]: (p) => prEditComment(p as PREditCommentParams),
  [Methods.PR_DELETE_COMMENT]: (p) => prDeleteComment(p as PRDeleteCommentParams),
  [Methods.PR_SUBMIT_REVIEW]: (p) => prSubmitReview(p as PRSubmitReviewParams),
  [Methods.PR_RESOLVE_THREAD]: (p) => prResolveThread(p as PRResolveThreadParams),
  [Methods.PR_FOR_SLOT]: (p, { state }) =>
    readPRForSlot(p as PRForSlotParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.PR_FOR_SLOT),
    }),

  // Advisory acceptance-evidence assessment
  [Methods.ACCEPTANCE_EVIDENCE_GET]: (p) => acceptanceEvidenceGet(p as AcceptanceEvidenceGetParams),
  [Methods.ACCEPTANCE_EVIDENCE_ANALYZE]: (p) =>
    acceptanceEvidenceAnalyze(p as AcceptanceEvidenceAnalyzeParams),

  // Decisions
  [Methods.DECISION_LIST]: (p) =>
    decisionList(p as import('@farmslot/protocol').DecisionListParams | undefined),
  [Methods.DECISION_ADVICE_GET]: (p) => decisionAdviceGet(p as DecisionAdviceGetParams),
  [Methods.DECISION_ADVICE_ANALYZE]: (p) => decisionAdviceAnalyze(p as DecisionAdviceAnalyzeParams),
  [Methods.DECISION_RESOLVE]: async (p, { broadcast }) => {
    // Forward all per-request emits as broadcasts so RUN_DECISION_RESOLVED and RUN_UPDATED
    // reach every connected client (family page, slot card, inbox), not just the requesting socket.
    const broadcastEmit = (event: string, payload: unknown) => {
      broadcast({ type: 'event', event, payload });
    };
    const dr = await decisionResolve(p as DecisionResolveParams, broadcastEmit);
    broadcast({
      type: 'event',
      event: Events.DECISION_RESOLVED,
      payload: { id: (p as DecisionResolveParams).decisionId },
    });
    return dr;
  },
};
