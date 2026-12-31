import {
  parsePersonDeviceDescription,
  parsePersonSessionToken,
  type PersonDeviceDescription,
  type PersonDeviceSession,
  type PersonSessionGrant,
} from '@farmslot/protocol';

import { generateCredentialId, parseCredentialWire } from './credential-secret.js';
import type { CredentialStore, StoredSecret } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { authorityBlock, authorityBlockError } from './external-identities.js';
import { inlineSecretWork, type SecretWork } from './secret-work.js';

export const PERSON_ACCESS_LIFETIME_MS = 60 * 60 * 1000;
export const PERSON_REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface PersonSessionRecord extends Omit<PersonDeviceSession, 'keyBound'> {
  refreshSecret: StoredSecret;
  /** RFC 7638 thumbprint of the only device key this session accepts (ADR-087). */
  dpopJkt?: string;
  sourceCredentialId?: string;
  /** The linked GitHub identity whose sign-in began this session. */
  externalIdentityId?: string;
}

export interface PersonAccessRecord {
  id: string;
  sessionId: string;
  secret: StoredSecret;
  createdAt: string;
  expiresAt: string;
}

/** Gateway-owned authentication context, never accepted from RPC params. */
export interface PersonSessionAuthority {
  principalId: string;
  principalGeneration: number;
  sessionId: string;
  accessId: string;
}

/** A key whose proof the gateway checked, for the session this request starts or refreshes. */
export interface SessionKeyProof {
  jkt: string;
  /** Spends the proof. Runs once the caller's secret and key are accepted; throws to refuse. */
  spend(): void;
}

export interface PersonSessionMutation<T> {
  next: CredentialStore;
  result: T;
}

export { parsePersonSessionToken } from '@farmslot/protocol';

/** Hashes and source credentials never enter the public device listing. */
export function personSessionInfo(record: PersonSessionRecord): PersonDeviceSession {
  return {
    id: record.id,
    principalId: record.principalId,
    principalGeneration: record.principalGeneration,
    deviceName: record.deviceName,
    deviceKind: record.deviceKind,
    createdAt: record.createdAt,
    lastRefreshedAt: record.lastRefreshedAt,
    refreshExpiresAt: record.refreshExpiresAt,
    revokedAt: record.revokedAt,
    keyBound: record.dpopJkt !== undefined,
  };
}

export function activePersonSession(
  store: CredentialStore,
  id: string,
  now: number,
): PersonSessionRecord | undefined {
  const record = unendedPersonSession(store, id, now);
  const principal =
    record && store.principals.find((candidate) => candidate.id === record.principalId);
  return principal && !authorityBlock(store, principal, now) ? record : undefined;
}

/** A session that has not ended. During a long GitHub outage it may still have no authority. */
function unendedPersonSession(
  store: CredentialStore,
  id: string,
  now: number,
): PersonSessionRecord | undefined {
  const record = store.personSessions.find((session) => session.id === id);
  if (!record || record.revokedAt !== null || Date.parse(record.refreshExpiresAt) <= now)
    return undefined;
  const principal = store.principals.find((candidate) => candidate.id === record.principalId);
  if (
    principal?.subject.type !== 'person' ||
    (principal.generation ?? 0) !== record.principalGeneration
  )
    return undefined;
  if (record.sourceCredentialId) {
    const source = store.credentials.find(
      (credential) => credential.id === record.sourceCredentialId,
    );
    if (!source || source.revokedAt !== null || source.principalId !== record.principalId)
      return undefined;
  }
  return record;
}

export function activePersonAccess(store: CredentialStore, accessId: string, now: number) {
  const current = unendedPersonAccess(store, accessId, now);
  return current && !authorityBlock(store, current.principal, now) ? current : undefined;
}

/**
 * An access token whose session has not ended, with its person. The caller still asks
 * `authorityBlock` whether that person has authority now: paused is not signed out.
 */
