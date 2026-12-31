import {
  type GatewaySignInMethods,
  isPairingCodeShape,
  type PersonDeviceDescription,
  type PersonSessionGrant,
  type Principal,
} from '@farmslot/protocol';

import { hashSecret, hashSecretAsync, sameStoredSecret } from './credential-secret.js';
import type { CredentialStore, PersonPasswordRecord, StoredSecret } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import {
  issuePersonSession,
  type PersonSessionMutation,
  type SessionKeyProof,
} from './person-sessions.js';
import { inlineSecretWork, type SecretWork } from './secret-work.js';

export const PERSON_PASSWORD_MIN_LENGTH = 10;
export const PERSON_PASSWORD_MAX_LENGTH = 1024;

export interface PersonPasswordExchange {
  password: string;
  principalId?: string;
  device: PersonDeviceDescription;
  key?: SessionKeyProof;
}

/** Hashed once per process: a sign-in naming no password still derives, so timing hides who has one. */
let decoy: StoredSecret | undefined;
export function decoyPasswordSecret(): StoredSecret {
  decoy ??= hashSecret('farmslot-decoy-password');
  return decoy;
}

/** Servers hash the decoy off the event loop before their first password sign-in. */
export async function primeDecoyPasswordSecret(): Promise<StoredSecret> {
  decoy ??= await hashSecretAsync('farmslot-decoy-password');
  return decoy;
}

export function assertPersonPassword(password: string): void {
  if (password.length < PERSON_PASSWORD_MIN_LENGTH)
    throw new CredentialStoreRefusalError(
      `Choose a password of at least ${PERSON_PASSWORD_MIN_LENGTH} characters.`,
      'INVALID_PARAMS',
    );
  if (password.length > PERSON_PASSWORD_MAX_LENGTH)
    throw new CredentialStoreRefusalError(
      `Choose a password of at most ${PERSON_PASSWORD_MAX_LENGTH} characters.`,
      'INVALID_PARAMS',
    );
  // HTML <input type="password"> strips CR/LF and the interactive CLI prompt drops control
  // characters (< 0x20, 0x7f..0x9f), so reject any control character here to keep saved passwords
  // enterable across all clients.
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(password))
    throw new CredentialStoreRefusalError(
      'Choose a password without line breaks or control characters.',
      'INVALID_PARAMS',
    );
  // The clients' one sign-in field reads blank input as empty and `fs_…` as a token.
  if (!password.trim())
    throw new CredentialStoreRefusalError(
      'Choose a password that is not only spaces.',
      'INVALID_PARAMS',
    );
  if (password.trim().startsWith('fs_'))
    throw new CredentialStoreRefusalError(
      'Choose a password that does not start with fs_; that prefix marks a token.',
      'INVALID_PARAMS',
    );
  // A pairing code may cross a plain connection; a password shaped like one would follow it.
  if (isPairingCodeShape(password))
    throw new CredentialStoreRefusalError(
      'Choose a password that is not 32 letters, digits, - or _; that shape marks a pairing code.',
      'INVALID_PARAMS',
    );
}

/**
 * Active password holders by principal id, built once per store value: a projection or a
 * mutation's freshly read store is never changed in place, so the index cannot go stale.
 */
const activeIndexes = new WeakMap<CredentialStore, Map<string, PersonPasswordRecord>>();

function activePasswordIndex(store: CredentialStore): Map<string, PersonPasswordRecord> {
  let index = activeIndexes.get(store);
  if (index) return index;
  index = new Map();
  if (store.personPasswords?.length) {
    const principals = new Map(store.principals.map((principal) => [principal.id, principal]));
    for (const record of store.personPasswords) {
      const principal = principals.get(record.principalId);
      if (
        principal?.subject.type === 'person' &&
        (principal.generation ?? 0) === record.principalGeneration
      )
        index.set(record.principalId, record);
    }
  }
  activeIndexes.set(store, index);
  return index;
}

/** Passwords whose person principal still exists at the generation that set them. */
export function activePersonPasswords(store: CredentialStore): PersonPasswordRecord[] {
  return [...activePasswordIndex(store).values()];
}

/** The unauthenticated sign-in hint. It names no principal. */
export function gatewaySignInMethods(store: CredentialStore): GatewaySignInMethods {
  const passwords = activePasswordIndex(store).size;
  return {
    passwordEnabled: passwords > 0,
    passwordRequiresUsername: passwords > 1,
    pairingEnabled: store.activatedAt !== null,
    ...(store.organization ? { githubOrganization: store.organization.login } : {}),
  };
}

/** The password record a sign-in checks, or undefined when none can match. */
export function personPasswordCandidate(
  store: CredentialStore,
  principalId: string | undefined,
): PersonPasswordRecord | undefined {
  const index = activePasswordIndex(store);
  if (principalId !== undefined) return index.get(principalId);
  if (index.size > 1)
    throw new CredentialStoreRefusalError(
      'More than one person can sign in with a password here. Enter your username too.',
      'PRINCIPAL_REQUIRED',
    );
  return index.values().next().value;
}

