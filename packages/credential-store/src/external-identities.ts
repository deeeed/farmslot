// GitHub identities linked to stored people (ADR-084). Pure store reads and mutations: the caller
// holds the lock. A record beside `principals` names one GitHub account by host and numeric user id;
// logins change hands, so a login is display text and never a key.
import type { PersonSessionGrant, Principal, RoleBinding } from '@farmslot/protocol';

import { replacePrincipal, sameBinding } from './credential-records.js';
import { generateCredentialId } from './credential-secret.js';
import type { CredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import type { PersonSessionMutation } from './person-sessions.js';

export const GITHUB_HOST = 'github.com';

/** How long a linked person keeps their authority after GitHub last confirmed their membership. */
export const MEMBERSHIP_OUTAGE_LIMIT_MS = 24 * 60 * 60 * 1000;

/** The one GitHub organization this gateway serves. Its presence is what schema version 3 means. */
export interface GitHubOrganizationBinding {
  host: typeof GITHUB_HOST;
  /** Numeric organization id. It never changes once bound; the login may. */
  id: number;
  login: string;
  boundAt: string;
  app: {
    id: number;
    clientId: string;
    slug: string;
    installationId: number;
    /** Names the App's private key files. Every binding writes new ones. */
    keySet: string;
  };
  /** Where a browser reaches this gateway; GitHub returns to `/auth/github/callback` under it. */
  publicOrigin: string;
  /** Exact pages a finished browser sign-in may return to. */
  returnTargets: string[];
  /** Slugs of the GitHub teams whose people become members. Absent: everybody in the organization. */
  memberTeams?: string[];
}

export function isGitHubTeamSlug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,99}$/u.test(value);
}

export interface ExternalIdentityRecord {
  id: string;
  principalId: string;
  principalGeneration: number;
  host: typeof GITHUB_HOST;
  userId: number;
  login: string;
  status: 'active' | 'suspended';
  linkedAt: string;
  /** When the last check that found an active membership began. The outage limit counts from here. */
  lastCheckedAt: string;
  suspendedAt: string | null;
}

/** A GitHub account whose organization membership was confirmed at `checkedAt`. */
export interface ConfirmedGitHubMember {
  userId: number;
  login: string;
  checkedAt: number;
  /** Whether the organization's settings make this person a member; undefined when unanswered. */
  eligible?: boolean;
}

export type MembershipCheckResult = { identityId: string; checkedAt: number } & (
  | { outcome: 'member'; login: string; eligible?: boolean }
  | { outcome: 'not-member' }
);

export type AuthorityBlock = 'suspended' | 'membership_unverified';

const BLOCK_ERRORS: Record<AuthorityBlock, { code: string; message: string }> = {
  suspended: {
    code: 'AUTH_MEMBERSHIP_SUSPENDED',
    message:
      'Your GitHub account is no longer an active member of this gateway’s organization. Ask an organization owner to add you, then sign in with GitHub.',
  },
  membership_unverified: {
    code: 'AUTH_MEMBERSHIP_UNVERIFIED',
    message:
      'GitHub has not confirmed your organization membership for 24 hours, so access is paused. It returns when GitHub can be reached.',
  },
};

export function authorityBlockError(block: AuthorityBlock): CredentialStoreRefusalError {
  const { code, message } = BLOCK_ERRORS[block];
  return new CredentialStoreRefusalError(message, code);
}

export function externalIdentityOf(
  store: Pick<CredentialStore, 'externalIdentities'>,
  principal: Pick<Principal, 'id' | 'generation'>,
): ExternalIdentityRecord | undefined {
  return store.externalIdentities?.find(
    (record) =>
      record.principalId === principal.id &&
      record.principalGeneration === (principal.generation ?? 0),
  );
}

/**
 * Why a stored identity has no authority right now. Every session type, stored rule and queued item
 * resolves through this, so it covers the person and not one way of signing in. A node assigned to a
 * person has no more authority than that person.
 */
