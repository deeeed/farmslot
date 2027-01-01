import {
  Events,
  type GatewayWorkspaceAccess,
  Methods,
  type Principal,
  type Role,
  type SafetyTier,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { ClientState } from '../server/client-state.js';

import type { GatewayAuthRuntime, GatewayAuthSession } from './auth.js';
import { AUTHORIZATION_METHOD_CLASSIFICATION } from './authorization-classification.generated.js';
import { activeAdminCredentialCount } from './credential-store.js';
import { hasNativeWorkspaceAccess } from './native-owner.js';
import { generationMismatchMessage } from './principal-resolver.js';
import {
  type PrincipalOwner,
  principalOwnerGeneration,
  replacedWorkOriginator,
  resolveWorkOriginator,
  type WorkOriginator,
} from './work-originator.js';

const IDENTITY_MANAGEMENT_METHODS = new Set([
  'principal.create',
  'principal.reuseRetiredId',
  'principal.bindNativeOwner',
  'principal.list',
  'principal.grant',
  'principal.revokeRole',
  'principal.retire',
  'credential.issue',
  'credential.list',
  'credential.revoke',
]);

export function authorizeGatewayMethod(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  method: string,
): Principal {
  return authorizeGatewayIngress(runtime, session, { kind: 'method', method });
}

export function authorizeGatewayHttp(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  resource: GatewayHttpResource,
): Principal {
  return authorizeGatewayIngress(runtime, session, { kind: 'http', resource });
}

export type GatewayHttpResource =
  | 'file'
  | 'run-artifact'
  | 'run-bundle-import'
  | 'metrics'
  | 'voice-transcribe'
  | 'clip'
  | 'native-workspace-file';

type GatewayIngressRequest =
  | { kind: 'method'; method: string }
  | { kind: 'http'; resource: GatewayHttpResource }
  | { kind: 'node-frame' };

function authorizeHttpIngress(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  resource: GatewayHttpResource,
  principal: Principal,
): Principal {
  if (isAdminPrincipal(principal)) return principal;
  if (resource === 'run-artifact' && hasRole(principal, 'operator')) return principal;
  const hasNative =
    principal.subject.type !== 'node' &&
    hasNativeWorkspaceAccess(principal, runtime.store.snapshot().principals);
  if (
    resource === 'voice-transcribe' &&
    (hasNative || (principal.subject.type !== 'node' && hasRole(principal, 'operator')))
  ) {
    return principal;
  }
  if (resource === 'native-workspace-file' && hasNative) return principal;
  throw denial(runtime, session, `HTTP ${resource} access`, principal);
}

function authorizeGatewayIngress(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  request: GatewayIngressRequest,
): Principal {
  const resolution = runtime.resolver.resolveSessionPrincipal(session);
  if (!resolution.ok) {
    const target = request.kind === 'method' ? request.method : request.kind;
    throw new GatewayMethodError('AUTH_REQUIRED', `Denied: ${target} requires authentication.`, {
      userAction: 'authenticate with an active credential and retry',
    });
  }
  const principal = resolution.principal;
  if (request.kind === 'node-frame') {
    if (principal.subject.type === 'node') return principal;
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Node-subject credential required.', {
      userAction: 'issue a node credential and reconnect',
    });
  }
  if (request.kind === 'http') {
    return authorizeHttpIngress(runtime, session, request.resource, principal);
  }
  const { method } = request;
  if (principal.subject.type === 'node') {
    if (NODE_METHODS.has(method)) return principal;
    throw denial(
      runtime,
      session,
      method,
      principal,
      'node-subject credentials may use only the node surface',
    );
  }
  if (hasRole(principal, 'admin')) return principal;
  if (
    IDENTITY_MANAGEMENT_METHODS.has(method) &&
    runtime.store.isActivated() &&
    activeAdminCredentialCount(runtime.store.snapshot()) === 0
  ) {
    throw noActiveAdminDenial(session, runtime, principal);
  }
  const classification = classificationFor(method);
  // A client may submit only bounded aggregates; the route binds them to this principal.
  if (classification?.classification === 'authenticated-client') return principal;
  if (
    classification?.classification === 'native-owner' &&
    hasNativeWorkspaceAccess(principal, runtime.store.snapshot().principals)
  )
    return principal;
  if (hasRole(principal, 'operator') && classification?.classification === 'operator') {
    return principal;
  }
  if (
    classification?.classification === 'member' &&
    (hasRole(principal, 'member') || hasRole(principal, 'operator'))
  )
    return principal;
  throw denial(runtime, session, method, principal, classification?.reason);
}

