// Record builders and checks shared by the credential store writers.
import type { Principal, PrincipalSubject, Role, RoleBinding, RoleScope } from '@farmslot/protocol';

import { formatCredentialWire, generateCredentialId, hashSecret } from './credential-secret.js';
import type { CredentialRecord, CredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { VIRTUAL_PRINCIPAL_IDS } from './virtual-principals.js';

export interface IssuedCredential {
  record: CredentialRecord;
  secret: string;
}

export function validateNativeOwner(store: CredentialStore, principal: Principal): void {
  if (principal.subject.type !== 'node' || principal.subject.nativeOwnerPrincipalId === undefined)
    return;
  const { nativeOwnerPrincipalId: ownerId, machine } = principal.subject;
  const owner = store.principals.find((candidate) => candidate.id === ownerId);
  if (!owner || owner.subject.type === 'node' || machine === 'local')
    throw new CredentialStoreRefusalError(
      'Native ownership requires a stored person or service and a distinct execution node',
    );
  if (
    store.principals.some(
      (candidate) =>
        candidate.id !== principal.id &&
        candidate.subject.type === 'node' &&
        candidate.subject.machine === machine &&
        candidate.subject.nativeOwnerPrincipalId !== undefined,
    )
  )
    throw new CredentialStoreRefusalError(
      'This native execution machine is already assigned to another node principal',
    );
}

export function buildCredential(
  store: CredentialStore,
  principalId: string,
  displayName: string,
  origin: CredentialRecord['origin'],
  rawSecret: string,
  now: string,
  requestedId?: string,
): IssuedCredential {
  let id: string;
  if (requestedId !== undefined) {
    if (!/^[a-f0-9]{32}$/u.test(requestedId)) {
      throw new CredentialStoreRefusalError(`Invalid credential id '${requestedId}'`);
    }
    if (
      store.credentials.some((record) => record.id === requestedId) ||
      store.retiredCredentialIds?.includes(requestedId)
    ) {
      throw new CredentialStoreRefusalError(`Credential id '${requestedId}' is already reserved`);
    }
    id = requestedId;
  } else {
    id = generateCredentialId();
    while (
      store.credentials.some((record) => record.id === id) ||
      store.retiredCredentialIds?.includes(id)
    ) {
      id = generateCredentialId();
    }
  }
  return {
    record: {
      id,
      principalId,
      displayName,
      secret: hashSecret(rawSecret),
      origin,
      createdAt: now,
      revokedAt: null,
    },
    secret: formatCredentialWire(id, rawSecret),
  };
}

export function buildOwnerPrincipal(store: CredentialStore): Principal {
  const subject: PrincipalSubject = { type: 'person', displayName: 'owner' };
  return {
    id: uniquePrincipalId(store, subject.displayName),
    subject,
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
}

export function requiredPrincipal(store: CredentialStore, id: string): Principal {
  const principal = store.principals.find((candidate) => candidate.id === id);
  if (!principal) throw new CredentialStoreRefusalError(`Principal '${id}' does not exist`);
  return principal;
}

export function replacePrincipal(store: CredentialStore, principal: Principal): CredentialStore {
  return {
    ...store,
    principals: store.principals.map((candidate) =>
      candidate.id === principal.id ? principal : candidate,
    ),
  };
}

export function uniquePrincipalId(store: CredentialStore, displayName: string): string {
  const base =
    displayName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '') || 'principal';
  if ((VIRTUAL_PRINCIPAL_IDS as readonly string[]).includes(base)) {
    throw new CredentialStoreRefusalError(
      `Principal id '${base}' is reserved for a virtual principal`,
    );
  }
  let candidate = base;
  let suffix = 2;
  while (
    store.principals.some((principal) => principal.id === candidate) ||
    store.retiredPrincipalIds?.includes(candidate)
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export function validateNodeRoles(subject: PrincipalSubject, roles: RoleBinding[]): void {
  if (subject.type === 'node' && roles.length > 0) {
    throw new CredentialStoreRefusalError('Node principals must be created with roles: []');
  }
}

/** The same grant from another source is another grant: taking one away leaves the other. */
export function sameBinding(a: RoleBinding, b: RoleBinding): boolean {
  return a.role === b.role && a.scope.kind === b.scope.kind && a.source === b.source;
}

/** Roles given by hand. A caller cannot claim that GitHub granted them. */
export function cloneRoles(roles: RoleBinding[]): RoleBinding[] {
  return roles.map((binding) => ({ role: binding.role, scope: { kind: binding.scope.kind } }));
}

/** What a member may see comes from the organization on GitHub, so the role needs one. */
export function assertMemberRoleUsable(
  store: Pick<CredentialStore, 'organization'>,
  roles: readonly RoleBinding[],
): void {
  if (store.organization || !roles.some(({ role }) => role === 'member')) return;
  throw new CredentialStoreRefusalError(
    'The member role needs a GitHub organization, which decides what a member may see.\n' +
      'Next: farmslot org init <organization>',
    'GITHUB_NOT_CONFIGURED',
  );
}

/** Adds a grant made by hand. A grant GitHub made of the same role stays beside it. */
export function withManualRole(
  store: CredentialStore,
  principal: Principal,
  role: Role,
  scope: RoleScope,
): Principal {
  if (principal.subject.type === 'node')
    throw new CredentialStoreRefusalError(
      `Node principal '${principal.id}' cannot hold role bindings`,
    );
  assertMemberRoleUsable(store, [{ role, scope }]);
  const binding = { role, scope } satisfies RoleBinding;
  return principal.roles.some((existing) => sameBinding(existing, binding))
    ? principal
    : { ...principal, roles: [...principal.roles, binding] };
}

/** Removes a grant made by hand. GitHub would give its own back at the next check. */
export function withoutManualRole(principal: Principal, role: Role, scope: RoleScope): Principal {
  const roles = principal.roles.filter((binding) => !sameBinding(binding, { role, scope }));
  if (
    roles.length === principal.roles.length &&
    roles.some((binding) => binding.role === role && binding.source === 'github')
  )
    throw new CredentialStoreRefusalError(
      `GitHub grants '${principal.id}' the ${role} role, so it cannot be taken away here.\n` +
        `Next: remove the person from the organization, or retire them: farmslot principal retire ${principal.id}`,
      'ROLE_GRANTED_BY_GITHUB',
    );
  return { ...principal, roles };
}
