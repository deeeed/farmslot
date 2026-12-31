import {
  isRole,
  parsePersonDeviceDescription,
  type Principal,
  type PrincipalSubject,
} from '@farmslot/protocol';
import { SHA256_BASE64URL } from '@farmslot/protocol/dpop';

import type {
  CredentialRecord,
  CredentialStore,
  PersonPasswordRecord,
  StoredSecret,
} from './credential-store.js';
import { validateGitHubIdentityState } from './external-identity-validation.js';
import type { PersonAccessRecord, PersonSessionRecord } from './person-sessions.js';
import { VIRTUAL_PRINCIPAL_IDS } from './virtual-principals.js';

export function validateCredentialStore(
  value: unknown,
  path: string,
): asserts value is CredentialStore {
  if (!isRecord(value)) fail(path, 'expected an object');
  if (value.schemaVersion !== 2 && value.schemaVersion !== 3) {
    fail(path, `unsupported schemaVersion ${String(value.schemaVersion)}`);
  }
  if (value.activatedAt !== null && typeof value.activatedAt !== 'string') {
    fail(path, 'activatedAt must be an ISO-8601 string or null');
  }
  if (typeof value.activatedAt === 'string' && !isIsoUtc(value.activatedAt)) {
    fail(path, 'activatedAt must be an ISO-8601 UTC string');
  }
  if (!Array.isArray(value.principals) || !Array.isArray(value.credentials)) {
    fail(path, 'principals and credentials must be arrays');
  }
  value.principals.forEach((principal, index) => validatePrincipal(principal, path, index));
  value.credentials.forEach((credential, index) => validateCredential(credential, path, index));
  assertUniqueIds(value.principals, path, 'principal');
  assertUniqueIds(value.credentials, path, 'credential');
  validateRetiredIds(value, value.principals, value.credentials, path);
  const principals = value.principals as Principal[];
  validateGitHubIdentityState(value, principals, (detail) => fail(path, detail));
  validateGenerations(value.principalIdReuses, principals, path);
  if (!Array.isArray(value.personSessions) || !Array.isArray(value.personAccessTokens))
    fail(path, 'personSessions and personAccessTokens must be arrays');
  value.personSessions.forEach((record, index) => validatePersonSession(record, path, index));
  value.personAccessTokens.forEach((record, index) => validatePersonAccess(record, path, index));
  assertUniqueIds(value.personSessions, path, 'person session');
  assertUniqueIds(value.personAccessTokens, path, 'person access');
  if (value.personPasswords !== undefined) {
    if (!Array.isArray(value.personPasswords)) fail(path, 'personPasswords must be an array');
    value.personPasswords.forEach((record, index) => validatePersonPassword(record, path, index));
    const owners = value.personPasswords.map((record: PersonPasswordRecord) => record.principalId);
    if (new Set(owners).size !== owners.length)
      fail(path, 'personPasswords has more than one password for a principal');
  }
  const sessionIds = new Set(value.personSessions.map((record) => record.id));
  if (value.personAccessTokens.some((record) => !sessionIds.has(record.sessionId)))
    fail(path, 'person access record has no device session');
  validateNativeOwners(principals, path);
}

function validateRetiredIds(
  value: Record<string, unknown>,
  principals: Array<{ id: string }>,
  credentials: Array<{ id: string }>,
  path: string,
): void {
  for (const key of ['retiredPrincipalIds', 'retiredCredentialIds'] as const) {
    const ids = value[key];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim()))
      fail(path, `${key} must contain nonempty ids`);
    if (new Set(ids).size !== ids.length) fail(path, `${key} contains duplicate ids`);
    const records = key === 'retiredPrincipalIds' ? principals : credentials;
    if (records.some((record) => ids.includes(record.id)))
      fail(path, `${key} contains an id that still has a record`);
  }
}