export function authorityBlock(
  store: Pick<CredentialStore, 'externalIdentities' | 'principals'>,
  principal: Principal,
  now: number,
): AuthorityBlock | undefined {
  if (!store.externalIdentities?.length) return undefined;
  const { subject } = principal;
  const person =
    subject.type === 'node'
      ? store.principals.find((entry) => entry.id === subject.nativeOwnerPrincipalId)
      : principal;
  const identity = person && externalIdentityOf(store, person);
  if (!identity) return undefined;
  if (identity.status === 'suspended') return 'suspended';
  return now - Date.parse(identity.lastCheckedAt) >= MEMBERSHIP_OUTAGE_LIMIT_MS
    ? 'membership_unverified'
    : undefined;
}

/** Admin people who can still sign in when GitHub or the App cannot help: no link, a usable secret. */
export function breakGlassAdminIds(store: CredentialStore): string[] {
  return store.principals
    .filter((principal) => {
      if (
        principal.subject.type !== 'person' ||
        !principal.roles.some(({ role, scope }) => role === 'admin' && scope.kind === 'global') ||
        externalIdentityOf(store, principal)
      )
        return false;
      return (
        store.credentials.some(
          (record) => record.principalId === principal.id && record.revokedAt === null,
        ) ||
        (store.personPasswords ?? []).some(
          (record) =>
            record.principalId === principal.id &&
            record.principalGeneration === (principal.generation ?? 0),
        )
      );
    })
    .map((principal) => principal.id);
}

function noBreakGlassAdmin(action: string): CredentialStoreRefusalError {
  return new CredentialStoreRefusalError(
    `Refusing to ${action}: no admin person without a GitHub link would hold a usable credential,\n` +
      'and nobody could sign in if GitHub or the App stopped working.\n' +
      'Next: keep one admin person who never links GitHub, with a password or credential:\n' +
      '  farmslot principal create --type person --name break-glass --role admin\n' +
      '  farmslot auth password --principal break-glass',
    'BREAK_GLASS_ADMIN_REQUIRED',
  );
}

export function assertBreakGlassAdmin(store: CredentialStore, action: string): void {
  if (breakGlassAdminIds(store).length === 0) throw noBreakGlassAdmin(action);
}

/** For changes that take authority away: refuses only the one that removes the last such admin. */
export function assertBreakGlassAdminRemains(
  previous: CredentialStore,
  next: CredentialStore,
  action: string,
): void {
  if (!next.organization) return;
  if (breakGlassAdminIds(previous).length > 0 && breakGlassAdminIds(next).length === 0)
    throw noBreakGlassAdmin(action);
}

/** Binds the gateway to its organization, which upgrades the store to version 3. */
export function bindGitHubOrganization(
  store: CredentialStore,
  binding: Omit<GitHubOrganizationBinding, 'boundAt'>,
  now: number,
): PersonSessionMutation<GitHubOrganizationBinding> {
  const current = store.organization;
  if (current && (current.host !== binding.host || current.id !== binding.id))
    throw new CredentialStoreRefusalError(
      `This gateway already serves the GitHub organization ${current.login} (id ${current.id}). ` +
        'One gateway serves one organization; run a second gateway with its own FARMSLOT_HOME for another.',
      'ORGANIZATION_ALREADY_BOUND',
    );
  if (store.activatedAt === null)
    throw new CredentialStoreRefusalError(
      'Set up sign-in on this gateway first: farmslot auth password',
      'NOT_ACTIVATED',
    );
  assertBreakGlassAdmin(store, 'bind this gateway to a GitHub organization');
  const organization = {
    ...structuredClone(binding),
    boundAt: current?.boundAt ?? new Date(now).toISOString(),
  };
  return { next: { ...store, schemaVersion: 3, organization }, result: organization };
}

