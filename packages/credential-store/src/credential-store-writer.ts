import {
  parsePersonSessionToken,
  type PersonDeviceDescription,
  type PersonDeviceSession,
  type PersonSessionGrant,
  type Principal,
  type PrincipalSubject,
  type Role,
  type RoleBinding,
  type RoleScope,
} from '@farmslot/protocol';

import {
  formatCredentialWire,
  generateCredentialId,
  generateCredentialSecret,
  hashSecret,
  parseCredentialWire,
  verifySecretAsync,
} from './credential-secret.js';
import {
  activeAdminCredentialCount,
  type CredentialRecord,
  type CredentialStore,
  type CredentialStoreRuntime,
  type PersonPasswordRecord,
  VIRTUAL_PRINCIPAL_IDS,
} from './credential-store.js';
import { CredentialStoreRefusalError, withCredentialStoreLock } from './credential-store-lock.js';
import { assertNoLiveGatewaysUnlocked } from './gateway-presence.js';
import {
  assertPersonPassword,
  clearPersonPassword,
  commitVerifiedPersonPassword,
  gatewaySignInMethods,
  personPasswordCandidate,
  type PersonPasswordExchange,
  primeDecoyPasswordSecret,
  setPersonPassword,
} from './person-passwords.js';
import {
  exchangePersonCredential,
  issuePersonSession,
  listPersonSessions,
  type PersonSessionAuthority,
  refreshPersonSession,
  revokePersonSession,
} from './person-sessions.js';
import { prepareSecretWork, type SecretWork } from './secret-work.js';

export { VIRTUAL_PRINCIPAL_IDS } from './credential-store.js';
import { type PrincipalRetirement, retireSelectedPrincipals } from './credential-retirement.js';

export interface IssuedCredential {
  record: CredentialRecord;
  secret: string;
}

export interface CredentialIssue {
  record: CredentialRecord;
  secret: string;
  adminGrant?: IssuedCredential;
  activationLatched: boolean;
}

export function readCredentialStoreOffline(env: NodeJS.ProcessEnv = process.env): CredentialStore {
  return withCredentialStoreLock((store) => ({ next: store, result: structuredClone(store) }), {
    env,
    beforeRead: () => assertNoLiveGatewaysUnlocked(env),
  });
}

export class CredentialStoreWriter {
  constructor(
    private readonly runtime: CredentialStoreRuntime,
    private readonly offline = false,
    private readonly now = Date.now,
  ) {}

  createPrincipal(
    subject: PrincipalSubject,
    roles: RoleBinding[],
    requestedId?: string,
    options: { reuseRetiredId?: boolean } = {},
  ): Principal {
    validateNodeRoles(subject, roles);
    const result = this.mutate((store) => {
      const id = requestedId ?? uniquePrincipalId(store, subject.displayName);
      if (options.reuseRetiredId && !requestedId) {
        throw new CredentialStoreRefusalError('Reuse requires an explicit retired principal id');
      }
      if ((VIRTUAL_PRINCIPAL_IDS as readonly string[]).includes(id)) {
        throw new CredentialStoreRefusalError(
          `Principal id '${id}' is reserved for a virtual principal`,
        );
      }
      const retired = store.retiredPrincipalIds?.includes(id) === true;
      if (retired && !options.reuseRetiredId) {
        throw new CredentialStoreRefusalError(`Principal '${id}' has been retired`);
      }
      if (store.principals.some((principal) => principal.id === id)) {
        throw new CredentialStoreRefusalError(`Principal '${id}' already exists`);
      }
      if (options.reuseRetiredId && !retired) {
        throw new CredentialStoreRefusalError(`Principal '${id}' has not been retired`);
      }
      const generation =
        (store.principalIdReuses ?? []).filter((entry) => entry.principalId === id).length + 1;
      const principal: Principal = {
        id,
        subject: structuredClone(subject),
        roles: cloneRoles(roles),
        ...(options.reuseRetiredId ? { generation } : {}),
      };
      validateNativeOwner(store, principal);
      return {
        next: {
          ...store,
          principals: [...store.principals, principal],
          ...(options.reuseRetiredId
            ? {
                retiredPrincipalIds: (store.retiredPrincipalIds ?? []).filter(
                  (entry) => entry !== id,
                ),
                principalIdReuses: [
                  ...(store.principalIdReuses ?? []),
                  { principalId: id, generation, reusedAt: new Date().toISOString() },
                ],
              }
            : {}),
        },
        result: principal,
      };
    });
    return result;
  }

