// Messages from a child session to the parent it is linked under: the gateway resolves the parent,
// and remembers the turn the child reported in, so it does not tell the parent about it again.
import {
  Methods,
  type NativeSessionAttributionClaim,
  type NativeSessionParentTarget,
  type NativeSessionReadResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { sessionLinks, takeClaim, verifySessionClaim } from './session-links.js';
import type { SessionLinksRecord } from './session-links-store.js';

const TO_PARENT_KEYS = new Set(['toParent', 'commandId', 'text', 'nativeSession']);

const parentOf = ({ hierarchy }: SessionLinksRecord) =>
  hierarchy && {
    sessionId: hierarchy.parentSessionId,
    executionNodeId: hierarchy.parentExecutionNodeId ?? 'local',
  };

/** Replaces `toParent` with the recorded parent of the verified sender. */
export function resolveParentSend(
  value: unknown,
  principal: Principal,
): { params: unknown } & Partial<NativeSessionParentTarget> {
  if (!value || typeof value !== 'object' || !('toParent' in value)) return { params: value };
  const extra = Object.keys(value).find((key) => !TO_PARENT_KEYS.has(key));
  if (value.toParent !== true || extra)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      extra ? `toParent does not take ${extra}` : 'toParent must be true',
    );
  const { claim } = takeClaim(value);
  if (!claim)
    throw new GatewayMethodError('INVALID_PARAMS', 'toParent needs the sending nativeSession');
  const { verified } = verifySessionClaim(principal, claim);
  const record = verified ? sessionLinks().store.get(claim) : undefined;
  const parent = record && parentOf(record);
  if (!parent)
    throw new GatewayMethodError(
      'NOT_FOUND',
      `Session ${claim.sessionId.slice(0, 8)} on ${claim.executionNodeId} has no parent session`,
      { userAction: 'Name the session to message: farmslot chat send <target>.' },
    );
  const { toParent: _toParent, ...params } = value;
  const title = sessionLinks().store.get(parent)?.title;
  return { params: { ...params, ...parent }, target: { ...parent, ...(title ? { title } : {}) } };
}

/**
 * Marks the sender's current turn as reported when its message went to its own parent. The turn is
 * read from the sender's host, which names turns; its clock is not the gateway's.
 */
export async function noteParentReport(
  claim: NativeSessionAttributionClaim,
  sent: { sessionId?: unknown; executionNodeId?: unknown },
  receipt: unknown,
): Promise<void> {
  const record = sessionLinks().store.get(claim);
  const parent = record && parentOf(record);
  if (
    !parent ||
    parent.sessionId !== sent.sessionId ||
    parent.executionNodeId !== (sent.executionNodeId ?? 'local') ||
    (receipt && typeof receipt === 'object' && 'state' in receipt && receipt.state === 'failed')
  )
    return;
  try {
    const { session } = (await routeNativeExecution(
      record.ownerPrincipalId,
      Methods.NATIVE_SESSION_READ,
      { ...claim, limit: 1 },
    )) as NativeSessionReadResult;
    const reportedTurn = session.turnStartedAt ?? session.lastTurnStartedAt;
    const latest = sessionLinks().store.get(claim);
    if (latest && reportedTurn)
      sessionLinks().store.put({ ...latest, settlement: { ...latest.settlement, reportedTurn } });
  } catch (error) {
    // The parent has the message. At worst it also hears that the turn ended.
    console.warn(`[child-settlement] could not note a report of ${claim.sessionId}:`, error);
  }
}
