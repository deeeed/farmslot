import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  deepFreeze,
  isRacyStamp,
  parsePersonDeviceDescription,
  type Principal,
  type PrincipalSubject,
  type RoleBinding,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isCredentialStoreLockHeld } from './credential-lock-state.js';
import { withCredentialLock } from './credential-store-lock.js';
import { assertNoLiveGatewaysUnlocked } from './gateway-presence.js';
import type { PersonAccessRecord, PersonSessionRecord } from './person-sessions.js';

export const VIRTUAL_PRINCIPAL_IDS = ['local-admin', 'local-node', 'system'] as const;

export interface CredentialRecord {
  id: string;
  principalId: string;
  displayName: string;
  secret: StoredSecret;
  origin: 'issued' | 'paired';
  createdAt: string;
  revokedAt: string | null;
}

export interface StoredSecret {
  scheme: 'scrypt-v1';
  salt: string;
  hash: string;
}

/** A person's sign-in password. Kept beside, never inside, the principal: principal.list is public to admins. */
export interface PersonPasswordRecord {
  principalId: string;
  principalGeneration: number;
  secret: StoredSecret;
  setAt: string;
}

export interface CredentialStore {
  schemaVersion: 2;
  personSessions: PersonSessionRecord[];
  personAccessTokens: PersonAccessRecord[];
  personPasswords?: PersonPasswordRecord[];
  activatedAt: string | null;
  principals: Principal[];
  credentials: CredentialRecord[];
  retiredPrincipalIds?: string[];
  retiredCredentialIds?: string[];
  principalIdReuses?: { principalId: string; generation: number; reusedAt: string }[];
}

export interface CredentialStoreChange {
  revokedCredentialIds: string[];
  changedPrincipalIds: string[];
  activationLatched: boolean;
  revokedSessionIds?: string[];
}

interface FreshnessStamp {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}

export function credentialStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(currentFarmPaths('node', env).config, 'credentials.json');
}

export function emptyCredentialStore(): CredentialStore {
  return {
    schemaVersion: 2,
    activatedAt: null,
    principals: [],
    credentials: [],
    personSessions: [],
    personAccessTokens: [],
  };
}

/** One schema upgrade is shared by ordinary loading and explicit offline retirement. */
export function migrateCredentialStoreVersion(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return value.schemaVersion === 1
    ? { ...value, schemaVersion: 2, personSessions: [], personAccessTokens: [] }
    : value;
}

export function loadCredentialStore(path = credentialStorePath()): CredentialStore {
  if (!existsSync(path)) return emptyCredentialStore();
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A JSON.parse message quotes the input around the error: never echo it.
    throw new Error(`Unable to load credential store ${path}: not valid JSON`);
  }
  if (
    isRecord(parsed) &&
    (parsed.schemaVersion === 1 || parsed.schemaVersion === 2) &&
    Array.isArray(parsed.credentials) &&
    (parsed.schemaVersion === 1 ||
      parsed.credentials.some((record) => isRecord(record) && record.origin === 'env-migrated'))
  ) {
    const lockPath = join(dirname(path), 'credentials.lock');
    if (!isCredentialStoreLockHeld(lockPath)) {
      // Reread under the ordinary writer lock; a competing writer may have
      // changed more than the origin since the first read. Use this path's home.
      return withCredentialLock(() => loadCredentialStore(path), {
        FARMSLOT_HOME: dirname(path),
      });
    }
    if (parsed.schemaVersion === 1) {
      // Older gateways cannot read the new shape. Upgrade only while this home is idle.
      assertNoLiveGatewaysUnlocked({ FARMSLOT_HOME: dirname(path) });
    }
    const migrated = {
      ...migrateCredentialStoreVersion(parsed),
      credentials: parsed.credentials.map((record) =>
        isRecord(record) && record.origin === 'env-migrated'
          ? { ...record, origin: 'issued' }
          : record,
      ),
    };
    // Validate the whole candidate before writing; malformed survivors are not
    // repaired. This changes metadata only, never the accepted wire grammar.
    validateCredentialStore(migrated, path);
    saveCredentialStore(migrated, path);
    return migrated;
  }
  validateCredentialStore(parsed, path);
  return parsed;
}