  bindNativeOwner(nodePrincipalId: string, ownerPrincipalId: string): Principal {
    return this.mutate((store) => {
      const principal = requiredPrincipal(store, nodePrincipalId);
      if (principal.subject.type !== 'node')
        throw new CredentialStoreRefusalError('Native ownership requires a node principal');
      if (
        principal.subject.nativeOwnerPrincipalId &&
        principal.subject.nativeOwnerPrincipalId !== ownerPrincipalId
      )
        throw new CredentialStoreRefusalError(
          'Native owner is immutable; retire this node before enrolling another owner',
        );
      const updated: Principal = {
        ...principal,
        subject: { ...principal.subject, nativeOwnerPrincipalId: ownerPrincipalId },
      };
      validateNativeOwner(store, updated);
      return { next: replacePrincipal(store, updated), result: updated };
    });
  }

  grantRole(principalId: string, role: Role, scope: RoleScope): Principal {
    return this.mutate((store) => {
      const principal = requiredPrincipal(store, principalId);
      if (principal.subject.type === 'node') {
        throw new CredentialStoreRefusalError(
          `Node principal '${principalId}' cannot hold role bindings`,
        );
      }
      const binding = { role, scope } satisfies RoleBinding;
      const roles = principal.roles.some((existing) => sameBinding(existing, binding))
        ? principal.roles
        : [...principal.roles, binding];
      const updated = { ...principal, roles };
      return {
        next: replacePrincipal(store, updated),
        result: updated,
      };
    });
  }

  revokeRole(principalId: string, role: Role, scope: RoleScope): Principal {
    return this.mutate((store) => {
      const principal = requiredPrincipal(store, principalId);
      const updated = {
        ...principal,
        roles: principal.roles.filter((binding) => !sameBinding(binding, { role, scope })),
      };
      const next = replacePrincipal(store, updated);
      this.assertAdminRemains(store, next, `principal '${principalId}'`);
      return { next, result: updated };
    });
  }

  issueCredential(
    principalId: string,
    displayName: string,
    origin: CredentialRecord['origin'] = 'issued',
    expectedPrincipalGeneration?: number,
    options: { credentialId?: string; requireGlobalAdmin?: boolean } = {},
  ): CredentialIssue {
    const rawSecret = generateCredentialSecret();
    return this.issueCredentialWithSecret(
      principalId,
      displayName,
      origin,
      rawSecret,
      expectedPrincipalGeneration,
      options,
    );
  }

  /**
   * Atomically revalidates the local machine's node principal under the store write lock and
   * issues its sole active credential. Refuses when multiple node principals exist for the
   * machine, when the selected node's generation or machine binding changed, or when another
   * active credential already exists on that node principal.
   */
  issueExclusiveLocalNodeCredential(
    machine: string,
    options: {
      credentialId?: string;
      displayName?: string;
      expectedPrincipal?: { id: string; generation: number };
    } = {},
  ): CredentialIssue {
    const rawSecret = generateCredentialSecret();
    return this.mutate((store) => {
      const matchingNodes = store.principals.filter(
        (entry) => entry.subject.type === 'node' && entry.subject.machine === machine,
      );
      if (matchingNodes.length > 1) {
        throw new CredentialStoreRefusalError(
          'Consolidate node principals for this machine before starting its local node',
        );
      }
      let principal: Principal;
      let nextPrincipals = store.principals;
      if (options.expectedPrincipal) {
        principal = requiredPrincipal(store, options.expectedPrincipal.id);
        if (principal.subject.type !== 'node' || principal.subject.machine !== machine) {
          throw new CredentialStoreRefusalError(
            `Principal '${principal.id}' is not a node principal for machine '${machine}'`,
          );
        }
        if ((principal.generation ?? 0) !== options.expectedPrincipal.generation) {
          throw new CredentialStoreRefusalError('Credential grant belongs to a previous identity');
        }
        if (matchingNodes.length !== 1 || matchingNodes[0].id !== principal.id) {
          throw new CredentialStoreRefusalError(
            'Consolidate node principals for this machine before starting its local node',
          );
        }
      } else if (matchingNodes.length === 1) {
        principal = matchingNodes[0];
      } else {
        const displayName = `node-${machine}`;
        principal = {
          id: uniquePrincipalId(store, displayName),
          subject: { type: 'node', displayName, machine },
          roles: [],
        };
        nextPrincipals = [...store.principals, principal];
      }
      if (principal.roles.length > 0) {
        throw new CredentialStoreRefusalError(
          `Node principal '${principal.id}' cannot hold role bindings`,
        );
      }
      const activeCredentials = store.credentials.filter(
        (record) => record.principalId === principal.id && record.revokedAt === null,
      );
      if (activeCredentials.length > 0) {
        throw new CredentialStoreRefusalError(
          `Node '${principal.id}' already has an active credential`,
        );
      }
      const now = new Date().toISOString();
      const activationLatched = store.activatedAt === null;
      const issued = buildCredential(
        store,
        principal.id,
        options.displayName ?? machine,
        'issued',
        rawSecret,
        now,
        options.credentialId,
      );
      let next: CredentialStore = {
        ...store,
        activatedAt: store.activatedAt ?? now,
        principals: nextPrincipals,
        credentials: [...store.credentials, issued.record],
      };
      let adminGrant: IssuedCredential | undefined;
      if (!this.offline && activationLatched && activeAdminCredentialCount(next) === 0) {
        const owner = buildOwnerPrincipal(next);
        const ownerSecret = generateCredentialSecret();
        adminGrant = buildCredential(next, owner.id, 'owner', 'issued', ownerSecret, now);
        next = {
          ...next,
          principals: [...next.principals, owner],
          credentials: [...next.credentials, adminGrant.record],
        };
      }
      return {
        next,
        result: {
          record: issued.record,
          secret: issued.secret,
          ...(adminGrant ? { adminGrant } : {}),
          activationLatched,
        },
      };
    });
  }

