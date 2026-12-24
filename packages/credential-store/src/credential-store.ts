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

import { deepFreeze, isRacyStamp, type Principal, type RoleBinding } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isCredentialStoreLockHeld } from './credential-lock-state.js';
import { withCredentialLock } from './credential-store-lock.js';
import { validateCredentialStore } from './credential-store-validation.js';
import {
  externalIdentityOf,
  type ExternalIdentityRecord,
  type GitHubOrganizationBinding,
} from './external-identities.js';
import { assertNoLiveGatewaysUnlocked } from './gateway-presence.js';
import type { PersonAccessRecord, PersonSessionRecord } from './person-sessions.js';

export { validateCredentialStore } from './credential-store-validation.js';
export { VIRTUAL_PRINCIPAL_IDS } from './virtual-principals.js';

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
  /**
   * Version 3 is a store bound to a GitHub organization (ADR-084). `farmslot org init` upgrades it
   * while every gateway is stopped; a gateway that cannot read suspensions then refuses the store.
   * A store without GitHub sign-in stays at version 2 and works with older releases.
   */
  schemaVersion: 2 | 3;
  personSessions: PersonSessionRecord[];
  personAccessTokens: PersonAccessRecord[];
  personPasswords?: PersonPasswordRecord[];
  organization?: GitHubOrganizationBinding;
  externalIdentities?: ExternalIdentityRecord[];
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

/** Credentials that can administer the gateway now. A suspended admin's cannot. */
export function activeAdminCredentialCount(store: CredentialStore): number {
  const principals = new Map(store.principals.map((principal) => [principal.id, principal]));
  return store.credentials.filter((credential) => {
    if (credential.revokedAt !== null) return false;
    const principal = principals.get(credential.principalId);
    return (
      principal !== undefined &&
      principal.roles.some(isGlobalAdminBinding) &&
      externalIdentityOf(store, principal)?.status !== 'suspended'
    );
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
  // A suspension changes a person's authority without touching their principal record.
  const suspended = (store: CredentialStore) =>
    new Set(
      store.externalIdentities
        ?.filter((record) => record.status === 'suspended')
        .map((record) => record.principalId),
    );
  const [previousSuspended, nextSuspended] = [suspended(previous), suspended(next)];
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
        previousSuspended.has(id) !== nextSuspended.has(id) ||
        JSON.stringify(previousPrincipals.get(id) ?? null) !==
          JSON.stringify(nextPrincipals.get(id) ?? null),
    ),
    activationLatched: previous.activatedAt === null && next.activatedAt !== null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
