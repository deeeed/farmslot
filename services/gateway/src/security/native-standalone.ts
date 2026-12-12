import type { Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { offlineAssignedNativeOwner, resolveNativeExecutionNode } from '../runners/native/node.js';

import { readCredentialStoreSnapshot, VIRTUAL_PRINCIPAL_IDS } from './credential-store.js';
import { requireGenerationZeroOwner } from './native-node.js';

/** Standalone supervision is an explicit person-admin capability, never node ownership. */
export function isStandaloneAdmin(principal: Principal): boolean {
  return (
    !VIRTUAL_PRINCIPAL_IDS.some((id) => id === principal.id) &&
    principal.subject.type === 'person' &&
    principal.roles.some((binding) => binding.role === 'admin' && binding.scope.kind === 'global')
  );
}

export function assertStandaloneAdmin(principal: Principal): void {
  const current = readCredentialStoreSnapshot().principals.find((p) => p.id === principal.id);
  if (
    !current ||
    (current.generation ?? 0) !== (principal.generation ?? 0) ||
    !isStandaloneAdmin(current)
  )
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Standalone admin authority changed');
}

/** Issued targets remain visible while disconnected; routing still needs a current socket. */
export function standaloneOwners(principal: Principal): Map<string, string> {
  assertStandaloneAdmin(principal);
  return nativeOwnerTargets();
}

/** Every native execution target and its configured owner, by machine (`local` included). */
function nativeOwnerTargets(
  principals = readCredentialStoreSnapshot().principals,
): Map<string, string> {
  const owners = new Map<string, string>(
    principals.flatMap((p) =>
      p.subject.type === 'node' && p.subject.nativeOwnerPrincipalId
        ? [[p.subject.machine, p.subject.nativeOwnerPrincipalId] as const]
        : [],
    ),
  );
  const local = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  if (local) owners.set('local', local);
  return owners;
}

/**
 * Targets whose issued owner can be delegated to, including disconnected nodes. A node whose last
 * credential was revoked is none: the router refuses it, so nothing about it can be checked.
 */
export function standaloneWaitTargets(): Map<string, string> {
  const principals = readCredentialStoreSnapshot().principals;
  const owners = new Set(
    principals
      .filter((p) => p.subject.type !== 'node' && (p.generation ?? 0) === 0)
      .map((p) => p.id),
  );
  return new Map(
    [...nativeOwnerTargets(principals)].filter(
      ([machine, owner]) =>
        owners.has(owner) && (machine === 'local' || offlineAssignedNativeOwner(machine) === owner),
    ),
  );
}

export function standaloneOwner(principal: Principal, executionNodeId: string): string {
  assertStandaloneAdmin(principal);
  const owner =
    executionNodeId === 'local'
      ? process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID
      : standaloneOwners(principal).get(executionNodeId);
  const configured = readCredentialStoreSnapshot().principals.find((p) => p.id === owner);
  if (!owner || !configured || configured.subject.type === 'node')
    throw new GatewayMethodError(
      'NATIVE_SOURCE_UNAVAILABLE',
      'Target has no configured native owner',
    );
  requireGenerationZeroOwner(owner);
  if (executionNodeId !== 'local') {
    const node = resolveNativeExecutionNode(owner, executionNodeId);
    if (!node.nativeSessions.supportsStandaloneDelegation)
      throw new GatewayMethodError(
        'NATIVE_SOURCE_UNAVAILABLE',
        'Update the execution node for standalone admin sessions',
      );
  }
  return owner;
}