export function unendedPersonAccess(store: CredentialStore, accessId: string, now: number) {
  const access = store.personAccessTokens.find((record) => record.id === accessId);
  if (!access || Date.parse(access.expiresAt) <= now) return undefined;
  const session = unendedPersonSession(store, access.sessionId, now);
  const principal =
    session && store.principals.find((candidate) => candidate.id === session.principalId);
  return session && principal ? { access, session, principal } : undefined;
}

export function listPersonSessions(
  store: CredentialStore,
  actor: PersonSessionAuthority,
  now: number,
): PersonDeviceSession[] {
  assertPersonSessionAuthority(store, actor, now);
  return store.personSessions
    .filter(
      (record) =>
        record.principalId === actor.principalId &&
        record.principalGeneration === actor.principalGeneration,
    )
    .map(personSessionInfo);
}

export function exchangePersonCredential(
  store: CredentialStore,
  credential: string,
  device: PersonDeviceDescription,
  now: number,
  secrets: SecretWork = inlineSecretWork,
  key?: SessionKeyProof,
): PersonSessionMutation<PersonSessionGrant> {
  const parsed = parseCredentialWire(credential);
  const source = parsed && store.credentials.find((record) => record.id === parsed.credentialId);
  if (
    !source ||
    source.revokedAt !== null ||
    !parsed ||
    !secrets.verify(parsed.secret, source.secret)
  )
    throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
  const principal = store.principals.find((candidate) => candidate.id === source.principalId);
  if (principal?.subject.type !== 'person')
    throw new CredentialStoreRefusalError(
      'Use a person credential for this sign-in.',
      'AUTH_PERSON_REQUIRED',
    );
  return issuePersonSession(
    store,
    principal.id,
    principal.generation ?? 0,
    device,
    now,
    { sourceCredentialId: source.id },
    secrets,
    key,
  );
}

/** Pairing supplies the identity generation captured by the invitation, never an RPC caller. */
export function issuePersonSession(
  store: CredentialStore,
  principalId: string,
  generation: number,
  device: PersonDeviceDescription,
  now: number,
  source: Pick<PersonSessionRecord, 'sourceCredentialId' | 'externalIdentityId'> = {},
  secrets: SecretWork = inlineSecretWork,
  key?: SessionKeyProof,
): PersonSessionMutation<PersonSessionGrant> {
  const principal = store.principals.find((candidate) => candidate.id === principalId);
  if (principal?.subject.type !== 'person' || (principal.generation ?? 0) !== generation)
    throw new CredentialStoreRefusalError('Pairing identity is no longer valid.', 'AUTH_FAILED');
  const block = authorityBlock(store, principal, now);
  if (block) throw authorityBlockError(block);
  const description = parsePersonDeviceDescription(device);
  if (!description)
    throw new CredentialStoreRefusalError(
      'Choose a device name and supported device kind.',
      'INVALID_PARAMS',
    );
  key?.spend();
  const id = uniqueId(store.personSessions);
  const refresh = secrets.issue();
  const timestamp = new Date(now).toISOString();
  const session: PersonSessionRecord = {
    id,
    principalId,
    principalGeneration: generation,
    ...description,
    createdAt: timestamp,
    lastRefreshedAt: timestamp,
    refreshExpiresAt: new Date(now + PERSON_REFRESH_LIFETIME_MS).toISOString(),
    revokedAt: null,
    refreshSecret: refresh.stored,
    ...source,
    ...(key ? { dpopJkt: key.jkt } : {}),
  };
  return grantAccess(
    { ...store, personSessions: [...store.personSessions, session] },
    session,
    'fsr_' + id + '_' + refresh.raw,
    now,
    secrets,
  );
}

