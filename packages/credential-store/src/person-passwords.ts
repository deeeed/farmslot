import type {
  GatewaySignInMethods,
  PersonDeviceDescription,
  PersonSessionGrant,
  Principal,
} from '@farmslot/protocol';

import { hashSecret, hashSecretAsync } from './credential-secret.js';
import type { CredentialStore, PersonPasswordRecord, StoredSecret } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { issuePersonSession, type PersonSessionMutation } from './person-sessions.js';
import { inlineSecretWork, type SecretWork } from './secret-work.js';

export const PERSON_PASSWORD_MIN_LENGTH = 10;
export const PERSON_PASSWORD_MAX_LENGTH = 1024;

export interface PersonPasswordExchange {
  password: string;
  principalId?: string;
  device: PersonDeviceDescription;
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
}

/** Passwords whose person principal still exists at the generation that set them. */
export function activePersonPasswords(store: CredentialStore): PersonPasswordRecord[] {
  return (store.personPasswords ?? []).filter((record) => {
    const principal = store.principals.find((candidate) => candidate.id === record.principalId);
    return (
      principal?.subject.type === 'person' &&
      (principal.generation ?? 0) === record.principalGeneration
    );
  });
}

/** The unauthenticated sign-in hint. It names no principal. */
export function gatewaySignInMethods(store: CredentialStore): GatewaySignInMethods {
  const passwords = activePersonPasswords(store).length;
  return {
    passwordEnabled: passwords > 0,
    passwordRequiresUsername: passwords > 1,
    pairingEnabled: store.activatedAt !== null,
  };
}

/** The password record a sign-in checks, or undefined when none can match. */
export function personPasswordCandidate(
  store: CredentialStore,
  principalId: string | undefined,
): PersonPasswordRecord | undefined {
  const active = activePersonPasswords(store);
  if (principalId !== undefined) return active.find((record) => record.principalId === principalId);
  if (active.length > 1)
    throw new CredentialStoreRefusalError(
      'More than one person can sign in with a password here. Enter your username too.',
      'PRINCIPAL_REQUIRED',
    );
  return active[0];
}

export function setPersonPassword(
  store: CredentialStore,
  principalId: string,
  password: string,
  now: number,
  secret: StoredSecret = hashSecret(password),
): PersonSessionMutation<PersonPasswordRecord> {
  assertPersonPassword(password);
  const principal = requiredPerson(store, principalId);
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
): PersonSessionMutation<boolean> {
  requiredPerson(store, principalId);
  const remaining = (store.personPasswords ?? []).filter(
    (entry) => entry.principalId !== principalId,
  );
  if (remaining.length === (store.personPasswords ?? []).length)
    return { next: store, result: false };
  return { next: { ...store, personPasswords: remaining }, result: true };
}

export function exchangePersonPassword(
  store: CredentialStore,
  request: PersonPasswordExchange,
  now: number,
  secrets: SecretWork = inlineSecretWork,
): PersonSessionMutation<PersonSessionGrant> {
  const candidate = personPasswordCandidate(store, request.principalId);
  // Derive against a decoy when nothing matches, so a missing username costs the same as a wrong password.
  const matched = secrets.verify(request.password, candidate?.secret ?? decoyPasswordSecret());
  if (!candidate || !matched)
    throw new CredentialStoreRefusalError('Person sign-in failed.', 'AUTH_FAILED');
  return issuePersonSession(
    store,
    candidate.principalId,
    candidate.principalGeneration,
    request.device,
    now,
    undefined,
    secrets,
  );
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
