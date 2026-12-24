import type { CredentialStore } from '@farmslot/credential-store';
import type { Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { issuedNodeAssignments, resolveNativeExecutionNode } from '../runners/native/node.js';

import { readCredentialStoreSnapshot, VIRTUAL_PRINCIPAL_IDS } from './credential-store.js';
import { requireGenerationZeroOwner } from './native-node.js';
import {
  localNativeOwner,
  localNativeOwnerEnvKey,
  requireNativeSessionOwner,
} from './native-owner.js';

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

/**
 * Issued targets remain visible while disconnected; routing still needs a current socket. A member's
 * own machine is nobody else's target, an administrator's included (ADR-084).
 */
export function standaloneOwners(principal: Principal): Map<string, string> {
  assertStandaloneAdmin(principal);
  const owners = new Map<string, string>(
    readCredentialStoreSnapshot().principals.flatMap((p) =>
      p.subject.type === 'node' &&
      p.subject.nativeOwnerPrincipalId &&
      (!p.subject.registered || p.subject.nativeOwnerPrincipalId === principal.id)
        ? [[p.subject.machine, p.subject.nativeOwnerPrincipalId] as const]
        : [],
    ),
  );
  const local = localNativeOwner();
  if (local) owners.set('local', local);
  return owners;
}

export interface StandaloneWaitTarget {
  owner: string;
  /** The issued authority a read ran under. A result holds only while this is unchanged. */
  issuance: string;
}

type WaitTargets = ReadonlyMap<string, StandaloneWaitTarget>;

interface SharedWaitTargets {
  envKey: string;
  targets: WaitTargets;
  memberMachines: WaitTargets;
}

/** The targets of each credential snapshot. Snapshots are immutable, so these never go stale. */
const waitTargets = new WeakMap<CredentialStore, SharedWaitTargets>();

/**
 * Targets whose issued owner can be delegated to, including disconnected nodes. A node whose last
 * credential was revoked is none: the router refuses it, so nothing about it can be checked. Nor is
 * a member's machine, except to `reader` when that is its owner.
 */
export function standaloneWaitTargets(
  store = readCredentialStoreSnapshot(),
  reader?: string,
): WaitTargets {
  const shared = sharedWaitTargets(store);
  if (reader === undefined) return shared.targets;
  const own = [...shared.memberMachines].filter(([, { owner }]) => owner === reader);
  return own.length ? new Map([...shared.targets, ...own]) : shared.targets;
}

function sharedWaitTargets(store: CredentialStore): SharedWaitTargets {
  const envKey = localNativeOwnerEnvKey();
  const known = waitTargets.get(store);
  if (known && known.envKey === envKey) return known;
  const local = localNativeOwner(store);
  const owners = new Set(
    store.principals
      .filter((p) => p.subject.type !== 'node' && (p.generation ?? 0) === 0)
      .map((p) => p.id),
  );
  const registered = new Set(
    store.principals.flatMap(({ subject }) =>
      subject.type === 'node' && subject.registered ? [subject.machine] : [],
    ),
  );
  const targets = new Map<string, StandaloneWaitTarget>();
  const memberMachines = new Map<string, StandaloneWaitTarget>();
  for (const [machine, { owner, principalId, credentialIds }] of issuedNodeAssignments(store))
    if (owners.has(owner))
      (registered.has(machine) ? memberMachines : targets).set(machine, {
        owner,
        issuance: [owner, principalId, ...credentialIds].join(' '),
      });
  if (local && owners.has(local)) targets.set('local', { owner: local, issuance: local });
  const shared = { envKey, targets, memberMachines };
  waitTargets.set(store, shared);
  return shared;
}

export function standaloneOwner(principal: Principal, executionNodeId: string): string {
  assertStandaloneAdmin(principal);
  const owner =
    executionNodeId === 'local'
      ? localNativeOwner()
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

/** The native owner a route acts for: the caller's own scope, or an admin's standalone owner. */
export function nativeRouteOwner(actingPrincipal: Principal, executionNodeId: string): string {
  return isStandaloneAdmin(actingPrincipal)
    ? standaloneOwner(actingPrincipal, executionNodeId)
    : requireNativeSessionOwner();
}