function requiredOrganization(store: CredentialStore): GitHubOrganizationBinding {
  if (!store.organization)
    throw new CredentialStoreRefusalError(
      'GitHub sign-in is not set up on this gateway.',
      'GITHUB_NOT_CONFIGURED',
    );
  return store.organization;
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** A check never moves the outage clock backwards, whatever order answers arrive in. */
function confirmed(
  record: ExternalIdentityRecord,
  member: { login: string; checkedAt: number },
): ExternalIdentityRecord {
  if (member.checkedAt < Date.parse(record.lastCheckedAt)) return record;
  return { ...record, login: member.login, lastCheckedAt: iso(member.checkedAt) };
}

function replaceIdentity(store: CredentialStore, record: ExternalIdentityRecord): CredentialStore {
  return {
    ...store,
    externalIdentities: (store.externalIdentities ?? []).map((entry) =>
      entry.id === record.id ? record : entry,
    ),
  };
}

function newIdentity(
  principal: Pick<Principal, 'id' | 'generation'>,
  member: ConfirmedGitHubMember,
  now: number,
): ExternalIdentityRecord {
  return {
    id: generateCredentialId(),
    principalId: principal.id,
    principalGeneration: principal.generation ?? 0,
    host: GITHUB_HOST,
    userId: member.userId,
    login: member.login,
    status: 'active',
    linkedAt: iso(now),
    lastCheckedAt: iso(member.checkedAt),
    suspendedAt: null,
  };
}

/** Links one GitHub account to one existing person. Nothing here compares names or addresses. */
export function linkGitHubIdentity(
  store: CredentialStore,
  person: { principalId: string; principalGeneration: number },
  member: ConfirmedGitHubMember,
  now: number,
): PersonSessionMutation<ExternalIdentityRecord> {
  requiredOrganization(store);
  const principal = store.principals.find((entry) => entry.id === person.principalId);
  if (
    principal?.subject.type !== 'person' ||
    (principal.generation ?? 0) !== person.principalGeneration
  )
    throw new CredentialStoreRefusalError(
      'Sign in as a person to link a GitHub account.',
      'AUTH_PERSON_REQUIRED',
    );
  const block = authorityBlock(store, principal, now);
  if (block) throw authorityBlockError(block);
  const account = (store.externalIdentities ?? []).find(
    (record) => record.host === GITHUB_HOST && record.userId === member.userId,
  );
  const own = externalIdentityOf(store, principal);
  if (account && account !== own)
    throw new CredentialStoreRefusalError(
      `This GitHub account already belongs to '${account.principalId}' on this gateway. ` +
        'An administrator can retire that identity, then you can link the account here.',
      'GITHUB_ACCOUNT_IN_USE',
    );
  if (own && !account)
    throw new CredentialStoreRefusalError(
      `You already linked the GitHub account ${own.login}. One person has one GitHub account here.`,
      'GITHUB_ALREADY_LINKED',
    );
  if (own) {
    const record = confirmed(own, member);
    return { next: replaceIdentity(store, record), result: record };
  }
  const record = newIdentity(principal, member, now);
  const next = { ...store, externalIdentities: [...(store.externalIdentities ?? []), record] };
  assertBreakGlassAdmin(next, 'link this account');
  return { next, result: record };
}

const MEMBER_GRANT: RoleBinding = {
  role: 'member',
  scope: { kind: 'global' },
  source: 'github',
};

const memberPrincipalId = (userId: number) => `gh-${userId}`;

/**
 * Creates the person behind a GitHub account that signs in for the first time. The id comes from the
 * account's number, so nobody is matched by name, and a retired person does not come back this way.
 */
function provisionMember(
  store: CredentialStore,
  organization: GitHubOrganizationBinding,
  member: ConfirmedGitHubMember,
  now: number,
): PersonSessionMutation<ExternalIdentityRecord> {
  if (member.eligible === undefined)
    throw new CredentialStoreRefusalError(
      'GitHub did not say which teams you are in. Try again in a moment.',
      'GITHUB_UNAVAILABLE',
    );
  if (!member.eligible)
    throw new CredentialStoreRefusalError(
      `This gateway is open to these ${organization.login} teams: ${(organization.memberTeams ?? []).join(', ')}. ` +
        'Ask an organization owner to add you to one.',
      'GITHUB_TEAM_REQUIRED',
    );
  const id = memberPrincipalId(member.userId);
  if (
    store.principals.some((principal) => principal.id === id) ||
    store.retiredPrincipalIds?.includes(id)
  )
    throw new CredentialStoreRefusalError(
      `The identity ${id} on this gateway was retired or belongs to somebody else. Ask an administrator.`,
      'GITHUB_IDENTITY_TAKEN',
    );
  const principal: Principal = {
    id,
    subject: { type: 'person', displayName: member.login },
    roles: [MEMBER_GRANT],
  };
  const record = newIdentity(principal, member, now);
  return {
    next: {
      ...store,
      principals: [...store.principals, principal],
      externalIdentities: [...(store.externalIdentities ?? []), record],
    },
    result: record,
  };
}

/**
 * Follows GitHub's team answer for a person GitHub created. Only the grant GitHub made changes: one
 * given by hand has no source, and people who existed before they linked keep what they were given.
 */
function syncMemberGrant(
  store: CredentialStore,
  record: ExternalIdentityRecord,
  eligible: boolean | undefined,
): CredentialStore {
  const principal = store.principals.find((entry) => entry.id === record.principalId);
  if (eligible === undefined || principal?.id !== memberPrincipalId(record.userId)) return store;
  const granted = principal.roles.some((binding) => sameBinding(binding, MEMBER_GRANT));
  if (granted === eligible) return store;
  return replacePrincipal(store, {
    ...principal,
    roles: eligible
      ? [...principal.roles, MEMBER_GRANT]
      : principal.roles.filter((binding) => !sameBinding(binding, MEMBER_GRANT)),
  });
}

/**
 * A device session for the person a confirmed GitHub account belongs to, created on the first
 * sign-in. A returning member gets the same identity back, but only on a confirmation newer than the
 * suspension.
 */
export function signInGitHubIdentity(
  store: CredentialStore,
  member: ConfirmedGitHubMember,
  now: number,
  issue: (
    store: CredentialStore,
    identity: ExternalIdentityRecord,
  ) => PersonSessionMutation<PersonSessionGrant>,
): PersonSessionMutation<PersonSessionGrant> {
  const organization = requiredOrganization(store);
  const identity = store.externalIdentities?.find(
    (record) => record.host === GITHUB_HOST && record.userId === member.userId,
  );
  if (!identity) {
    const created = provisionMember(store, organization, member, now);
    return issue(created.next, created.result);
  }
  if (identity.suspendedAt && member.checkedAt <= Date.parse(identity.suspendedAt))
    throw authorityBlockError('suspended');
  const record: ExternalIdentityRecord = {
    ...confirmed(identity, member),
    status: 'active',
    suspendedAt: null,
  };
  // The hourly check may have asked again since GitHub confirmed this sign-in; the later answer wins.
  const latest = member.checkedAt >= Date.parse(identity.lastCheckedAt);
  const next = syncMemberGrant(
    replaceIdentity(store, record),
    record,
    latest ? member.eligible : undefined,
  );
  return issue(next, record);
}

/** Suspension covers the person: every device session they hold ends, whoever issued it. */
function suspend(
  store: CredentialStore,
  record: ExternalIdentityRecord,
  now: number,
): CredentialStore {
  const revokedAt = iso(now);
  return {
    ...replaceIdentity(store, { ...record, status: 'suspended', suspendedAt: revokedAt }),
    personSessions: store.personSessions.map((session) =>
      session.principalId === record.principalId &&
      session.principalGeneration === record.principalGeneration &&
      session.revokedAt === null
        ? { ...session, revokedAt }
        : session,
    ),
  };
}

/**
 * Records what GitHub answered. "Unknown" is not an answer, so it never reaches the store and the
 * outage clock keeps running. Only a new sign-in with GitHub lifts a suspension.
 */
export function applyMembershipChecks(
  store: CredentialStore,
  checks: readonly MembershipCheckResult[],
  now: number,
): PersonSessionMutation<ExternalIdentityRecord[]> {
  let next = store;
  const suspended: ExternalIdentityRecord[] = [];
  for (const check of checks) {
    const record = next.externalIdentities?.find((entry) => entry.id === check.identityId);
    // A newer confirmation than this check wins; so does a suspension already recorded.
    if (
      !record ||
      record.status === 'suspended' ||
      check.checkedAt < Date.parse(record.lastCheckedAt)
    )
      continue;
    if (check.outcome === 'member')
      next = syncMemberGrant(
        replaceIdentity(next, confirmed(record, check)),
        record,
        check.eligible,
      );
    else {
      next = suspend(next, record, now);
      suspended.push(record);
    }
  }
  return { next, result: suspended };
}