function validateGenerations(reuses: unknown, principals: Principal[], path: string): void {
  if (reuses !== undefined) {
    if (
      !Array.isArray(reuses) ||
      reuses.some(
        (entry) =>
          !isRecord(entry) ||
          typeof entry.principalId !== 'string' ||
          !entry.principalId.trim() ||
          (VIRTUAL_PRINCIPAL_IDS as readonly string[]).includes(entry.principalId) ||
          !Number.isSafeInteger(entry.generation) ||
          (entry.generation as number) < 1 ||
          typeof entry.reusedAt !== 'string' ||
          !isIsoUtc(entry.reusedAt),
      )
    )
      fail(
        path,
        'principalIdReuses must contain principal ids, generations and ISO-8601 UTC timestamps',
      );
  }
  const generations = new Map<string, number>();
  for (const reuse of (reuses ?? []) as NonNullable<CredentialStore['principalIdReuses']>) {
    if (reuse.generation !== (generations.get(reuse.principalId) ?? 0) + 1)
      fail(path, 'principalIdReuses generations must increase sequentially per principal');
    generations.set(reuse.principalId, reuse.generation);
  }
  for (const principal of principals) {
    if ((principal.generation ?? 0) !== (generations.get(principal.id) ?? 0))
      fail(path, `principal '${principal.id}' generation does not match its reuse history`);
  }
}

function validateNativeOwners(principals: Principal[], path: string): void {
  const assignedMachines = new Set<string>();
  for (const principal of principals) {
    if (principal.subject.type !== 'node' || principal.subject.nativeOwnerPrincipalId === undefined)
      continue;
    const subject = principal.subject;
    const owner = principals.find((candidate) => candidate.id === subject.nativeOwnerPrincipalId);
    if (!owner || owner.subject.type === 'node' || principal.subject.machine === 'local')
      fail(path, `principal '${principal.id}' has an invalid native owner assignment`);
    if (assignedMachines.has(principal.subject.machine))
      fail(
        path,
        `native machine '${principal.subject.machine}' has more than one assigned principal`,
      );
    assignedMachines.add(principal.subject.machine);
  }
}

function validatePrincipal(
  value: unknown,
  path: string,
  index: number,
): asserts value is Principal {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    !Array.isArray(value.roles)
  ) {
    fail(path, `principal[${index}] is invalid`);
  }
  if ((VIRTUAL_PRINCIPAL_IDS as readonly string[]).includes(value.id)) {
    fail(path, `principal[${index}] uses reserved virtual id '${value.id}'`);
  }
  validateSubject(value.subject, path, index);
  if (
    value.generation !== undefined &&
    (!Number.isSafeInteger(value.generation) || (value.generation as number) < 1)
  )
    fail(path, `principal[${index}].generation must be a positive safe integer`);
  value.roles.forEach((binding, bindingIndex) => {
    if (
      !isRecord(binding) ||
      !isRole(binding.role) ||
      !isRecord(binding.scope) ||
      binding.scope.kind !== 'global' ||
      // GitHub never grants admin.
      (binding.source !== undefined && (binding.source !== 'github' || binding.role === 'admin'))
    ) {
      fail(path, `principal[${index}].roles[${bindingIndex}] is invalid`);
    }
  });
  if (value.subject.type === 'node' && value.roles.length > 0) {
    fail(path, `principal[${index}] is a node subject and must have roles: []`);
  }
}

function validateSubject(
  value: unknown,
  path: string,
  index: number,
): asserts value is PrincipalSubject {
  if (!isRecord(value) || typeof value.displayName !== 'string') {
    fail(path, `principal[${index}].subject is invalid`);
  }
  if (value.type === 'person' || value.type === 'service') return;
  if (value.type === 'node' && typeof value.machine === 'string' && value.machine.length > 0) {
    if (
      value.nativeOwnerPrincipalId !== undefined &&
      (typeof value.nativeOwnerPrincipalId !== 'string' || !value.nativeOwnerPrincipalId.trim())
    )
      fail(path, `principal[${index}].subject native owner is invalid`);
    if (
      value.registered !== undefined &&
      (value.registered !== true || value.nativeOwnerPrincipalId === undefined)
    )
      fail(path, `principal[${index}].subject registration is invalid`);
    return;
  }
  fail(path, `principal[${index}].subject has an unknown or incomplete type`);
}

