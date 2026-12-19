// The caller's own links record for one native session, shared by the methods that edit it.
import { Methods, type NativeSessionReadResult, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller, nativeSessionRoute } from '../methods/native-session.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import { ensureSessionLinksRecord, sessionLinks } from './session-links.js';
import type { SessionRef } from './session-links-store.js';

/**
 * The owner of a session that has a links record afterwards. An editor reads the record itself,
 * after its last await, so an edit made meanwhile is kept.
 *
 * Refuses a session of another principal. Without a record yet, the owner-scoped read proves
 * ownership and refuses worker-managed sessions.
 */
export async function ownedSessionRecord(
  ref: SessionRef,
  principal: Principal,
  emit: (event: string, payload: unknown) => void,
): Promise<string> {
  authorizeNativeCaller(principal);
  const owner = nativeRouteOwner(principal, ref.executionNodeId);
  let record = sessionLinks().store.get(ref);
  if (!record) {
    const inspected = (await nativeSessionRoute(
      Methods.NATIVE_SESSION_READ,
      { sessionId: ref.sessionId, executionNodeId: ref.executionNodeId, limit: 1 },
      principal,
      emit,
    )) as NativeSessionReadResult;
    record = ensureSessionLinksRecord(inspected.session);
  }
  if (record.ownerPrincipalId !== owner)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Session links belong to another principal scope',
    );
  return owner;
}
