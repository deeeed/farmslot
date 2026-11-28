import type { Principal } from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { GatewayMethodError } from '../core/method-error.js';

import { readCredentialStoreSnapshot } from './credential-store.js';
import {
  isGenerationZeroPrincipal,
  nativeOwnerAssignedMachines,
  requireGenerationZeroOwner,
} from './native-node.js';
import { currentSessionOriginator } from './work-originator.js';

export type NativeOwnerPosture = 'strict' | 'single-operator-local';

export interface NativeOwnerPolicyContext {
  env?: NodeJS.ProcessEnv;
  principals?: readonly Principal[];
}

const TRUST_PROXY_HEADERS_ENV = 'FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS';
const NATIVE_OWNER_POSTURE_ENV = 'FARMSLOT_NATIVE_OWNER_POSTURE';

function trustsProxyHeaders(env: NodeJS.ProcessEnv): boolean {
  const raw = env[TRUST_PROXY_HEADERS_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function configuredLocalNativeOwner(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim();
  return configured ? configured : undefined;
}

export function resolveNativeOwnerPosture(
  env: NodeJS.ProcessEnv = process.env,
): NativeOwnerPosture {
  const raw = env[NATIVE_OWNER_POSTURE_ENV]?.trim().toLowerCase();
  return raw === 'single-operator-local' ? 'single-operator-local' : 'strict';
}

/**
 * Progressive single-operator local posture: only admits the sole local admin person
 * (or solo loopback `local-admin` when no credentials are activated) when explicitly opted in
 * via `FARMSLOT_NATIVE_OWNER_POSTURE=single-operator-local` on a loopback-only gateway with no
 * reverse-proxy trust and no multi-user / enterprise principals.
 */
export function isSingleOperatorLocalNativeOwner(
  principalId: string,
  configured: string,
  principals: readonly Principal[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (resolveNativeOwnerPosture(env) !== 'single-operator-local') return false;
  if (!isLoopbackHost(env.GATEWAY_HOST?.trim() || '127.0.0.1') || trustsProxyHeaders(env)) {
    return false;
  }
  const nonNodePrincipals = principals.filter((principal) => principal.subject.type !== 'node');
  if (nonNodePrincipals.length === 0) {
    // True unactivated solo loopback mode: only the virtual local-admin principal qualifies.
    return principals.length === 0 && principalId === 'local-admin';
  }
  const personPrincipals = nonNodePrincipals.filter(
    (principal) => principal.subject.type === 'person',
  );
  // Multi-user deployment (>1 person): strictly fail closed.
  if (personPrincipals.length > 1) return false;
  // Enterprise / role-restricted deployment (any non-admin non-node principal): strictly fail closed.
  if (nonNodePrincipals.some((principal) => !nativeOwnerCanUseWorkers(principal))) return false;
  // Extra service principals beyond the configured native owner: strictly fail closed.
  if (
    nonNodePrincipals.some(
      (principal) => principal.subject.type === 'service' && principal.id !== configured,
    )
  ) {
    return false;
  }
  const matchedPerson = personPrincipals.find((principal) => principal.id === principalId);
  if (!matchedPerson) return false;
  return isGenerationZeroPrincipal(principals, principalId);
}

export function ownsLocalNativeProfile(owner: string, context?: NativeOwnerPolicyContext): boolean {
  if (!owner) return false;
  const env = context?.env ?? process.env;
  const configured = configuredLocalNativeOwner(env);
  if (!configured) return false;
  const principals = context?.principals ?? readCredentialStoreSnapshot().principals;
  if (!isGenerationZeroPrincipal(principals, owner)) return false;
  if (owner === configured) return true;
  return isSingleOperatorLocalNativeOwner(owner, configured, principals, env);
}

/** Enrollment allows entering native RPCs; each requested execution target is checked separately. */
export function hasNativeWorkspaceAccess(
  principal: Principal,
  principals: readonly Principal[],
): boolean {
  return (
    principal.subject.type !== 'node' &&
    (ownsLocalNativeProfile(principal.id) ||
      nativeOwnerAssignedMachines(principals, principal.id).size > 0)
  );
}

export function requireNativeSessionOwner(): string {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native workspace requires an authenticated owner',
    );
  return requireGenerationZeroOwner(originator.principalId);
}

/** Worker/run APIs still require farm administration; standalone enrollment does not grant it. */
export function nativeOwnerCanUseWorkers(principal: Principal): boolean {
  return Boolean(
    principal.subject.type !== 'node' &&
    principal.roles.some((binding) => binding.role === 'admin' && binding.scope.kind === 'global'),
  );
}