function noActiveAdminDenial(
  session: GatewayAuthSession,
  runtime: GatewayAuthRuntime,
  principal: Principal,
): GatewayMethodError {
  const credentialName =
    session.authentication?.kind === 'credential'
      ? runtime.store.findCredential(session.authentication.credentialId)?.displayName
      : undefined;
  const roles =
    principal.roles.length > 0
      ? principal.roles.map((binding) => `${binding.role}, ${binding.scope.kind}`).join('; ')
      : 'no roles';
  return new GatewayMethodError(
    'AUTH_FORBIDDEN',
    'This gateway has no active admin credential, so nothing can be issued or revoked over RPC. ' +
      `Your ${credentialName ? `credential '${credentialName}' ` : ''}authenticates as principal '${principal.subject.displayName}' (${roles}).`,
    {
      userAction:
        'stop every gateway in this identity domain, then run\n' +
        '  farmslot credential issue --principal owner --role admin --scope global --offline\n' +
        'and start them again.',
    },
  );
}

export function requireNodeSubjectSession(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): Principal {
  return authorizeGatewayIngress(runtime, session, { kind: 'node-frame' });
}

export function isNodeSubjectSession(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): boolean {
  try {
    authorizeGatewayIngress(runtime, session, { kind: 'node-frame' });
    return true;
  } catch (error) {
    if (error instanceof GatewayMethodError) return false;
    throw error;
  }
}

/** Authentication tells clients which workspace they may bootstrap. */
export function gatewayWorkspaceAccess(
  principal: Principal | undefined,
  principals: readonly Principal[],
): GatewayWorkspaceAccess {
  if (!principal || principal.subject.type === 'node') return 'none';
  if (hasRole(principal, 'admin') || hasRole(principal, 'operator')) return 'farm';
  if (isMemberPrincipal(principal)) return 'member';
  return hasNativeWorkspaceAccess(principal, principals) ? 'native' : 'none';
}

/** A person whose board and requests are filtered by their own GitHub access (ADR-084). */
export function isMemberPrincipal(principal: Principal): boolean {
  return (
    principal.subject.type === 'person' &&
    hasRole(principal, 'member') &&
    !isAdminPrincipal(principal)
  );
}

export function isAdminPrincipal(principal: Principal): boolean {
  return principal.subject.type !== 'node' && hasRole(principal, 'admin');
}

export function authorizeStoredRunEffect(
  principal: Principal | null,
  itemLabel: string,
  effectiveSafetyTier: SafetyTier | undefined,
  replacedPrincipalId?: string,
): Principal {
  if (principal && isAdminPrincipal(principal)) return principal;
  const authority = principal
    ? `principal '${principal.subject.displayName}' (${principal.id}) no longer has admin/global authority`
    : replacedPrincipalId
      ? generationMismatchMessage(
          replacedPrincipalId,
          'queue the work again as the current identity',
        )
      : 'its stored originator cannot be resolved';
  throw new GatewayMethodError(
    'AUTH_FORBIDDEN',
    `Denied queued item '${itemLabel}' at fire time: ${authority}; ` +
      `the resolved effect is run.create at safety tier '${effectiveSafetyTier ?? 'runner-default'}'.`,
    {
      userAction:
        'edit or requeue the item from a current admin session so its authority is explicit',
    },
  );
}

/** Fire-time authority of a queued item's stored originator, naming a replaced identity. */
export function authorizeQueuedOriginator(
  runtime: GatewayAuthRuntime,
  originator: WorkOriginator | undefined,
  itemLabel: string,
  effectiveSafetyTier: SafetyTier | undefined,
): Principal {
  return authorizeStoredRunEffect(
    resolveWorkOriginator(runtime, originator),
    itemLabel,
    effectiveSafetyTier,
    replacedWorkOriginator(runtime, originator),
  );
}

