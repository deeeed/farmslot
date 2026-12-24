// The members connected now (ADR-084). What a member method needs from the credential store is
// copied here when they connect, so that answering one reads neither the store nor the disk.
import { externalIdentityOf } from '@farmslot/credential-store';
import type { Principal } from '@farmslot/protocol';

import type { RepositoryAccess } from '../github-identity/repository-access.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { isMemberPrincipal } from '../security/authorization.js';
import { nativeOwnerAssignedMachines } from '../security/native-node.js';
import { type PrincipalOwner, principalOwnerKey } from '../security/work-originator.js';

export interface MemberReader {
  owner: Required<PrincipalOwner>;
  /** Absent for a person without a linked GitHub account: no repository is theirs to read. */
  github?: { userId: number; login: string };
  access: RepositoryAccess;
  /** Machines the credential store assigns to this person. */
  machines: ReadonlySet<string>;
  /** The workspace as last announced to this person; undefined forces a notice. */
  announced?: string;
}

const readers = new Map<string, { reader: MemberReader; runtime: GatewayAuthRuntime }>();
/** Connections by the reader they belong to. */
const connections = new Map<object, string>();

export function principalOwner(principal: Principal): Required<PrincipalOwner> {
  return { ownerId: principal.id, ownerGeneration: principal.generation ?? 0 };
}

/** Counts a connection as a board reader when its person is a member. */
export function addMemberConnection(
  runtime: GatewayAuthRuntime,
  connection: object,
  principal: Principal | undefined,
): boolean {
  if (!principal || !isMemberPrincipal(principal)) return false;
  const owner = principalOwner(principal);
  const key = principalOwnerKey(owner);
  const store = runtime.store.snapshot();
  const identity = externalIdentityOf(store, principal);
  readers.set(key, {
    runtime,
    reader: {
      owner,
      ...(identity ? { github: { userId: identity.userId, login: identity.login } } : {}),
      access: runtime.github.repositories,
      machines: nativeOwnerAssignedMachines(store.principals, principal.id),
    },
  });
  connections.set(connection, key);
  return true;
}

export function dropMemberConnection(connection: object): void {
  const key = connections.get(connection);
  connections.delete(connection);
  if (key !== undefined && ![...connections.values()].includes(key)) readers.delete(key);
}

export function hasMemberReaders(): boolean {
  return readers.size > 0;
}

export function memberReaders(): MemberReader[] {
  return [...readers.values()].map(({ reader }) => reader);
}

export function memberReader(principal: Principal): MemberReader | undefined {
  return readers.get(principalOwnerKey(principalOwner(principal)))?.reader;
}

/** An administrator can assign a machine while its owner stays connected. */
export function refreshMemberMachines(): void {
  for (const { reader, runtime } of readers.values())
    reader.machines = nativeOwnerAssignedMachines(
      runtime.store.snapshot().principals,
      reader.owner.ownerId,
    );
}
