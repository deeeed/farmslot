// types.ts — Shared dispatch context and authorization helpers for gateway RPC route modules

import { type EventFrame, Methods, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import type { SourceMutationCaller } from '../../methods/sources.js';
import { nativeConversations } from '../../resources/native-conversations.js';
import type { PrincipalGenerationLookup } from '../../runtime-capabilities/shared-devices/authority.js';
import type { GatewayAuthRuntime } from '../../security/auth.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';
import {
  authorizeEvidenceAttestation,
  authorizePublicationAdoption,
  authorizeVisualClaimReview,
} from '../../security/evidence-attestation.js';
import { currentSessionOriginator } from '../../security/work-originator.js';
import type { ClientState } from '../client-state.js';
import type { EventEmitter } from '../event-frame.js';
import type { RouteRunMethodContext } from '../run-route.js';

export interface RouteMethodContext {
  state: ClientState;
  emit: EventEmitter;
  authRuntime: GatewayAuthRuntime;
  isActiveClient: (state: ClientState) => boolean;
  /** An owner limits delivery to the connections of that exact principal generation. */
  broadcast: (frame: EventFrame, ownerId?: string, ownerGeneration?: number) => void;
  nextEventSeq: () => number;
}

export interface DomainRouteContext extends RouteMethodContext {
  method: string;
  rawParams: unknown;
  authorizeInteractiveCommand: () => void;
}

/** The authorized caller, for routes that act as it (for example on its native sessions). */
export function routePrincipal(ctx: DomainRouteContext): Principal {
  return authorizeGatewayMethod(ctx.authRuntime, ctx.state, ctx.method);
}

export function generationLookup(runtime: GatewayAuthRuntime): PrincipalGenerationLookup {
  return (principalId) => {
    const stored = runtime.store.findPrincipal(principalId);
    if (stored) return stored.generation ?? 0;
    // Solo mode has no stored identities, only the local admin.
    const solo = runtime.resolver.resolvePrincipalId(principalId);
    return solo.ok ? (solo.principal.generation ?? 0) : null;
  };
}

export type DomainRouteHandler = (p: unknown, ctx: DomainRouteContext) => unknown;

export type DomainRouteTable = Readonly<Record<string, DomainRouteHandler>>;

export type RouteDispatchResult = { handled: true; value: unknown } | { handled: false };

export const UNHANDLED_ROUTE: RouteDispatchResult = { handled: false };

export function sourceRpcCaller(
  runtime: GatewayAuthRuntime,
  state: ClientState,
  method: string,
): SourceMutationCaller {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new GatewayMethodError(
      'AUTH_REQUIRED',
      'Source mutations require an authenticated actor',
    );
  return {
    principalId: originator.principalId,
    authorize: () => {
      const current = authorizeGatewayMethod(runtime, state, method);
      if (current.id !== originator.principalId)
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Source request authority changed');
    },
  };
}

export function authorizeSourceSelectionsIfPresent(
  method: string,
  p: unknown,
  authRuntime: GatewayAuthRuntime,
  state: ClientState,
): void {
  if (
    [Methods.DISPATCH_PREVIEW, Methods.DISPATCH_QUEUE_ADD, Methods.DISPATCH_QUEUE_UPDATE].includes(
      method as typeof Methods.DISPATCH_PREVIEW,
    ) &&
    p &&
    typeof p === 'object' &&
    'sourceSelections' in p &&
    Array.isArray(p.sourceSelections) &&
    p.sourceSelections.length
  ) {
    sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize();
  }
}

export function createAttestationSession(state: ClientState): ClientState {
  return {
    ...state,
    ...(state.authentication ? { authentication: { ...state.authentication } } : {}),
  };
}

export function createAuthorizeInteractiveCommand(
  method: string,
  context: RouteMethodContext,
  attestationSession: ClientState,
): () => void {
  const { authRuntime, isActiveClient, state } = context;
  return () => {
    if (
      !isActiveClient(state) ||
      state.clientKind !== attestationSession.clientKind ||
      JSON.stringify(state.authentication) !== JSON.stringify(attestationSession.authentication)
    )
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'The command connection changed');
    authorizeGatewayMethod(authRuntime, attestationSession, method);
  };
}

export function createRunRouteContext(
  context: RouteMethodContext,
  attestationSession: ClientState,
): RouteRunMethodContext {
  const { authRuntime, broadcast, emit, isActiveClient, state } = context;
  return {
    authorizeReviewBudgetExtension: () =>
      authorizeGatewayMethod(authRuntime, attestationSession, Methods.RUN_EXTEND_REVIEW_BUDGET),
    authorizeTraceRecord: (traceMethod) =>
      authorizeGatewayMethod(authRuntime, attestationSession, traceMethod),
    broadcast,
    emit,
    callerConnected: () => isActiveClient(state),
    authorizeEvidenceAttestation: (action) =>
      authorizeEvidenceAttestation(authRuntime, attestationSession, action),
    authorizePublicationAdoption: () =>
      authorizePublicationAdoption(authRuntime, attestationSession),
    authorizeVisualClaimReview: (kind, policy) =>
      authorizeVisualClaimReview(authRuntime, attestationSession, kind, policy),
    authorizeSourceSelections: () =>
      sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize(),
  };
}

export function unsubscribeNativeConversation(state: ClientState, p: unknown): { ok: true } {
  if (
    !p ||
    typeof p !== 'object' ||
    !('subscriptionId' in p) ||
    typeof p.subscriptionId !== 'string' ||
    Object.keys(p).some((key) => key !== 'subscriptionId')
  )
    throw new GatewayMethodError('INVALID_PARAMS', 'Conversation subscription id required');
  nativeConversations.unsubscribe(state, p.subscriptionId);
  return { ok: true };
}