export function saveCredentialStore(store: CredentialStore, path = credentialStorePath()): void {
  const lockPath = join(dirname(path), 'credentials.lock');
  if (!isCredentialStoreLockHeld(lockPath)) {
    throw new Error(`Refusing to write credential store ${path} without credentials.lock`);
  }
  validateCredentialStore(store, path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  invalidateCredentialReads();
}

export function activeAdminCredentialCount(store: CredentialStore): number {
  const principals = new Map(store.principals.map((principal) => [principal.id, principal]));
  return store.credentials.filter((credential) => {
    if (credential.revokedAt !== null) return false;
    const principal = principals.get(credential.principalId);
    return principal?.roles.some(isGlobalAdminBinding) ?? false;
  }).length;
}

export function isGlobalAdminBinding(binding: RoleBinding): boolean {
  return binding.role === 'admin' && binding.scope.kind === 'global';
}

// External changes are observed on the next read after this non-sliding 100 ms
// window. Local writes invalidate immediately, including other runtimes/path aliases.
const CREDENTIAL_STAMP_RECHECK_MS = 100;
interface CheckedCredentialStamp {
  stamp: FreshnessStamp | null;
  checkedAt: number;
  writeGeneration: number;
  trusted: boolean;
}
let credentialWriteGeneration = 0;
const checkedCredentialStamps = new Map<string, CheckedCredentialStamp>();
const readOnlySnapshots = new Map<
  string,
  {
    observation: CheckedCredentialStamp;
    store: Readonly<CredentialStore>;
  }
>();

function invalidateCredentialReads(): void {
  credentialWriteGeneration++;
  checkedCredentialStamps.clear();
  readOnlySnapshots.clear();
}

function observeCredentialStamp(path: string): CheckedCredentialStamp {
  const now = performance.now();
  const cached = checkedCredentialStamps.get(path);
  if (cached && now >= cached.checkedAt && now - cached.checkedAt < CREDENTIAL_STAMP_RECHECK_MS)
    return cached;
  const wallTime = Date.now();
  // Capture time before I/O: a slow stat/load must not extend the revocation window.
  const stamp = readStamp(path);
  const observation = {
    stamp,
    checkedAt: now,
    writeGeneration: credentialWriteGeneration,
    trusted: !(stamp && isRacyStamp(stamp.mtimeMs, wallTime)),
  };
  checkedCredentialStamps.set(path, observation);
  return observation;
}

function canReuseCredentialRead(
  previous: CheckedCredentialStamp,
  next: CheckedCredentialStamp,
): boolean {
  return (
    previous.writeGeneration === next.writeGeneration &&
    (previous === next ||
      (previous.trusted && next.trusted && stampsEqual(previous.stamp, next.stamp)))
  );
}

/**
 * Deep-frozen read-only projection. External changes are visible at the next
 * recheck, at most 100 ms after the last check; same-process saves invalidate now.
 * Racy stamps still force a reload at each recheck. Writers read disk under their lock.
 */
export function readCredentialStoreSnapshot(
  path = credentialStorePath(),
): Readonly<CredentialStore> {
  const observation = observeCredentialStamp(path);
  const cached = readOnlySnapshots.get(path);
  if (cached && canReuseCredentialRead(cached.observation, observation)) {
    cached.observation = observation;
    return cached.store;
  }
  const store = deepFreeze(loadCredentialStore(path));
  readOnlySnapshots.set(path, { observation, store });
  return store;
}

export class CredentialStoreRuntime {
  readonly path: string;
  private projection: CredentialStore;
  private observation: CheckedCredentialStamp;
  private readonly listeners = new Set<(change: CredentialStoreChange) => void>();

  constructor(readonly env: NodeJS.ProcessEnv = process.env) {
    this.path = credentialStorePath(env);
    this.projection = loadCredentialStore(this.path);
    this.observation = observeCredentialStamp(this.path);
  }

  /** A post-verification fence bypasses projection reuse, not the bounded stamp check. */
  ensureFresh(forceRead = false): void {
    const observation = observeCredentialStamp(this.path);
    if (!forceRead && canReuseCredentialRead(this.observation, observation)) {
      this.observation = observation;
      return;
    }
    const previous = this.projection;
    this.projection = loadCredentialStore(this.path);
    this.observation = observation;
    this.emit(diffStores(previous, this.projection));
  }

  reloadAfterWrite(): void {
    invalidateCredentialReads();
    this.ensureFresh(true);
  }

  snapshot(): CredentialStore {
    this.ensureFresh();
    return this.projection;
  }

  findCredential(credentialId: string): CredentialRecord | undefined {
    this.ensureFresh();
    return this.projection.credentials.find((credential) => credential.id === credentialId);
  }

  findPrincipal(principalId: string): Principal | undefined {
    this.ensureFresh();
    return this.projection.principals.find((principal) => principal.id === principalId);
  }

  isActivated(): boolean {
    this.ensureFresh();
    return this.projection.activatedAt !== null;
  }

  onChange(listener: (change: CredentialStoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: CredentialStoreChange): void {
    if (
      !change.activationLatched &&
      change.revokedCredentialIds.length === 0 &&
      change.changedPrincipalIds.length === 0 &&
      !change.revokedSessionIds?.length
    ) {
      return;
    }
    for (const listener of this.listeners) listener(change);
  }
}

export function validateCredentialStore(
  value: unknown,
  path: string,
): asserts value is CredentialStore {
  if (!isRecord(value)) fail(path, 'expected an object');
  if (value.schemaVersion !== 2) {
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
  for (const key of ['retiredPrincipalIds', 'retiredCredentialIds'] as const) {
    const ids = value[key];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim()))
      fail(path, `${key} must contain nonempty ids`);
    if (new Set(ids).size !== ids.length) fail(path, `${key} contains duplicate ids`);
    const records = key === 'retiredPrincipalIds' ? value.principals : value.credentials;
    if (records.some((record: { id: string }) => ids.includes(record.id)))
      fail(path, `${key} contains an id that still has a record`);
  }
  const principals = value.principals as Principal[];
  if (value.principalIdReuses !== undefined) {
    if (
      !Array.isArray(value.principalIdReuses) ||
      value.principalIdReuses.some(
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
  for (const reuse of (value.principalIdReuses ?? []) as NonNullable<
    CredentialStore['principalIdReuses']
  >) {
    if (reuse.generation !== (generations.get(reuse.principalId) ?? 0) + 1)
      fail(path, 'principalIdReuses generations must increase sequentially per principal');
    generations.set(reuse.principalId, reuse.generation);
  }
  for (const principal of principals) {
    if ((principal.generation ?? 0) !== (generations.get(principal.id) ?? 0))
      fail(path, `principal '${principal.id}' generation does not match its reuse history`);
  }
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
      (binding.role !== 'admin' && binding.role !== 'operator') ||
      !isRecord(binding.scope) ||
      binding.scope.kind !== 'global'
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
    (value.sourceCredentialId !== undefined &&
      (typeof value.sourceCredentialId !== 'string' || !value.sourceCredentialId))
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

function readStamp(path: string): FreshnessStamp | null {
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size };
}

function stampsEqual(a: FreshnessStamp | null, b: FreshnessStamp | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.mtimeMs === b.mtimeMs &&
      a.size === b.size)
  );
}

function diffStores(previous: CredentialStore, next: CredentialStore): CredentialStoreChange {
  const previousPrincipals = new Map(
    previous.principals.map((principal) => [principal.id, principal]),
  );
  const nextCredentials = new Map(next.credentials.map((record) => [record.id, record]));
  const nextPrincipals = new Map(next.principals.map((principal) => [principal.id, principal]));
  const nextSessions = new Map(next.personSessions.map((record) => [record.id, record]));
  const revokedSessionIds = previous.personSessions
    .filter(
      (record) =>
        !nextSessions.has(record.id) ||
        (record.revokedAt === null && nextSessions.get(record.id)?.revokedAt !== null),
    )
    .map((record) => record.id);
  return {
    ...(revokedSessionIds.length ? { revokedSessionIds } : {}),
    revokedCredentialIds: previous.credentials
      .filter(
        (record) =>
          !nextCredentials.has(record.id) ||
          (record.revokedAt === null && nextCredentials.get(record.id)?.revokedAt !== null),
      )
      .map((record) => record.id),
    changedPrincipalIds: [
      ...new Set([...previousPrincipals.keys(), ...nextPrincipals.keys()]),
    ].filter(
      (id) =>
        JSON.stringify(previousPrincipals.get(id) ?? null) !==
        JSON.stringify(nextPrincipals.get(id) ?? null),
    ),
    activationLatched: previous.activatedAt === null && next.activatedAt !== null,
  };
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
