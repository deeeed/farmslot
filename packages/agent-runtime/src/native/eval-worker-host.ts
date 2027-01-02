// What a native eval trial's worker needs from the host its launch reaches. The gateway sends the
// eval capsule version it requires with each launch and resume, and it is checked on the host the
// client selected: a refresh, a retry, a resume or a replaced node can reach another host, or
// another release, than the one the trial was admitted on. An older gateway sends no version, so a
// blind launch then needs this node's own.
//
// Eval trial workers run in an isolated native host (`<root>/eval-host`) so unrelated active chat
// turns in the primary host never block evalCapsuleVersion upgrades.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import type { NativeSessionArchiveReceipt, NativeSessionInfo } from '@farmslot/protocol';

import {
  type NativeHostMetadata,
  nativeHostMetadata,
  nativeHostVersionSkew,
} from './host-runtime.js';
import {
  type HostIdentity,
  type HostRequest,
  NATIVE_HOST_EVAL_CAPSULE_VERSION,
  requestHost,
} from './ipc.js';
import { privateDirectory, privateRootDirectory } from './storage.js';
import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';

/** Subdirectory under a native session root that hosts isolated eval trial workers. */
export const NATIVE_EVAL_HOST_DIR = 'eval-host';
const EVAL_HOST_CLAIMS_DIR = 'eval-host-claims';

export type SessionHostOwner = 'primary' | 'eval';

export function evalHostRoot(root: string): string {
  return join(root, NATIVE_EVAL_HOST_DIR);
}