export function refreshPersonSession(
  store: CredentialStore,
  refreshToken: string,
  now: number,
  secrets: SecretWork = inlineSecretWork,
  key?: SessionKeyProof,
): PersonSessionMutation<PersonSessionGrant> {
  const parsed = parsePersonSessionToken(refreshToken, 'fsr');
  const record = parsed && unendedPersonSession(store, parsed.id, now);
  if (!record || !parsed || !secrets.verify(parsed.secret, record.refreshSecret)) throw ended();
  // Paused is not ended: the client keeps its session and refreshes again once GitHub answers.
  const principal = store.principals.find((candidate) => candidate.id === record.principalId);
  const block = principal && authorityBlock(store, principal, now);
  if (block) throw authorityBlockError(block);
  assertSessionKey(record, key?.jkt);
  key?.spend();
  const session: PersonSessionRecord = {
    ...record,
    // The first refresh with a proof binds the session; whoever holds the token first wins.
    ...(key ? { dpopJkt: key.jkt } : {}),
    lastRefreshedAt: new Date(now).toISOString(),
    refreshExpiresAt: new Date(now + PERSON_REFRESH_LIFETIME_MS).toISOString(),
  };
  return grantAccess(
    {
      ...store,
      personSessions: store.personSessions.map((item) => (item.id === session.id ? session : item)),
    },
    session,
    refreshToken,
    now,
    secrets,
  );
}

/** Refuses a bound session without its own key. An unbound session accepts any key, or none. */
export function assertSessionKey(record: PersonSessionRecord, jkt: string | undefined): void {
  if (record.dpopJkt === undefined || record.dpopJkt === jkt) return;
  throw jkt === undefined
    ? new CredentialStoreRefusalError(
        'This sign-in is bound to a device key. Update this client, or sign in again.',
        'AUTH_DPOP_REQUIRED',
      )
    : new CredentialStoreRefusalError(
        'This sign-in is bound to another device key. Sign in again.',
        'AUTH_DPOP_KEY_MISMATCH',
      );
}

export function revokePersonSession(
  store: CredentialStore,
  actor: PersonSessionAuthority,
  sessionId: string,
  now: number,
): PersonSessionMutation<PersonDeviceSession> {
  assertPersonSessionAuthority(store, actor, now);
  const session = store.personSessions.find((record) => record.id === sessionId);
  if (
    !session ||
    session.principalId !== actor.principalId ||
    session.principalGeneration !== actor.principalGeneration
  )
    throw new CredentialStoreRefusalError(
      'This device does not belong to your person identity.',
      'AUTH_FORBIDDEN',
    );
  if (session.revokedAt !== null) return { next: store, result: personSessionInfo(session) };
  const revoked = { ...session, revokedAt: new Date(now).toISOString() };
  return {
    next: {
      ...store,
      personSessions: store.personSessions.map((record) =>
        record.id === sessionId ? revoked : record,
      ),
    },
    result: personSessionInfo(revoked),
  };
}

function assertPersonSessionAuthority(
  store: CredentialStore,
  actor: PersonSessionAuthority,
  now: number,
): void {
  const current = activePersonAccess(store, actor.accessId, now);
  if (
    !current ||
    current.session.id !== actor.sessionId ||
    current.session.principalId !== actor.principalId ||
    current.session.principalGeneration !== actor.principalGeneration
  )
    throw ended();
}

function grantAccess(
  store: CredentialStore,
  session: PersonSessionRecord,
  refreshToken: string,
  now: number,
  secrets: SecretWork,
): PersonSessionMutation<PersonSessionGrant> {
  const id = uniqueId(store.personAccessTokens);
  const access = secrets.issue();
  const expiresAt = new Date(now + PERSON_ACCESS_LIFETIME_MS).toISOString();
  const record: PersonAccessRecord = {
    id,
    sessionId: session.id,
    secret: access.stored,
    createdAt: new Date(now).toISOString(),
    expiresAt,
  };
  return {
    next: {
      ...store,
      personAccessTokens: [
        ...store.personAccessTokens.filter((access) => Date.parse(access.expiresAt) > now),
        record,
      ],
    },
    result: {
      session: personSessionInfo(session),
      refreshToken,
      accessToken: 'fsa_' + id + '_' + access.raw,
      accessExpiresAt: expiresAt,
    },
  };
}

function uniqueId(records: ReadonlyArray<{ id: string }>): string {
  let id = generateCredentialId();
  while (records.some((record) => record.id === id)) id = generateCredentialId();
  return id;
}

function ended(): CredentialStoreRefusalError {
  return new CredentialStoreRefusalError(
    'Your device sign-in has expired or was revoked. Sign in again.',
    'AUTH_SESSION_ENDED',
  );
}
