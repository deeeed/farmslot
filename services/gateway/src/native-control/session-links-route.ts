// ADR-079 wrapper around the native session route: parent validation and link capture on launch,
// link projection on results, and the principal-scoped `native.session.links.update` method.
import {
  applyNativeSessionLinksUpdate,
  isNativeSessionId,
  Methods,
  type NativeSessionHierarchy,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateResult,
  type NativeSessionListResult,
  normalizeNativeSessionHierarchy,
  normalizeNativeSessionWorkLinks,
  type Principal,
} from '@farmslot/protocol';

import './session-drop-changes.js';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller, nativeSessionRoute } from '../methods/native-session.js';
import { publishNativeSessionChange } from '../resources/native-session-changes.js';
import { noteNativeSessionAnalytics } from '../runs/analytics-session.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import {
  noteLeadDrivenInput,
  noteLeadDrivenSteer,
  resolveRunTarget,
} from './lead-driven-worker.js';
import { ownedSessionRecord } from './owned-session-record.js';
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
import { withVisibleLinks } from './session-links-projection.js';
import type { SessionRef } from './session-links-store.js';
import {
  failedReportOutcome,
  reportOutcomeOf,
  resolveParentSend,
  saveParentReport,
  sentByParent,
} from './session-parent-send.js';
import { withSessionProjects } from './session-projects.js';
import {
  noteChildSessionClosed,
  noteChildSessionInput,
  noteChildSessionReport,
  noteChildSessionSteered,
  notifyWaitingEscalationNode,
} from './waiting-escalation.js';

type Emit = (event: string, payload: unknown) => void;
const UPDATE_KEYS = new Set(['sessionId', 'executionNodeId', 'add', 'remove']);

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Expected native session parameters');
  return value as Record<string, unknown>;
}

/** Refuses a run whose lead is unknown or belongs to another principal (ADR-088). */
export async function assertRunLead(value: unknown, principal: Principal): Promise<void> {
  if (!value || typeof value !== 'object' || !('parentSession' in value)) return;
  const lead = value.parentSession;
  if (lead === undefined) return;
  if (!lead || typeof lead !== 'object')
    throw new GatewayMethodError('INVALID_PARAMS', 'parentSession must name a session');
  const { executionNodeId = 'local', sessionId } = lead as Record<string, unknown>;
  if (!isNativeSessionId(sessionId) || typeof executionNodeId !== 'string')
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'parentSession needs a lowercase session UUID and an execution node',
    );
  await assertParent(
    { parentSessionId: sessionId, parentExecutionNodeId: executionNodeId },
    principal,
  );
}

async function assertParent(
  hierarchy: NativeSessionHierarchy,
  principal: Principal,
  emit: Emit = () => {},
  childSessionId?: unknown,
): Promise<void> {
  await assertParentInScope(
    hierarchy,
    (node) => nativeRouteOwner(principal, node),
    async (node) =>
      (
        (await nativeSessionRoute(
          Methods.NATIVE_SESSION_LIST,
          { executionNodeId: node },
          principal,
          emit,
        )) as NativeSessionListResult
      ).sessions,
    childSessionId,
  );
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
  if (hierarchy.value) await assertParent(hierarchy.value, actingPrincipal, emit, params.sessionId);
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
      const created =
        method === Methods.NATIVE_SESSION_CREATE && params.resumeSessionId === undefined;
      await noteChildSessionInput(
        { executionNodeId: session.executionNodeId, sessionId: session.id },
        { launched: created ? {} : session },
      );
      notifyWaitingEscalationNode(session.executionNodeId, session.ownerPrincipalId);
    }
  }
  return withSessionProjects(decorateNativeResult(result), actingPrincipal);
}