  provisionPairedServicePrincipal(
    displayName: string,
    roles: RoleBinding[],
    credentialDisplayName: string,
  ): CredentialIssue {
    const rawSecret = generateCredentialSecret();
    return this.mutate((store) => {
      if (store.activatedAt === null) {
        throw new CredentialStoreRefusalError(
          'Paired service principals require an activated credential store',
        );
      }
      const principal: Principal = {
        id: uniquePrincipalId(store, displayName),
        subject: { type: 'service', displayName },
        roles: cloneRoles(roles),
      };
      const issued = buildCredential(
        store,
        principal.id,
        credentialDisplayName,
        'paired',
        rawSecret,
        new Date().toISOString(),
      );
      return {
        next: {
          ...store,
          principals: [...store.principals, principal],
          credentials: [...store.credentials, issued.record],
        },
        result: {
          record: issued.record,
          secret: issued.secret,
          activationLatched: false,
        },
      };
    });
  }

  issueCredentialWithSecret(
    principalId: string,
    displayName: string,
    origin: CredentialRecord['origin'],
    rawSecret: string,
    expectedPrincipalGeneration?: number,
    options: { credentialId?: string; requireGlobalAdmin?: boolean } = {},
  ): CredentialIssue {
    return this.mutate((store) => {
      const principal = requiredPrincipal(store, principalId);
      // Compare the grant's identity under the write lock, against the disk state.
      // A pending invitation must not issue for a retired id's replacement.
      if (
        expectedPrincipalGeneration !== undefined &&
        (principal.generation ?? 0) !== expectedPrincipalGeneration
      ) {
        throw new CredentialStoreRefusalError('Credential grant belongs to a previous identity');
      }
      if (
        options.requireGlobalAdmin &&
        !principal.roles.some(
          (binding) => binding.role === 'admin' && binding.scope.kind === 'global',
        )
      ) {
        throw new CredentialStoreRefusalError(
          `Principal '${principal.id}' must hold the global admin role`,
        );
      }
      const now = new Date().toISOString();
      const activationLatched = store.activatedAt === null;
      const issued = buildCredential(
        store,
        principalId,
        displayName,
        origin,
        rawSecret,
        now,
        options.credentialId,
      );
      let next: CredentialStore = {
        ...store,
        activatedAt: store.activatedAt ?? now,
        credentials: [...store.credentials, issued.record],
      };
      let adminGrant: IssuedCredential | undefined;
      if (!this.offline && activationLatched && activeAdminCredentialCount(next) === 0) {
        const owner = buildOwnerPrincipal(next);
        const ownerSecret = generateCredentialSecret();
        adminGrant = buildCredential(next, owner.id, 'owner', 'issued', ownerSecret, now);
        next = {
          ...next,
          principals: [...next.principals, owner],
          credentials: [...next.credentials, adminGrant.record],
        };
      }
      if (principal.subject.type === 'node' && principal.roles.length > 0) {
        throw new CredentialStoreRefusalError(
          `Node principal '${principal.id}' cannot hold role bindings`,
        );
      }
      return {
        next,
        result: {
          record: issued.record,
          secret: issued.secret,
          ...(adminGrant ? { adminGrant } : {}),
          activationLatched,
        },
      };
    });
  }

