// A member's machine from code to removal (ADR-084 slice 4). The saved record comes before every
// credential, so whatever a crash leaves behind, the next start knows what to revoke.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { WebSocket } from 'ws';

import {
  authorityBlock,
  type CredentialStore,
  CredentialStoreRefusalError,
  NodeEnrollmentWriter,
} from '@farmslot/credential-store';
import {
  isNodeEnrollmentDecisionParams,
  isNodeEnrollmentRedeemParams,
  type NodeEnrollment,
  type NodeEnrollmentDecisionResult,
  type NodeEnrollmentGrant,
  type NodeEnrollmentListResult,
  type Principal,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isIgnoredPoolFile, readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import { normalizeLocalName, type RawPoolJson } from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import { forgetPairing, livePairingRecord } from '../fleet/pairing-codes.js';
import { nodeEnrollmentsChanged } from '../member/notices.js';
import type { GatewayAuthRuntime } from '../security/auth.js';

import { takeEnrollmentRequest } from './codes.js';
import { poolFileOwner, removeRegisteredPool, writeRegisteredPool } from './pool-file.js';
import {
  addEnrollment,
  type EnrollmentEnd,
  type EnrollmentRecord,
  enrollmentRecords,
  liveEnrollment,
  liveEnrollments,
  loadEnrollmentRecords,
  updateEnrollment,
} from './records.js';

const ANSWER_LIMIT_MS = 24 * 60 * 60_000;
const CHECK_MS = 60_000;

/** Connections of machines that wait for an answer. They are in no registry of the fleet. */
const waiting = new Map<string, { ws: WebSocket; lastSeenAt: string }>();

function nameTaken(machine: string): GatewayMethodError {
  return new GatewayMethodError(
    'MACHINE_NAME_TAKEN',
    `The name ${machine} is taken on this gateway. Add the machine again with another name.`,
  );
}

/** Compares in one spelling against pool files, node credentials and enrollments other than `own`. */
function assertNamesFree(
  machine: string,
  slotIds: readonly string[],
  store: CredentialStore,
  own?: EnrollmentRecord,
) {
  // `isLocal` decides whether a command runs on the gateway itself, so no member may own such a name.
  if (isLocal(machine, machine) || isLocal(`${machine}.local`, machine)) throw nameTaken(machine);
  if (isIgnoredPoolFile(`${machine}.json`)) throw nameTaken(machine);
  const names = new Set<string>();
  const slots = new Set<string>();
  for (const { pool, file } of readPoolFiles<Partial<RawPoolJson>>(
    currentFarmPaths('gateway').pool,
  )) {
    for (const name of [
      pool.machine,
      pool.host,
      file
        .split('/')
        .pop()
        ?.replace(/\.json$/u, ''),
    ])
      if (typeof name === 'string') names.add(normalizeLocalName(name));
    for (const slot of pool.slots ?? []) slots.add(String(slot.id).toLowerCase());
  }
  for (const { id, subject } of store.principals)
    if (subject.type === 'node' && id !== own?.nodePrincipalId)
      names.add(normalizeLocalName(subject.machine));
  for (const record of liveEnrollments()) {
    if (record.nodePrincipalId === own?.nodePrincipalId) continue;
    names.add(record.machine);
    for (const id of record.slotIds) slots.add(id);
  }
  if (
    names.has(machine) ||
    poolFileOwner(machine) !== undefined ||
    slotIds.some((id) => slots.has(id))
  )
    throw nameTaken(machine);
}

/** The machine side of a code. Nobody is signed in here: the code is the whole authority. */
export function redeemNodeEnrollment(
  value: unknown,
  runtime: GatewayAuthRuntime,
  transportProtected: boolean,
): NodeEnrollmentGrant {
  if (!isNodeEnrollmentRedeemParams(value))
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Redeeming needs the code, the OS and a home folder without spaces or shell characters.',
    );
  if (!transportProtected)
    throw new GatewayMethodError(
      'TRANSPORT_NOT_PROTECTED',
      'The gateway sends a machine its credential only over TLS. Join through its wss:// address.',
    );
  const { code, authority } = livePairingRecord(value.code);
  if (authority.kind !== 'node-enrollment')
    throw new GatewayMethodError('PAIRING_FAILED', 'This code does not add a machine.');
  forgetPairing(code);
  const request = takeEnrollmentRequest(code);
  if (!request) throw new GatewayMethodError('PAIRING_FAILED', 'The code is invalid or expired.');
  const { machine, login } = request;
  const checkouts = request.checkouts.map(({ project, path }) => ({
    project,
    path: path.replace(/^~(?=\/)/u, value.homeDir),
  }));
  const { projects } = currentFarmPaths('gateway');
  const unknown = checkouts.find(
    ({ project }) => !existsSync(join(projects, project, 'project.json')),
  );
  if (unknown)
    throw new GatewayMethodError(
      'UNKNOWN_PROJECT',
      `This gateway has no project ${unknown.project}. Add the machine again without it.`,
    );
  // The owner's own earlier attempt that never connected gives its name up.
  const abandoned = liveEnrollment({ machine });
  if (
    abandoned?.state === 'joining' &&
    abandoned.owner.principalId === authority.ownerPrincipalId &&
    abandoned.owner.generation === authority.ownerGeneration
  )
    endEnrollment(runtime, abandoned, 'incomplete');
  const slotIds = checkouts.map((_, index) => `${machine}-${index + 1}`);
  const owner = { principalId: authority.ownerPrincipalId, generation: authority.ownerGeneration };
  try {
    const { secret } = new NodeEnrollmentWriter(runtime.store).enroll(
      machine,
      owner,
      ({ principalId, credentialId }, store) => {
        assertNamesFree(machine, slotIds, store);
        addEnrollment({
          machine,
          owner: { ...owner, login },
          os: value.os,
          checkouts,
          slotIds,
          nodePrincipalId: principalId,
          credentialId,
          state: 'joining',
          requestedAt: new Date().toISOString(),
        });
      },
    );
    return { machine, credential: secret, ownerPrincipalId: owner.principalId, nodeLink: true };
  } catch (error) {
    // The record may have been saved and the credential not. Nobody holds a secret, so it ends now.
    const saved = liveEnrollment({ machine });
    if (saved?.state === 'joining' && saved.owner.principalId === owner.principalId)
      endEnrollment(runtime, saved, 'incomplete');
    if (error instanceof CredentialStoreRefusalError)
      throw new GatewayMethodError(error.diagnostic ?? 'PAIRING_FAILED', error.message);
    throw error;
  }
}