export function hasEvalHostState(root: string): boolean {
  const evalRoot = evalHostRoot(root);
  return (
    existsSync(join(evalRoot, 'host.json')) ||
    existsSync(join(evalRoot, 'sessions')) ||
    existsSync(join(evalRoot, 'archive')) ||
    existsSync(join(evalRoot, 'host.log'))
  );
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function claimFilePath(root: string, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return join(root, EVAL_HOST_CLAIMS_DIR, `${digest}.claim`);
}

function hasSessionArtifact(hostRoot: string, sessionId: string): boolean {
  return (
    existsSync(join(hostRoot, 'sessions', `${sessionId}.journal`)) ||
    existsSync(join(hostRoot, 'archive', `${sessionId}.journal`)) ||
    existsSync(join(hostRoot, 'sessions', 'cancelled-workers', `${sessionId}.json`))
  );
}

export function readSessionHostClaim(
  root: string,
  sessionId: string,
): SessionHostOwner | undefined {
  try {
    const raw = readFileSync(claimFilePath(root, sessionId), 'utf8').trim();
    return raw === 'eval' || raw === 'primary' ? raw : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Atomically persist the authoritative host owner (`'primary'` or `'eval'`) for `sessionId`
 * before IPC dispatch using an fsynced temp file + POSIX `linkSync` so concurrent `ensure`,
 * `NATIVE_WORKER_ENSURE`, and generationless `NATIVE_WORKER_CANCEL` (including across node
 * restarts and cancel-first races) always agree on one host.
 */
export function claimSessionHost(
  root: string,
  sessionId: string,
  desired: SessionHostOwner,
): SessionHostOwner {
  const existing = readSessionHostClaim(root, sessionId);
  if (existing) return existing;
  if (hasSessionArtifact(evalHostRoot(root), sessionId)) return 'eval';
  if (hasSessionArtifact(root, sessionId)) return 'primary';

  privateRootDirectory(root);
  const claimsDir = join(root, EVAL_HOST_CLAIMS_DIR);
  privateDirectory(claimsDir);
  const target = claimFilePath(root, sessionId);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, `${desired}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, target);
    fsyncDirectory(claimsDir);
    return desired;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const winner = readSessionHostClaim(root, sessionId);
      if (winner) return winner;
    }
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

type WorkerLaunchRequest = Extract<
  HostRequest,
  { method: typeof NATIVE_WORKER_ENSURE | typeof NATIVE_WORKER_RESUME }
>;

/** `evalCapsuleVersion`: only for a native eval trial's worker. */
export type WorkerLaunchArgs<Params> = [
  owner: string,
  params: Params,
  launch: NativeWorkerLaunch,
  evalCapsuleVersion?: number,
];

export function workerLaunchRequest<Method, Params extends { executionNodeId?: string }>(
  method: Method,
  executionNodeId: string,
  [owner, params, launch, evalCapsuleVersion]: WorkerLaunchArgs<Params>,
) {
  if (params.executionNodeId !== undefined && params.executionNodeId !== executionNodeId)
    throw new Error('Native worker targets another execution node');
  return { method, owner, params, launch, evalCapsuleVersion };
}

const isWorkerLaunch = (request: HostRequest): request is WorkerLaunchRequest =>
  request.method === NATIVE_WORKER_ENSURE || request.method === NATIVE_WORKER_RESUME;

/** The eval capsule version a launch needs; undefined when it is no eval trial's. */
const requiredEvalCapsule = ({ evalCapsuleVersion, launch }: WorkerLaunchRequest) =>
  evalCapsuleVersion ?? (launch.blind ? NATIVE_HOST_EVAL_CAPSULE_VERSION : undefined);

export function isEvalWorkerLaunchRequest(request: HostRequest): request is WorkerLaunchRequest {
  return isWorkerLaunch(request) && requiredEvalCapsule(request) !== undefined;
}

export function evalHostOwnsSession(
  root: string,
  sessionId: string,
  inFlightEvalSessions: ReadonlyMap<string, number>,
): boolean {
  if ((inFlightEvalSessions.get(sessionId) ?? 0) > 0) return true;
  const claim = readSessionHostClaim(root, sessionId);
  if (claim !== undefined) return claim === 'eval';
  return hasSessionArtifact(evalHostRoot(root), sessionId);
}

function requestSessionId(request: HostRequest): string | undefined {
  if (isWorkerLaunch(request) || request.method === 'ensure') return request.params.sessionId;
  if (request.method === 'continueWorker') return request.source.sessionId;
  if ('id' in request && typeof request.id === 'string') return request.id;
  return undefined;
}

/**
 * Resolve whether `request` belongs to the isolated eval host (`<root>/eval-host`), durably
 * claiming ownership before dispatch for reservations (`ensure`, worker ensure/resume, and
 * worker cancel) so concurrent races and restarts cannot split-brain across hosts.
 */
export function resolveEvalHostRouting(
  root: string,
  request: HostRequest,
  inFlightEvalSessions: ReadonlyMap<string, number>,
): boolean {
  if (request.method === 'ensure') {
    const id = request.params.sessionId;
    if (evalHostOwnsSession(root, id, inFlightEvalSessions)) {
      throw new Error('Reserved sessionId belongs to an isolated eval worker session');
    }
    const owner = claimSessionHost(root, id, 'primary');
    if (owner === 'eval') {
      throw new Error('Reserved sessionId belongs to an isolated eval worker session');
    }
    return false;
  }
  if (isWorkerLaunch(request)) {
    const id = request.params.sessionId;
    if (evalHostOwnsSession(root, id, inFlightEvalSessions)) return true;
    const desired: SessionHostOwner =
      requiredEvalCapsule(request) !== undefined ? 'eval' : 'primary';
    return claimSessionHost(root, id, desired) === 'eval';
  }
  if (request.method === NATIVE_WORKER_CANCEL) {
    if (evalHostOwnsSession(root, request.id, inFlightEvalSessions)) return true;
    return claimSessionHost(root, request.id, 'primary') === 'eval';
  }
  const id = requestSessionId(request);
  return id !== undefined && evalHostOwnsSession(root, id, inFlightEvalSessions);
}

/**
 * Merge primary and isolated eval host metadata for gateway/node reporting.
 * Eval capsule compatibility follows the isolated eval host (or this runtime when absent), so
 * active chat turns holding an older primary host never block eval trial admission.
 */
export function combinePrimaryAndEvalHostMetadata(
  primary: HostIdentity | undefined,
  evalHost: HostIdentity | undefined,
): NativeHostMetadata {
  const primaryMeta = nativeHostMetadata(primary);
  const evalMeta = nativeHostMetadata(evalHost);
  const hostUpdatePending = primaryMeta.hostUpdatePending || evalMeta.hostUpdatePending;
  const evalOnlyStale = Boolean(evalMeta.hostUpdatePending && !primaryMeta.hostUpdatePending);
  const hostRuntimeBuild = evalOnlyStale
    ? evalMeta.hostRuntimeBuild
    : (primaryMeta.hostRuntimeBuild ?? evalMeta.hostRuntimeBuild);
  const hostRuntimeVersion = evalOnlyStale
    ? evalMeta.hostRuntimeVersion
    : (primaryMeta.hostRuntimeVersion ?? evalMeta.hostRuntimeVersion);
  return {
    ...(hostRuntimeBuild !== undefined ? { hostRuntimeBuild } : {}),
    hostEvalCapsuleVersion: evalMeta.hostEvalCapsuleVersion,
    hostEvalCapsuleIncompatible: evalMeta.hostEvalCapsuleIncompatible,
    ...(hostUpdatePending
      ? {
          hostUpdatePending: true as const,
          ...(hostRuntimeVersion !== undefined ? { hostRuntimeVersion } : {}),
        }
      : {}),
  };
}

/** Refuses a trial worker that would start on a host with another eval capsule version. */
async function assertEvalCapsuleHost(
  request: HostRequest,
  host: HostIdentity,
  busy: readonly string[],
): Promise<void> {
  if (!isWorkerLaunch(request)) return;
  const required = requiredEvalCapsule(request);
  if (required === undefined || host.evalCapsuleVersion === required) return;
  // A worker the host already has is reconciled there. ENSURE never restarts one; RESUME does once
  // its process stopped.
  const { owner } = request;
  const id = request.params.sessionId;
  const listed = await requestHost<NativeSessionInfo[]>(host, { method: 'list', owner, id });
  const held = listed.find((session) => session.id === id);
  if (held && (request.method === NATIVE_WORKER_ENSURE || !held.processStopped)) return;
  throw nativeHostVersionSkew(
    host,
    busy,
    `The eval trial needs eval capsule version ${required}, the host has ${host.evalCapsuleVersion ?? 'none'}.`,
  );
}

/** Adds the host that answered a trial worker's launch, so the trial records the one that ran it. */
function withEvalWorkerHost<T>(request: HostRequest, host: HostIdentity, result: T): T {
  if (!isWorkerLaunch(request) || requiredEvalCapsule(request) === undefined) return result;
  const { hostRuntimeBuild, hostEvalCapsuleVersion, hostUpdatePending } = nativeHostMetadata(host);
  const { generation } = result as NativeSessionInfo;
  const nativeHost: NativeSessionInfo['nativeHost'] = {
    workerGeneration: generation,
    hostRuntimeBuild,
    hostEvalCapsuleVersion,
    hostUpdatePending: hostUpdatePending === true,
  };
  return { ...result, nativeHost };
}

/** Partition session archive IDs across primary and isolated eval hosts while preserving order. */
export async function archiveAcrossEvalHost(
  root: string,
  ids: string[],
  inFlightEvalSessions: ReadonlyMap<string, number>,
  archivePrimary: (primaryIds: string[]) => Promise<NativeSessionArchiveReceipt[]>,
  archiveEval: (evalIds: string[]) => Promise<NativeSessionArchiveReceipt[]>,
): Promise<NativeSessionArchiveReceipt[]> {
  const evalIds = ids.filter((id) => evalHostOwnsSession(root, id, inFlightEvalSessions));
  if (!evalIds.length) return archivePrimary(ids);
  const evalSet = new Set(evalIds);
  const primaryIds = ids.filter((id) => !evalSet.has(id));
  const [primaryReceipts, evalReceipts] = await Promise.all([
    primaryIds.length ? archivePrimary(primaryIds) : Promise.resolve([]),
    archiveEval(evalIds),
  ]);
  const byId = new Map(
    [...primaryReceipts, ...evalReceipts].map((receipt) => [receipt.sessionId, receipt]),
  );
  return ids.flatMap((id) => {
    const receipt = byId.get(id);
    return receipt ? [receipt] : [];
  });
}

/** `requestHost`, with the check and the host record of a trial worker's launch. */
export async function requestWork<T>(
  host: HostIdentity,
  request: HostRequest,
  busy: readonly string[],
): Promise<T> {
  await assertEvalCapsuleHost(request, host, busy);
  return withEvalWorkerHost(request, host, await requestHost<T>(host, request));
}