async function updateNativeSessionLinks(
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit,
): Promise<NativeSessionLinksUpdateResult> {
  const params = objectParams(value);
  const unknown = Object.keys(params).find((key) => !UPDATE_KEYS.has(key));
  if (unknown) throw new GatewayMethodError('INVALID_PARAMS', `Unknown parameter ${unknown}`);
  const { sessionId } = params;
  if (!isNativeSessionId(sessionId))
    throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a lowercase session UUID');
  if (params.executionNodeId !== undefined && typeof params.executionNodeId !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a string');
  const node = params.executionNodeId ?? 'local';
  const ref = { executionNodeId: node, sessionId };
  const owner = await ownedSessionRecord(ref, actingPrincipal, emit);
  const record = sessionLinks().store.get(ref)!;
  const applied = applyNativeSessionLinksUpdate(record, params, new Date().toISOString());
  if (!applied.ok) throw new GatewayMethodError('INVALID_PARAMS', applied.error);
  saveSessionLinks({ ...record, ...applied.value, updatedAt: new Date().toISOString() });
  publishNativeSessionChange(node, owner);
  return {
    sessionId,
    executionNodeId: node,
    ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
    workLinks: withVisibleLinks({ ...record, ...applied.value }),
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

/** Turn state of a lead-driven run, for input to its pinned worker from any client. */
function noteWorkerInput(params: Record<string, unknown>, principal: Principal): () => void {
  const { worker, sessionId } = params;
  if (!worker || typeof sessionId !== 'string') return () => {};
  const { claim } = takeClaim(params);
  const sender = claim && verifySessionClaim(principal, claim).verified ? claim : undefined;
  const title = sender && sessionLinks().store.get(sender)?.title?.trim();
  return noteLeadDrivenInput(
    {
      executionNodeId:
        typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local',
      sessionId,
    },
    {
      speaker: sender ? title || sender.sessionId.slice(0, 8) : principal.subject.displayName,
      ...(sender ? { sessionId: sender.sessionId } : {}),
    },
  );
}

function noteConfirmedSteer(ref: SessionRef, result: unknown): void {
  if (!result || typeof result !== 'object' || !('steered' in result) || !result.steered) return;
  noteChildSessionSteered(ref);
  if ('commandId' in result && typeof result.commandId === 'string')
    noteLeadDrivenSteer(ref, result.commandId);
}

async function respondWithLinks(
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit,
): Promise<unknown> {
  const undoInput = noteWorkerInput(objectParams(value), actingPrincipal);
  try {
    return await nativeSessionRoute(
      Methods.NATIVE_SESSION_RESPOND,
      takeClaim(value).params,
      actingPrincipal,
      emit,
    );
  } catch (error) {
    undoInput();
    throw error;
  }
}

async function sendWithLinks(
  value: unknown,
  actingPrincipal: Principal,
  emit: Emit,
): Promise<unknown> {
  const { params: addressed, target } = resolveParentSend(value, actingPrincipal);
  const { claim } = takeClaim(addressed);
  const forwarded = prepareNativeSendWithSender(addressed, actingPrincipal);
  const params = forwarded as { sessionId?: unknown; executionNodeId?: unknown; text?: unknown };
  const node = typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local';
  const ref = typeof params.sessionId === 'string' && {
    executionNodeId: node,
    sessionId: params.sessionId,
  };
  const reported = claim && (await saveParentReport(claim, objectParams(forwarded)));
  let undoInput = () => {};
  let undoAsked = () => {};
  let result: unknown;
  try {
    if (
      ref &&
      sessionLinks().store.get(ref)?.ownerPrincipalId === nativeRouteOwner(actingPrincipal, node)
    )
      undoAsked = await noteChildSessionInput(ref, {
        asked: sentByParent(ref, claim, actingPrincipal),
      });
    // After the turn before it is settled, whose message names that turn's own speaker.
    undoInput = noteWorkerInput(objectParams(addressed), actingPrincipal);
    result = await nativeSessionRoute(
      Methods.NATIVE_SESSION_SEND,
      forwarded,
      actingPrincipal,
      emit,
    );
  } catch (error) {
    undoInput();
    if (failedReportOutcome(error) === 'refused') undoAsked();
    reported?.(failedReportOutcome(error));
    if (claim) noteChildSessionReport(claim);
    throw error;
  }
  if (reportOutcomeOf(result) === 'refused') {
    undoInput();
    undoAsked();
  } else if (ref) noteConfirmedSteer(ref, result);
  reported?.(reportOutcomeOf(result));
  // The send succeeded under this owner, so only that owner's record takes the snippet.
  if (ref) noteOpeningPrompt(ref, nativeRouteOwner(actingPrincipal, node), params.text);
  return target && result && typeof result === 'object' ? { ...result, target } : result;
}

export async function nativeSessionLinksRoute(
  method: string,
  addressed: unknown,
  actingPrincipal: Principal,
  emit: Emit = () => {},
): Promise<unknown> {
  const value = resolveRunTarget(method, addressed);
  if (method === Methods.NATIVE_SESSION_LINKS_UPDATE)
    return updateNativeSessionLinks(value, actingPrincipal, emit);
  if (method === Methods.NATIVE_SESSION_CREATE || method === Methods.NATIVE_SESSION_ENSURE)
    return launchWithLinks(method, value, actingPrincipal, emit);
  if (method === Methods.NATIVE_SESSION_SEND) return sendWithLinks(value, actingPrincipal, emit);
  if (method === Methods.NATIVE_SESSION_RESPOND)
    return respondWithLinks(value, actingPrincipal, emit);
  const result = await nativeSessionRoute(method, value, actingPrincipal, emit);
  const renamed = (result as { session?: NativeSessionInfo }).session;
  if (method === Methods.NATIVE_SESSION_RENAME && renamed) noteSessionTitle(renamed);
  const decorated = decorateNativeResult(result);
  if (method === Methods.NATIVE_SESSION_CLOSE) noteClosedChatSession(decorated);
  return withSessionProjects(decorated, actingPrincipal);
}

/** A confirmed standalone chat close, from any route that closes one, records its spend and its parent's moot notices. */
export function noteClosedChatSession(result: unknown): void {
  const closed = (result as { session?: NativeSessionInfo } | undefined)?.session;
  if (!closed) return;
  noteNativeSessionAnalytics(async () => decorateNativeSession(closed), 'chat');
  noteChildSessionClosed({ executionNodeId: closed.executionNodeId, sessionId: closed.id });
}