function validateCredential(
  value: unknown,
  path: string,
  index: number,
): asserts value is CredentialRecord {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.principalId !== 'string' ||
    typeof value.displayName !== 'string' ||
    (value.origin !== 'issued' && value.origin !== 'paired') ||
    typeof value.createdAt !== 'string' ||
    !isIsoUtc(value.createdAt) ||
    (value.revokedAt !== null &&
      (typeof value.revokedAt !== 'string' || !isIsoUtc(value.revokedAt))) ||
    !isStoredSecret(value.secret)
  ) {
    fail(path, `credential[${index}] is invalid`);
  }
}

function isStoredSecret(value: unknown): value is StoredSecret {
  return (
    isRecord(value) &&
    value.scheme === 'scrypt-v1' &&
    typeof value.salt === 'string' &&
    typeof value.hash === 'string'
  );
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
}

/** The optional fields: what the session came from, and the device key it is bound to. */
function validSessionOrigin(value: Record<string, unknown>): boolean {
  const { sourceCredentialId, externalIdentityId, dpopJkt } = value;
  return (
    (sourceCredentialId === undefined ||
      (typeof sourceCredentialId === 'string' && sourceCredentialId !== '')) &&
    (externalIdentityId === undefined || validSessionId(externalIdentityId)) &&
    (dpopJkt === undefined || (typeof dpopJkt === 'string' && SHA256_BASE64URL.test(dpopJkt)))
  );
}

function validatePersonSession(
  value: unknown,
  path: string,
  index: number,
): asserts value is PersonSessionRecord {
  if (
    !isRecord(value) ||
    !validSessionId(value.id) ||
    typeof value.principalId !== 'string' ||
    !value.principalId ||
    typeof value.principalGeneration !== 'number' ||
    !Number.isSafeInteger(value.principalGeneration) ||
    value.principalGeneration < 0 ||
    !parsePersonDeviceDescription(value) ||
    typeof value.createdAt !== 'string' ||
    !isIsoUtc(value.createdAt) ||
    typeof value.lastRefreshedAt !== 'string' ||
    !isIsoUtc(value.lastRefreshedAt) ||
    typeof value.refreshExpiresAt !== 'string' ||
    !isIsoUtc(value.refreshExpiresAt) ||
    (value.revokedAt !== null &&
      (typeof value.revokedAt !== 'string' || !isIsoUtc(value.revokedAt))) ||
    !isStoredSecret(value.refreshSecret) ||
    !validSessionOrigin(value)
  )
    fail(path, 'personSessions[' + index + '] is invalid');
}

function validatePersonAccess(
  value: unknown,
  path: string,
  index: number,
): asserts value is PersonAccessRecord {
  if (
    !isRecord(value) ||
    !validSessionId(value.id) ||
    !validSessionId(value.sessionId) ||
    !isStoredSecret(value.secret) ||
    typeof value.createdAt !== 'string' ||
    !isIsoUtc(value.createdAt) ||
    typeof value.expiresAt !== 'string' ||
    !isIsoUtc(value.expiresAt)
  )
    fail(path, 'personAccessTokens[' + index + '] is invalid');
}

function validatePersonPassword(
  value: unknown,
  path: string,
  index: number,
): asserts value is PersonPasswordRecord {
  if (
    !isRecord(value) ||
    typeof value.principalId !== 'string' ||
    !value.principalId ||
    typeof value.principalGeneration !== 'number' ||
    !Number.isSafeInteger(value.principalGeneration) ||
    value.principalGeneration < 0 ||
    !isStoredSecret(value.secret) ||
    typeof value.setAt !== 'string' ||
    !isIsoUtc(value.setAt)
  )
    fail(path, 'personPasswords[' + index + '] is invalid');
}

function isIsoUtc(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) && !Number.isNaN(Date.parse(value))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertUniqueIds(
  records: Array<{ id: string }>,
  path: string,
  kind: 'principal' | 'credential' | 'person session' | 'person access',
): void {
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.id)) fail(path, `duplicate ${kind} id '${record.id}'`);
    seen.add(record.id);
  }
}

function fail(path: string, detail: string): never {
  throw new Error(`Invalid credential store ${path}: ${detail}`);
}
