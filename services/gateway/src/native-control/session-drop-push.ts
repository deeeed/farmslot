// Principal-checked session and run attribution for `drop.push`.
import {
  type DropPushResult,
  type NativeSessionAttributionClaim,
  parseGitHubPrWorkLinkFromUrl,
  type Principal,
} from '@farmslot/protocol';

import { dropPush } from '../methods/clip.js';

import { attachAfterCommit, sessionLinks, takeClaim, verifySessionClaim } from './session-links.js';

/** The pusher's run, when the verified session is that lead-driven run's worker (ADR-088). */
function claimedDropRun(claim: NativeSessionAttributionClaim, params: unknown): string | undefined {
  const runId = sessionLinks().store.get(claim)?.leadDriven?.runId;
  const claimed = params && typeof params === 'object' && 'runId' in params && params.runId;
  return runId && claimed === runId ? runId : undefined;
}

/**
 * The authenticated principal is resolved by the route before this runs and is the drop's
 * `principalId`; the session claim is checked against it and only then linked to the session.
 */
export function attributedDropPush(principal: Principal, value: unknown): DropPushResult {
  const { params, claim } = takeClaim(value);
  const verified = claim ? verifySessionClaim(principal, claim).verified : false;
  const runId = verified && claim ? claimedDropRun(claim, params) : undefined;
  const result = dropPush(principal, params, runId);
  if (!claim) return result;
  if (verified) {
    const pr =
      result.drop.kind === 'link' ? parseGitHubPrWorkLinkFromUrl(result.drop.text) : undefined;
    attachAfterCommit(claim, { dropIds: [result.drop.id], ...(pr ? { prs: [pr] } : {}) });
  }
  return { ...result, nativeSession: { ...claim, verified } };
}