  revokeCredential(credentialId: string): CredentialRecord {
    return this.mutate((store) => {
      const credential = store.credentials.find((record) => record.id === credentialId);
      if (!credential) {
        throw new CredentialStoreRefusalError(`Credential '${credentialId}' does not exist`);
      }
      if (credential.revokedAt !== null) return { next: store, result: credential };
      const revoked = { ...credential, revokedAt: new Date().toISOString() };
      const next = {
        ...store,
        credentials: store.credentials.map((record) =>
          record.id === credentialId ? revoked : record,
        ),
        personSessions: store.personSessions.map((record) =>
          record.sourceCredentialId === credentialId && record.revokedAt === null
            ? { ...record, revokedAt: revoked.revokedAt }
            : record,
        ),
      };
      this.assertAdminRemains(store, next, `credential '${credential.displayName}'`);
      return { next, result: revoked };
    });
  }

  // Person sessions derive scrypt hashes before the lock (see prepareSecretWork): a gateway serves
  // sign-ins and refreshes on its event loop.
  async exchangePersonCredential(
    credential: string,
    device: PersonDeviceDescription,
  ): Promise<PersonSessionGrant> {
    const parsed = parseCredentialWire(credential);
    const source =
      parsed &&
      this.runtime
        .snapshot()
        .credentials.find(
          (record) => record.id === parsed.credentialId && record.revokedAt === null,
        );
    // A credential the store would refuse unread costs no derivation.
    const secrets = await prepareSecretWork(
      parsed && source ? [[parsed.secret, source.secret]] : [],
      parsed && source ? 2 : 0,
    );
    return this.mutate((store) =>
      exchangePersonCredential(store, credential, device, this.now(), secrets),
    );
  }

  /** One-shot local command: hashes inline. */
  setPersonPassword(
    principalId: string,
    password: string,
    expectedPrincipalGeneration?: number,
  ): PersonPasswordRecord {
    assertPersonPassword(password);
    // Hash before the lock: a running gateway's sign-ins wait on it.
    const secret = hashSecret(password);
    return this.mutate((store) =>
      setPersonPassword(
        store,
        principalId,
        password,
        this.now(),
        secret,
        expectedPrincipalGeneration,
      ),
    );
  }

  clearPersonPassword(principalId: string, expectedPrincipalGeneration?: number): boolean {
    return this.mutate((store) =>
      clearPersonPassword(store, principalId, expectedPrincipalGeneration),
    );
  }