export function setPersonPassword(
  store: CredentialStore,
  principalId: string,
  password: string,
  now: number,
  secret: StoredSecret = hashSecret(password),
  expectedPrincipalGeneration?: number,
): PersonSessionMutation<PersonPasswordRecord> {
  assertPersonPassword(password);
  const principal = requiredPerson(store, principalId);
  if (
    expectedPrincipalGeneration !== undefined &&
    (principal.generation ?? 0) !== expectedPrincipalGeneration
  ) {
    throw new CredentialStoreRefusalError(
      `Principal '${principalId}' changed identity while setting its password. Run the command again for the current account.`,
    );
  }
  const record: PersonPasswordRecord = {
    principalId,
    principalGeneration: principal.generation ?? 0,
    secret,
    setAt: new Date(now).toISOString(),
  };
  return {
    next: {
      ...store,
      personPasswords: [
        ...(store.personPasswords ?? []).filter((entry) => entry.principalId !== principalId),
        record,
      ],
    },
    result: record,
  };
}

/** Removes password sign-in only. Pairing, issued credentials and existing device sessions stay. */
export function clearPersonPassword(
  store: CredentialStore,
  principalId: string,
  expectedPrincipalGeneration?: number,
): PersonSessionMutation<boolean> {
  const principal = requiredPerson(store, principalId);
  if (
    expectedPrincipalGeneration !== undefined &&
    (principal.generation ?? 0) !== expectedPrincipalGeneration
  ) {
    throw new CredentialStoreRefusalError(
      `Principal '${principalId}' changed identity while clearing its password. Run the command again with --principal for the current account.`,
    );
  }
  const remaining = (store.personPasswords ?? []).filter(
    (entry) => entry.principalId !== principalId,
  );
  if (remaining.length === (store.personPasswords ?? []).length)
    return { next: store, result: false };
  return { next: { ...store, personPasswords: remaining }, result: true };
}

/**
 * `candidatePrincipalId` is the holder chosen from the indexed projection before the lock. Under
 * the lock only that holder is revalidated, with early-exit lookups, never a whole-store index.
 * A second holder added meanwhile does not change who this password belongs to.
 */
export function exchangePersonPassword(
  store: CredentialStore,
  request: PersonPasswordExchange,
  candidatePrincipalId: string | undefined,
  now: number,
  secrets: SecretWork = inlineSecretWork,
): PersonSessionMutation<PersonSessionGrant> {
  const candidate =
    candidatePrincipalId === undefined
      ? undefined
      : currentPasswordRecord(store, candidatePrincipalId);
  // An unmatched name still derives once, against the decoy.
  const matched = secrets.verify(request.password, candidate?.secret ?? decoyPasswordSecret());
  if (!candidate || !matched)
    throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
  return issuePersonSession(
    store,
    candidate.principalId,
    candidate.principalGeneration,
    request.device,
    now,
    {},
    secrets,
  );
}

export interface VerifiedPersonPassword {
  principalId: string;
  principalGeneration: number;
  secret: StoredSecret;
}

export type VerifiedPasswordCommit =
  | { status: 'issued'; grant: PersonSessionGrant }
  | { status: 'stale'; candidate: PersonPasswordRecord };

/**
 * Commits an async-verified password exchange under the store lock without running scrypt inline.
 * When the stored hash or principal generation changed during verification, returns `stale` with
 * the current record so the caller can re-verify off the event loop.
 */
export function commitVerifiedPersonPassword(
  store: CredentialStore,
  verified: VerifiedPersonPassword,
  device: PersonDeviceDescription,
  now: number,
  secrets: SecretWork,
  key?: SessionKeyProof,
): PersonSessionMutation<VerifiedPasswordCommit> {
  const current = currentPasswordRecord(store, verified.principalId);
  if (!current) throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
  if (
    current.principalGeneration !== verified.principalGeneration ||
    !sameStoredSecret(current.secret, verified.secret)
  ) {
    return { next: store, result: { status: 'stale', candidate: current } };
  }
  const issued = issuePersonSession(
    store,
    current.principalId,
    current.principalGeneration,
    device,
    now,
    {},
    secrets,
    key,
  );
  return { next: issued.next, result: { status: 'issued', grant: issued.result } };
}

function currentPasswordRecord(
  store: CredentialStore,
  principalId: string,
): PersonPasswordRecord | undefined {
  const record = store.personPasswords?.find((entry) => entry.principalId === principalId);
  if (!record) return undefined;
  const principal = store.principals.find((entry) => entry.id === principalId);
  return principal?.subject.type === 'person' &&
    (principal.generation ?? 0) === record.principalGeneration
    ? record
    : undefined;
}

function requiredPerson(store: CredentialStore, principalId: string): Principal {
  const principal = store.principals.find((candidate) => candidate.id === principalId);
  if (!principal)
    throw new CredentialStoreRefusalError(`Principal '${principalId}' does not exist`);
  if (principal.subject.type !== 'person')
    throw new CredentialStoreRefusalError(
      `Principal '${principalId}' is not a person; only people sign in with a password.`,
      'AUTH_PERSON_REQUIRED',
    );
  return principal;
}
