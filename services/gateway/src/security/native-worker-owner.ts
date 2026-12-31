import { isTerminalRunStatus, type Run } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { isAdminPrincipal } from './authorization.js';
import { readCredentialStoreSnapshot } from './credential-store.js';
import {
  isGenerationZeroPrincipal,
  nativeOwnerAssignedMachines,
  requireGenerationZeroOwner,
} from './native-node.js';
import {
  configuredLocalNativeOwner,
  defaultLocalNativeOwner,
  localNativeOwner,
  type NativeOwnerPolicyContext,
  type NativeOwnerPosture,
  ownsLocalNativeProfile,
  resolveNativeOwnerPolicy,
  resolveNativeOwnerPosture,
} from './native-owner.js';
import { currentSessionOriginator, currentSessionPrincipal } from './work-originator.js';

export {
  configuredLocalNativeOwner,
  type NativeOwnerPolicyContext,
  type NativeOwnerPosture,
  resolveNativeOwnerPosture,
};

function nativeControlOwner(expectedOwner?: string): string | undefined {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal') return expectedOwner;
  return originator.principalId;
}

export function isAdminSupervisor(): boolean {
  const principal = currentSessionPrincipal();
  // Supervision authorizes the caller without adopting the runner's identity.
  return principal?.subject.type === 'person' && isAdminPrincipal(principal);
}

export function requireNativeProfileOwner(
  principalId: string | undefined,
  context?: NativeOwnerPolicyContext,
): string {
  const { env, principals, isActivated } = resolveNativeOwnerPolicy(context);
  const configured =
    configuredLocalNativeOwner(env) ??
    defaultLocalNativeOwner(principals, isActivated, env, context);
  if (!configured) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native execution requires this principal to own the configured native runner profile ' +
        '(FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID is not configured and no single-person default owner applies)',
      {
        userAction:
          'Set FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID to the principal that owns the local native runner profile and restart the gateway.',
      },
    );
  }
  if (!principalId) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native execution requires this principal to own the configured native runner profile: ' +
        `no authenticated principal matches configured native runner owner '${configured}'`,
      {
        userAction: `Authenticate as principal '${configured}' and retry.`,
      },
    );
  }
  if (principalId === configured || ownsLocalNativeProfile(principalId, context)) {
    return requireGenerationZeroOwner(principalId, principals);
  }
  if (
    resolveNativeOwnerPosture(env) === 'single-operator-local' &&
    !isGenerationZeroPrincipal(principals, principalId) &&
    principals.some(
      (principal) => principal.id === principalId && principal.subject.type === 'person',
    )
  ) {
    return requireGenerationZeroOwner(principalId, principals);
  }
  throw new GatewayMethodError(
    'AUTH_FORBIDDEN',
    'Native execution requires this principal to own the configured native runner profile: ' +
      `current principal '${principalId}' does not match configured native runner owner '${configured}'`,
    {
      userAction:
        `Authenticate as '${configured}', set FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID='${principalId}', ` +
        'or on an explicitly loopback-bound single-operator gateway set FARMSLOT_NATIVE_OWNER_POSTURE=single-operator-local.',
    },
  );
}

/** Network requests use their authenticated principal; internal continuations need stored ownership. */
export function resolveNativeWorkerOwner(expectedOwner?: string): string {
  // Supervision checks the stored owner, never the supervising caller.
  if (expectedOwner && isAdminSupervisor()) return requireGenerationZeroOwner(expectedOwner);
  const owner = nativeControlOwner(expectedOwner);
  if (expectedOwner && owner !== expectedOwner)
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native worker belongs to another principal');
  return requireNativeProfileOwner(owner);
}

/** Workspace workers may belong to an issued remote-node owner without owning the local profile. */
export function resolveReviewWorkspaceOwner(expectedOwner?: string): string {
  if (expectedOwner && isAdminSupervisor()) return requireGenerationZeroOwner(expectedOwner);
  const owner = nativeControlOwner(expectedOwner);
  if (!owner || (expectedOwner && owner !== expectedOwner)) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Workspace review belongs to another principal');
  }
  requireGenerationZeroOwner(owner);
  if (ownsLocalNativeProfile(owner)) return owner;
  if (!nativeOwnerAssignedMachines(readCredentialStoreSnapshot().principals, owner).size) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Workspace review requires an owned execution node',
    );
  }
  return owner;
}