/**
 * Whether a stored PR automation owner still holds admin authority as the
 * identity generation that wrote it. Callers acting for a stored record pass
 * its generation; otherwise the session's own generation applies to its id.
 */
export function ownerAdminAuthority(
  runtime: GatewayAuthRuntime,
): (ownerId: string, generation?: number) => boolean {
  return (ownerId, generation = principalOwnerGeneration(ownerId)) => {
    const resolution = runtime.resolver.resolvePrincipalId(ownerId, generation);
    return resolution.ok && isAdminPrincipal(resolution.principal);
  };
}

/** What a machine may ask with its own credential: to connect, and to leave for good. */
const NODE_METHODS: ReadonlySet<string> = new Set(['node.connect', Methods.NODE_ENROLLMENT_LEAVE]);

const PERSONAL_EVENTS: ReadonlySet<string> = new Set([
  Events.OPERATOR_PREFS_UPDATED,
  Events.OPERATOR_PINS_UPDATED,
  Events.OPERATOR_QUICK_ASKS_UPDATED,
  Events.MEMBER_WORKSPACE_UPDATED,
  Events.NATIVE_SESSION_QUOTA_STOPPED,
]);

export function canReceiveBroadcast(
  runtime: GatewayAuthRuntime,
  state: ClientState,
  event: string,
  owner?: PrincipalOwner,
): boolean {
  const resolution = runtime.resolver.resolveSessionPrincipal(state);
  if (!resolution.ok) return false;
  const principal = resolution.principal;
  if (
    owner &&
    !(
      principal.id === owner.ownerId &&
      (owner.ownerGeneration === undefined || (principal.generation ?? 0) === owner.ownerGeneration)
    )
  )
    return false;
  // Personal state belongs to one exact identity; an administrator's role adds no access to it.
  if (PERSONAL_EVENTS.has(event))
    return owner?.ownerGeneration !== undefined && principal.subject.type !== 'node';
  if (isAdminPrincipal(principal)) return true;
  if (!hasRole(principal, 'operator')) return false;
  return /^(?:run\.|queue\.|backlog\.|workGraph\.|node\.health|fleet\.node|file\.transfer)/u.test(
    event,
  );
}

function denial(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  method: string,
  principal: Principal,
  reason?: string,
): GatewayMethodError {
  const displayName = principal.subject.displayName;
  const roles =
    principal.roles.length > 0
      ? principal.roles.map((binding) => `${binding.role}, ${binding.scope.kind}`).join('; ')
      : 'no roles';
  const credentialName =
    session.authentication?.kind === 'credential'
      ? runtime.store.findCredential(session.authentication.credentialId)?.displayName
      : undefined;
  if (reason) {
    return new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Denied: ${method} is not available to your authority on this gateway. ` +
        `It is not on the proven-conformant allowlist: ${reason}. ` +
        `Your ${credentialName ? `credential '${credentialName}' ` : ''}authenticates as principal '${displayName}' (${roles}).`,
      { userAction: 'ask the gateway owner to run it' },
    );
  }
  return new GatewayMethodError(
    'AUTH_FORBIDDEN',
    `Denied: ${method} requires the admin role on this gateway. ` +
      `Your ${credentialName ? `credential '${credentialName}' ` : ''}authenticates as principal '${displayName}' (${roles}).`,
    {
      userAction: `ask the gateway owner to run it, or grant admin with: farmslot principal grant ${principal.id} --role admin --scope global`,
    },
  );
}

interface MethodClassification {
  classification:
    | 'admin'
    | 'operator'
    | 'member'
    | 'node-subject'
    | 'native-owner'
    | 'authenticated-client';
  reason?: string;
}

function classificationFor(method: string): MethodClassification | undefined {
  return (AUTHORIZATION_METHOD_CLASSIFICATION as Record<string, MethodClassification>)[method];
}

function hasRole(principal: Principal, role: Role): boolean {
  return principal.roles.some(
    (binding) => binding.role === role && binding.scope.kind === 'global',
  );
}