  async exchangePersonPassword(request: PersonPasswordExchange): Promise<PersonSessionGrant> {
    const initialSnapshot = this.runtime.snapshot();
    // When no person on this gateway has a password configured, refuse immediately before
    // queuing any scrypt work on the shared libuv threadpool (auth.connect already advertises
    // passwordEnabled: false).
    if (!gatewaySignInMethods(initialSnapshot).passwordEnabled) {
      throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
    }
    // A sign-in that needs a username is refused before any derivation.
    let candidate = personPasswordCandidate(initialSnapshot, request.principalId);
    let secrets: SecretWork | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stored = candidate?.secret ?? (await primeDecoyPasswordSecret());
      const matched = await verifySecretAsync(request.password, stored);
      // Reject failed password checks before acquiring the store write lock.
      if (!candidate || !matched)
        throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
      const verified = candidate;
      secrets ??= await prepareSecretWork([], 2);
      const outcome = this.mutate((store) =>
        commitVerifiedPersonPassword(store, verified, request.device, this.now(), secrets!),
      );
      if (outcome.status === 'issued') return outcome.grant;
      candidate = outcome.candidate;
    }
    throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
  }

  async issuePersonSession(
    principalId: string,
    generation: number,
    device: PersonDeviceDescription,
  ): Promise<PersonSessionGrant> {
    const secrets = await prepareSecretWork([], 2);
    return this.mutate((store) =>
      issuePersonSession(store, principalId, generation, device, this.now(), undefined, secrets),
    );
  }

  async refreshPersonSession(refreshToken: string): Promise<PersonSessionGrant> {
    const parsed = parsePersonSessionToken(refreshToken, 'fsr');
    const record =
      parsed && this.runtime.snapshot().personSessions.find((item) => item.id === parsed.id);
    const secrets = await prepareSecretWork(
      parsed && record ? [[parsed.secret, record.refreshSecret]] : [],
      parsed && record ? 1 : 0,
    );
    return this.mutate((store) => refreshPersonSession(store, refreshToken, this.now(), secrets));
  }

  listPersonSessions(actor: PersonSessionAuthority): PersonDeviceSession[] {
    return listPersonSessions(this.runtime.snapshot(), actor, this.now());
  }

  revokePersonSession(actor: PersonSessionAuthority, sessionId: string): PersonDeviceSession {
    return this.mutate((store) => revokePersonSession(store, actor, sessionId, this.now()));
  }

  latchActivation(): boolean {
    return this.mutate((store) => {
      if (store.activatedAt !== null) return { next: store, result: false };
      return {
        next: { ...store, activatedAt: new Date().toISOString() },
        result: true,
      };
    });
  }

  retirePrincipals(principalIds: string[]): PrincipalRetirement {
    return this.mutate((store) => retireSelectedPrincipals(store, principalIds, this.runtime.path));
  }

  private mutate<T>(fn: (store: CredentialStore) => { next: CredentialStore; result: T }): T {
    const result = withCredentialStoreLock(fn, {
      env: this.runtime.env,
      ...(this.offline ? { beforeRead: () => assertNoLiveGatewaysUnlocked(this.runtime.env) } : {}),
    });
    this.runtime.reloadAfterWrite();
    return result;
  }

  private assertAdminRemains(
    previous: CredentialStore,
    next: CredentialStore,
    target: string,
  ): void {
    if (
      this.offline ||
      activeAdminCredentialCount(previous) === 0 ||
      activeAdminCredentialCount(next) > 0
    ) {
      return;
    }
    throw new CredentialStoreRefusalError(
      `Refusing to revoke ${target}: it is the last active admin credential,\n` +
        'and removing it would leave this gateway with no way to issue or revoke anything.\n' +
        'Next: issue a replacement admin credential first, then revoke this one:\n' +
        '  farmslot credential issue --principal <principal> --name <new-name>\n\n' +
        'A compromised admin credential uses the offline recovery path.\n' +
        'Next: stop every gateway in this identity domain, then run\n' +
        '  farmslot credential revoke <compromised-id> --offline\n' +
        '  farmslot credential issue --principal owner --role admin --scope global --offline\n' +
        'and start them again.',
    );
  }
}

function validateNativeOwner(store: CredentialStore, principal: Principal): void {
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

function buildCredential(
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

function buildOwnerPrincipal(store: CredentialStore): Principal {
  const subject: PrincipalSubject = { type: 'person', displayName: 'owner' };
  return {
    id: uniquePrincipalId(store, subject.displayName),
    subject,
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
}

function requiredPrincipal(store: CredentialStore, id: string): Principal {
  const principal = store.principals.find((candidate) => candidate.id === id);
  if (!principal) throw new CredentialStoreRefusalError(`Principal '${id}' does not exist`);
  return principal;
}

function replacePrincipal(store: CredentialStore, principal: Principal): CredentialStore {
  return {
    ...store,
    principals: store.principals.map((candidate) =>
      candidate.id === principal.id ? principal : candidate,
    ),
  };
}

function uniquePrincipalId(store: CredentialStore, displayName: string): string {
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

function validateNodeRoles(subject: PrincipalSubject, roles: RoleBinding[]): void {
  if (subject.type === 'node' && roles.length > 0) {
    throw new CredentialStoreRefusalError('Node principals must be created with roles: []');
  }
}

function sameBinding(a: RoleBinding, b: RoleBinding): boolean {
  return a.role === b.role && a.scope.kind === b.scope.kind;
}

function cloneRoles(roles: RoleBinding[]): RoleBinding[] {
  return roles.map((binding) => ({ role: binding.role, scope: { kind: binding.scope.kind } }));
}