export interface StaticReviewOwner {
  ownerId: string;
  /** Present only when an admin person delegated authorship to the native owner. */
  requester?: { principalId: string; principalGeneration?: number };
}

/**
 * `live` marks a request an authenticated admin is making now; a queued
 * delegated row replays the owner it recorded. Anything else never delegates.
 */
export type StaticReviewDelegation = 'live' | { ownerId: string };

function sessionRequester(): StaticReviewOwner['requester'] {
  const originator = currentSessionOriginator();
  return originator.kind === 'principal'
    ? {
        principalId: originator.principalId,
        ...(originator.principalGeneration
          ? { principalGeneration: originator.principalGeneration }
          : {}),
      }
    : undefined;
}

/**
 * The owner of a new static review. An admin person whose own resolution is
 * refused may delegate authorship: the review runs and publishes as the
 * configured native owner, and the person is recorded only as its requester.
 */
export function resolveStaticReviewOwner(delegation?: StaticReviewDelegation): StaticReviewOwner {
  if (delegation && delegation !== 'live') {
    if (!isAdminSupervisor())
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Delegated static review requires its requester to remain an admin person',
      );
    return {
      ownerId: resolveReviewWorkspaceOwner(delegation.ownerId),
      requester: sessionRequester(),
    };
  }
  try {
    return { ownerId: resolveReviewWorkspaceOwner() };
  } catch (error) {
    const configured = localNativeOwner();
    if (
      delegation !== 'live' ||
      !configured ||
      !isAdminSupervisor() ||
      !(error instanceof GatewayMethodError)
    )
      throw error;
    return { ownerId: resolveReviewWorkspaceOwner(configured), requester: sessionRequester() };
  }
}

/**
 * The owner a new run inherits from its parent. A finished run of a retired
 * principal is history, not current ownership, so the new run resolves its own
 * owner. Live parents and reused ids (no longer listed as retired) keep the
 * parent's owner and its guards.
 */
export function inheritableParentOwner(
  parent: Pick<Run, 'status' | 'nativeOwnerPrincipalId'> | undefined,
): string | undefined {
  const owner = parent?.nativeOwnerPrincipalId;
  if (!owner || !isTerminalRunStatus(parent.status)) return owner;
  return readCredentialStoreSnapshot().retiredPrincipalIds?.includes(owner) ? undefined : owner;
}

/** For what only the run's own principal may do: an admin's supervision does not reach it. */
export function assertOwnNativeRun(run: Parameters<typeof assertNativeRunOwner>[0]): void {
  assertNativeRunOwner(run);
  if (nativeControlOwner(run.nativeOwnerPrincipalId) !== run.nativeOwnerPrincipalId)
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'This run belongs to another principal');
}

export function assertNativeRunOwner(
  run: Pick<Run, 'transport' | 'nativeOwnerPrincipalId' | 'agentContexts'> &
    Pick<Partial<Run>, 'reviewWorkspaceTarget'>,
): void {
  const nativeContexts = run.agentContexts?.filter((context) => context.nativeSession) ?? [];
  if (run.transport !== 'native' && !run.nativeOwnerPrincipalId) {
    for (const context of nativeContexts) {
      if (context.role !== 'review' || context.nativeSessionOwner)
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Only independent reviewers may use native sessions on this worker transport',
        );
      resolveReviewWorkspaceOwner(context.nativeSession!.ownerPrincipalId);
    }
    return;
  }
  if (!run.nativeOwnerPrincipalId)
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native run has no recorded profile owner');
  const owner = run.reviewWorkspaceTarget
    ? resolveReviewWorkspaceOwner(run.nativeOwnerPrincipalId)
    : resolveNativeWorkerOwner(run.nativeOwnerPrincipalId);
  if (nativeContexts.some((context) => context.nativeSession!.ownerPrincipalId !== owner))
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native context ownership does not match its run',
    );
}
