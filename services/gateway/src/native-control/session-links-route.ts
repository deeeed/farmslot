// ADR-079 wrapper around the native session route: parent validation and link capture on launch,
// link projection on results, and the principal-scoped `native.session.links.update` method.
import {
  applyNativeSessionLinksUpdate,
  isNativeSessionId,
  Methods,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateResult,
  type NativeSessionListResult,
  type NativeSessionReadResult,
  normalizeNativeSessionHierarchy,
  normalizeNativeSessionWorkLinks,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller, nativeSessionRoute } from '../methods/native-session.js';
import { publishNativeSessionChange } from '../resources/native-session-changes.js';
import { noteNativeSessionAnalytics } from '../runs/analytics-session.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import {
  assertParentInScope,
  decorateNativeResult,
  decorateNativeSession,
  ensureSessionLinksRecord,
  noteOpeningPrompt,
  noteSessionTitle,
  saveSessionLinks,
  sessionLinks,
  takeClaim,
  verifySessionClaim,
} from './session-links.js';
import { notifyWaitingEscalationNode } from './waiting-escalation.js';

type Emit = (event: string, payload: unknown) => void;
const UPDATE_KEYS = new Set(['sessionId', 'executionNodeId', 'add', 'remove']);

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Expected native session parameters');
  return value as Record<string, unknown>;
}

async function launchWithLinks(
  method: string,
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit,
): Promise<unknown> {
  authorizeNativeCaller(actingPrincipal);
  const { hierarchy: rawHierarchy, workLinks: rawLinks, ...params } = objectParams(value);
  const hierarchy = normalizeNativeSessionHierarchy(rawHierarchy);
  if (!hierarchy.ok) throw new GatewayMethodError('INVALID_PARAMS', hierarchy.error);
  const workLinks = normalizeNativeSessionWorkLinks(rawLinks, new Date().toISOString());
  if (!workLinks.ok) throw new GatewayMethodError('INVALID_PARAMS', workLinks.error);
  if (hierarchy.value)
    await assertParentInScope(
      hierarchy.value,
      (node) => nativeRouteOwner(actingPrincipal, node),
      async (node) =>
        (
          (await nativeSessionRoute(
            Methods.NATIVE_SESSION_LIST,
            { executionNodeId: node },
            actingPrincipal,
            emit,
          )) as NativeSessionListResult
        ).sessions,
      params.sessionId,
    );
  const result = await nativeSessionRoute(method, params, actingPrincipal, emit);
  const session = (result as { session?: NativeSessionInfo }).session;
  // Hosts mint lowercase UUIDs; an id that cannot name a record keeps the session unlinked.
  if (session && isNativeSessionId(session.id)) {
    ensureSessionLinksRecord(session, {
      ...(hierarchy.value ? { hierarchy: hierarchy.value } : {}),
      ...(workLinks.value ? { workLinks: workLinks.value } : {}),
      requestedByPrincipalId: actingPrincipal.id,
    });
    if (hierarchy.value) {
      notifyWaitingEscalationNode(session.executionNodeId, session.ownerPrincipalId);
    }
  }
  return decorateNativeResult(result);
}

async function updateNativeSessionLinks(
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit,
): Promise<NativeSessionLinksUpdateResult> {
  authorizeNativeCaller(actingPrincipal);
  const params = objectParams(value);
  const unknown = Object.keys(params).find((key) => !UPDATE_KEYS.has(key));
  if (unknown) throw new GatewayMethodError('INVALID_PARAMS', `Unknown parameter ${unknown}`);
  const { sessionId } = params;
  if (!isNativeSessionId(sessionId))
    throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a lowercase session UUID');
  if (params.executionNodeId !== undefined && typeof params.executionNodeId !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a string');
  const node = params.executionNodeId ?? 'local';
  const owner = nativeRouteOwner(actingPrincipal, node);
  let record = sessionLinks().store.get({ executionNodeId: node, sessionId });
  if (!record) {
    // The owner-scoped read proves ownership and refuses worker-managed sessions.
    const inspected = (await nativeSessionRoute(
      Methods.NATIVE_SESSION_READ,
      { sessionId, executionNodeId: node, limit: 1 },
      actingPrincipal,
      emit,
    )) as NativeSessionReadResult;
    record = ensureSessionLinksRecord(inspected.session);
  }
  if (record.ownerPrincipalId !== owner)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Session links belong to another principal scope',
    );
  const applied = applyNativeSessionLinksUpdate(record, params, new Date().toISOString());
  if (!applied.ok) throw new GatewayMethodError('INVALID_PARAMS', applied.error);
  saveSessionLinks({ ...record, ...applied.value, updatedAt: new Date().toISOString() });
  publishNativeSessionChange(node, owner);
  return {
    sessionId,
    executionNodeId: node,
    ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
    workLinks: applied.value.workLinks,
  };
}

const EXISTING_FROM_PREFIX_RE = /^\s*\[from:/iu;
const LEADING_SLASH_RE = /^\s*\//u;

export function prepareNativeSendWithSender(value: unknown, actingPrincipal: Principal): unknown {
  const { params, claim } = takeClaim(value);
  if (!claim) return params;
  const { verified } = verifySessionClaim(actingPrincipal, claim);
  const rest = params as Record<string, unknown>;
  if (
    verified &&
    rest.delivery !== 'steer' &&
    typeof rest.text === 'string' &&
    !EXISTING_FROM_PREFIX_RE.test(rest.text) &&
    !LEADING_SLASH_RE.test(rest.text)
  ) {
    const senderRecord = sessionLinks().store.get(claim);
    const label = senderRecord?.title?.trim() || claim.sessionId.slice(0, 8);
    return { ...rest, text: `[from: ${label}] ${rest.text}` };
  }
  return params;
}

export async function nativeSessionLinksRoute(
  method: string,
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit = () => {},
): Promise<unknown> {
  if (method === Methods.NATIVE_SESSION_LINKS_UPDATE)
    return updateNativeSessionLinks(value, actingPrincipal, emit);
  if (method === Methods.NATIVE_SESSION_CREATE || method === Methods.NATIVE_SESSION_ENSURE)
    return launchWithLinks(method, value, actingPrincipal, emit);
  const forwarded =
    method === Methods.NATIVE_SESSION_SEND
      ? prepareNativeSendWithSender(value, actingPrincipal)
      : value;
  const result = await nativeSessionRoute(method, forwarded, actingPrincipal, emit);
  const params = forwarded as { sessionId?: unknown; executionNodeId?: unknown; text?: unknown };
  if (method === Methods.NATIVE_SESSION_SEND && typeof params.sessionId === 'string') {
    // The send succeeded under this owner, so only that owner's record takes the snippet.
    const node = typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local';
    const ref = { executionNodeId: node, sessionId: params.sessionId };
    noteOpeningPrompt(ref, nativeRouteOwner(actingPrincipal, node), params.text);
  }
  const renamed = (result as { session?: NativeSessionInfo }).session;
  if (method === Methods.NATIVE_SESSION_RENAME && renamed) noteSessionTitle(renamed);
  const decorated = decorateNativeResult(result);
  if (method === Methods.NATIVE_SESSION_CLOSE) noteClosedChatSession(decorated);
  return decorated;
}

/** A confirmed standalone chat close, from any route that closes one, records its spend. */
export function noteClosedChatSession(result: unknown): void {
  const closed = (result as { session?: NativeSessionInfo } | undefined)?.session;
  if (closed) noteNativeSessionAnalytics(async () => decorateNativeSession(closed), 'chat');
}
