// The methods a member may call (ADR-084). The authorization conformance check reads each case here
// and refuses one that can reach a process, the disk, GitHub or a caller-chosen path.
import { isPRReviewHoldParams, Methods, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { pairingCreateSelf } from '../../fleet/pairing-codes.js';
import { heldRequestsChanged } from '../../member/notices.js';
import {
  holdReview,
  memberNodeList,
  memberPRList,
  memberReviewList,
} from '../../member/workspace.js';
import { createNodeEnrollment } from '../../node-enrollment/codes.js';

import { type RouteDispatchResult, UNHANDLED_ROUTE } from './types.js';

function routeMemberCase(method: string, p: unknown, caller: Principal): RouteDispatchResult {
  switch (method) {
    case Methods.MEMBER_PR_LIST:
      return { handled: true, value: memberPRList(caller) };
    case Methods.MEMBER_REVIEW_LIST:
      return { handled: true, value: memberReviewList(caller) };
    case Methods.MEMBER_NODE_LIST:
      return { handled: true, value: memberNodeList(caller) };
    case Methods.NODE_ENROLLMENT_CREATE:
      return { handled: true, value: createNodeEnrollment(p, caller) };
    case Methods.PAIRING_CREATE_SELF:
      return { handled: true, value: pairingCreateSelf(p, caller) };
    case Methods.PR_REVIEW_HOLD:
      if (!isPRReviewHoldParams(p))
        throw new GatewayMethodError(
          'INVALID_PARAMS',
          'prReview.request takes only repo, pr and note. The gateway records who asked.',
        );
      return { handled: true, value: holdReview(caller, p) };
    default:
      return UNHANDLED_ROUTE;
  }
}

export function routeMemberMethod(
  method: string,
  p: unknown,
  caller: Principal,
): RouteDispatchResult {
  const result = routeMemberCase(method, p, caller);
  // The notice says only that lists changed. It is sent here because its receivers are other
  // connections, which no member case may address.
  if (method === Methods.PR_REVIEW_HOLD) heldRequestsChanged();
  return result;
}
