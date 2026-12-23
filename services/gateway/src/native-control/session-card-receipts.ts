// `native.session.cardReceipts.*`: settled decision-card receipts on the session's links record,
// announced to every client viewing the session so a card closed on one device closes on the rest.
import {
  isNativeSessionId,
  isRecord,
  mergeSessionCardReceipts,
  Methods,
  NATIVE_SESSION_CARD_RECEIPTS_CHANGED,
  type NativeSessionCardReceiptsResult,
  parseSessionCardReceipts,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller } from '../methods/native-session.js';
import { nativeConversations } from '../resources/native-conversations.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import { ownedSessionRecord } from './owned-session-record.js';
import { saveSessionLinks, sessionLinks } from './session-links.js';
import type { SessionRef } from './session-links-store.js';

function receiptParams(value: unknown, allowed: readonly string[]) {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new GatewayMethodError('INVALID_PARAMS', `Expected only ${allowed.join(', ')}`);
  if (!isNativeSessionId(value.sessionId))
    throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a lowercase session UUID');
  if (value.executionNodeId !== undefined && typeof value.executionNodeId !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a string');
  const ref: SessionRef = {
    executionNodeId: value.executionNodeId || 'local',
    sessionId: value.sessionId,
  };
  if (value.onlyMissing !== undefined && typeof value.onlyMissing !== 'boolean')
    throw new GatewayMethodError('INVALID_PARAMS', 'onlyMissing must be a boolean');
  return { ref, receipts: value.receipts, onlyMissing: value.onlyMissing };
}

function readReceipts(value: unknown, principal: Principal): NativeSessionCardReceiptsResult {
  authorizeNativeCaller(principal);
  const { ref } = receiptParams(value, ['sessionId', 'executionNodeId']);
  const owner = nativeRouteOwner(principal, ref.executionNodeId);
  const record = sessionLinks().store.get(ref);
  if (record && record.ownerPrincipalId !== owner)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Session card receipts belong to another principal scope',
    );
  return { ...ref, cardReceipts: record?.cardReceipts ?? {} };
}

async function updateReceipts(
  value: unknown,
  principal: Principal,
  emit: (event: string, payload: unknown) => void,
): Promise<NativeSessionCardReceiptsResult> {
  const { ref, receipts, onlyMissing } = receiptParams(value, [
    'sessionId',
    'executionNodeId',
    'receipts',
    'onlyMissing',
  ]);
  const parsed = parseSessionCardReceipts(receipts);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const owner = await ownedSessionRecord(ref, principal, emit);
  // Read after the last await, so receipts and links saved meanwhile are kept.
  const record = sessionLinks().store.get(ref)!;
  const current = record.cardReceipts ?? {};
  const cardReceipts = mergeSessionCardReceipts(current, parsed.value, onlyMissing);
  if (cardReceipts !== current) {
    // Keeps `updatedAt`: closing a card is no reason to move an old session up the search results.
    saveSessionLinks({ ...record, cardReceipts });
    nativeConversations.notifyViewers(
      { nodeId: ref.executionNodeId, owner, sessionId: ref.sessionId },
      NATIVE_SESSION_CARD_RECEIPTS_CHANGED,
    );
  }
  return { ...ref, cardReceipts };
}

export async function nativeSessionCardReceiptsRoute(
  method: string,
  value: unknown,
  principal: Principal,
  emit: (event: string, payload: unknown) => void,
): Promise<NativeSessionCardReceiptsResult> {
  return method === Methods.NATIVE_SESSION_CARD_RECEIPTS_GET
    ? readReceipts(value, principal)
    : updateReceipts(value, principal, emit);
}
