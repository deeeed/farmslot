// What a native eval trial's worker needs from the host its launch reaches. The gateway sends the
// eval capsule version it requires with each launch and resume, and it is checked on the host the
// client selected: a refresh, a retry, a resume or a replaced node can reach another host, or
// another release, than the one the trial was admitted on. An older gateway sends no version, so a
// blind launch then needs this node's own.
//
// Eval trial workers run in an isolated native host (`<root>/eval-host`) so unrelated active chat
// turns in the primary host never block evalCapsuleVersion upgrades.
import { existsSync } from 'node:fs';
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
import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';

/** Subdirectory under a native session root that hosts isolated eval trial workers. */
export const NATIVE_EVAL_HOST_DIR = 'eval-host';

export function evalHostRoot(root: string): string {
  return join(root, NATIVE_EVAL_HOST_DIR);
}

export function hasEvalHostState(root: string): boolean {
  const evalRoot = evalHostRoot(root);
  return (
    existsSync(join(evalRoot, 'host.json')) ||
    existsSync(join(evalRoot, 'sessions')) ||
    existsSync(join(evalRoot, 'host.log'))
  );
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
  return existsSync(join(evalHostRoot(root), 'sessions', `${sessionId}.journal`));
}

function requestSessionId(request: HostRequest): string | undefined {
  if (isWorkerLaunch(request)) return request.params.sessionId;
  if (request.method === 'continueWorker') return request.source.sessionId;
  if ('id' in request && typeof request.id === 'string') return request.id;
  return undefined;
}

/**
 * Decide whether `request` belongs to the isolated eval host (`<root>/eval-host`).
 * Existing sessions created on the primary host remain routed there; new eval trial launches
 * and all follow-up operations for eval-host sessions route to the isolated eval host.
 */
export function shouldRouteToEvalHost(
  root: string,
  request: HostRequest,
  inFlightEvalSessions: ReadonlyMap<string, number>,
): boolean {
  if (isWorkerLaunch(request)) {
    const id = request.params.sessionId;
    if (evalHostOwnsSession(root, id, inFlightEvalSessions)) return true;
    if (existsSync(join(root, 'sessions', `${id}.journal`))) return false;
    return requiredEvalCapsule(request) !== undefined;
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