/** Access goes first: a crash after it leaves only files that the next start removes. */
function endEnrollment(
  runtime: GatewayAuthRuntime,
  record: EnrollmentRecord,
  reason: EnrollmentEnd,
): void {
  new NodeEnrollmentWriter(runtime.store).remove(record.nodePrincipalId);
  const ended = updateEnrollment(record.nodePrincipalId, {
    state: 'ended',
    endedAt: new Date().toISOString(),
    endedBecause: reason,
  });
  waiting.get(record.nodePrincipalId)?.ws.close(1008, 'enrollment ended');
  waiting.delete(record.nodePrincipalId);
  removeRegisteredPool(ended);
  console.log(`[enrollment] ${record.machine} ended: ${reason}`);
  nodeEnrollmentsChanged();
}

/** Closes an approved machine's waiting connection: it comes back and registers like any node. */
function registerNow(record: EnrollmentRecord): void {
  waiting.get(record.nodePrincipalId)?.ws.close(1012, 'approved');
}

function hasCredential(store: CredentialStore, record: EnrollmentRecord): boolean {
  return (
    store.principals.some(({ id }) => id === record.nodePrincipalId) &&
    store.credentials.some(
      ({ principalId, revokedAt }) => principalId === record.nodePrincipalId && revokedAt === null,
    )
  );
}

/** False when an operator took the machine's file or a slot name after the pool file went missing. */
function restorePool(record: EnrollmentRecord, store: CredentialStore): boolean {
  const holder = poolFileOwner(record.machine);
  if (holder !== undefined) return holder === record.nodePrincipalId;
  try {
    assertNamesFree(record.machine, record.slotIds, store, record);
  } catch (error) {
    // The operator's machine keeps the name, and the member adds theirs again under another one.
    if (error instanceof GatewayMethodError && error.code === 'MACHINE_NAME_TAKEN') return false;
    throw error;
  }
  writeRegisteredPool(record);
  return true;
}

/** Ends what ran out or lost its credential, and makes the pool files agree with the records. */
export function reconcileEnrollments(
  runtime: GatewayAuthRuntime,
  options: { starting?: boolean; now?: number } = {},
): void {
  const { starting = false, now = Date.now() } = options;
  const store = runtime.store.snapshot();
  for (const record of liveEnrollments()) {
    if (record.state === 'joining' && starting) endEnrollment(runtime, record, 'incomplete');
    else if (!hasCredential(store, record)) endEnrollment(runtime, record, 'revoked');
    else if (record.state !== 'active') {
      if (now - Date.parse(record.requestedAt) >= ANSWER_LIMIT_MS)
        endEnrollment(runtime, record, 'expired');
    } else if (restorePool(record, store)) registerNow(record);
    else endEnrollment(runtime, record, 'incomplete');
  }
  if (!starting) return;
  for (const record of enrollmentRecords())
    if (record.state === 'ended') removeRegisteredPool(record);
}

/** Runs before the gateway accepts a connection. */
export function startNodeEnrollments(runtime: GatewayAuthRuntime): () => void {
  loadEnrollmentRecords();
  reconcileEnrollments(runtime, { starting: true });
  const timer = setInterval(() => {
    try {
      reconcileEnrollments(runtime);
    } catch (error) {
      // Nothing was approved by this failure, and the next pass tries the same records again.
      console.error(`[enrollment] check failed: ${(error as Error).message}`);
    }
  }, CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Keeps a machine without approval out of the fleet: it is told to wait, and this gateway sends it
 * nothing else. Returns false for a machine that may register.
 */
export function holdUnapprovedNode(
  principal: Principal | undefined,
  ws: WebSocket,
  runtimeVersion: string | undefined,
): boolean {
  if (principal?.subject.type !== 'node' || !principal.subject.registered) return false;
  const record = liveEnrollment({ nodePrincipalId: principal.id });
  if (!record)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `This gateway holds no enrollment for ${principal.subject.machine}.`,
      { userAction: 'Add the machine again from Command Center.' },
    );
  if (record.state === 'active') return false;
  const version = typeof runtimeVersion === 'string' ? runtimeVersion.slice(0, 100) : undefined;
  if (record.state === 'joining' || (version && version !== record.runtimeVersion))
    updateEnrollment(record.nodePrincipalId, {
      state: 'pending',
      ...(version ? { runtimeVersion: version } : {}),
    });
  const previous = waiting.get(record.nodePrincipalId);
  waiting.set(record.nodePrincipalId, { ws, lastSeenAt: new Date().toISOString() });
  if (previous?.ws !== ws) {
    previous?.ws.close(1008, 'replaced');
    ws.once('close', () => {
      if (waiting.get(record.nodePrincipalId)?.ws !== ws) return;
      waiting.delete(record.nodePrincipalId);
      nodeEnrollmentsChanged();
    });
  }
  nodeEnrollmentsChanged();
  return true;
}

function describe(record: EnrollmentRecord, store: CredentialStore): NodeEnrollment {
  const { machine, owner, os, checkouts, requestedAt, runtimeVersion, nodePrincipalId } = record;
  const person = store.principals.find(({ id }) => id === owner.principalId);
  const paused = !person || authorityBlock(store, person, Date.now()) !== undefined;
  const held = waiting.get(nodePrincipalId);
  return {
    machine,
    state: paused || record.state === 'ended' ? 'suspended' : record.state,
    owner,
    os,
    checkouts,
    requestedAt,
    online: held !== undefined || getNode(machine) !== undefined,
    ...(runtimeVersion ? { runtimeVersion } : {}),
    ...(held ? { lastSeenAt: held.lastSeenAt } : {}),
  };
}

export function listNodeEnrollments(runtime: GatewayAuthRuntime): NodeEnrollmentListResult {
  const store = runtime.store.snapshot();
  return { enrollments: liveEnrollments().map((record) => describe(record, store)) };
}

function requiredEnrollment(value: unknown): EnrollmentRecord {
  if (!isNodeEnrollmentDecisionParams(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Name the machine, and nothing else.');
  const record = liveEnrollment(value);
  if (!record)
    throw new GatewayMethodError('NOT_FOUND', `No member machine is named ${value.machine}.`);
  return record;
}

export function approveNodeEnrollment(
  value: unknown,
  runtime: GatewayAuthRuntime,
  admin: Principal,
): NodeEnrollmentDecisionResult {
  const record = requiredEnrollment(value);
  if (record.state !== 'pending')
    throw new GatewayMethodError(
      'CONFLICT',
      record.state === 'active'
        ? `${record.machine} is already approved.`
        : `${record.machine} has not connected yet, so there is nothing to approve.`,
    );
  const store = runtime.store.snapshot();
  if (!hasCredential(store, record) || describe(record, store).state === 'suspended')
    throw new GatewayMethodError('CONFLICT', `The owner of ${record.machine} has no access now.`);
  // An operator may have added a pool or slot with one of these names while the machine waited.
  assertNamesFree(record.machine, record.slotIds, store, record);
  const approved = updateEnrollment(record.nodePrincipalId, {
    state: 'active',
    approvedByPrincipalId: admin.id,
  });
  writeRegisteredPool(approved);
  registerNow(approved);
  nodeEnrollmentsChanged();
  return { machine: record.machine };
}

/** Refuses a machine that waits, or takes access from one that was approved. */
export function revokeNodeEnrollment(
  value: unknown,
  runtime: GatewayAuthRuntime,
): NodeEnrollmentDecisionResult {
  const record = requiredEnrollment(value);
  endEnrollment(runtime, record, record.state === 'active' ? 'revoked' : 'refused');
  return { machine: record.machine };
}

/** Called by the machine itself: its credential says which one it is. */
export function leaveNodeEnrollment(
  node: Principal,
  runtime: GatewayAuthRuntime,
): NodeEnrollmentDecisionResult {
  const record = liveEnrollment({ nodePrincipalId: node.id });
  if (!record)
    throw new GatewayMethodError('NOT_FOUND', 'Only a machine that joined with a code can leave.');
  endEnrollment(runtime, record, 'left');
  return { machine: record.machine };
}
