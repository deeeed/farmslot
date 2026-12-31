// What a native eval trial's worker needs from the host its launch reaches. The gateway sends the
// eval capsule version it requires with each launch and resume, and it is checked on the host the
// client selected: a refresh, a retry, a resume or a replaced node can reach another host, or
// another release, than the one the trial was admitted on. Nodes from before the field ignore it.
import type { NativeSessionInfo } from '@farmslot/protocol';

import { nativeHostMetadata, nativeHostVersionSkew } from './host-runtime.js';
import { type HostIdentity, type HostRequest, requestHost } from './ipc.js';
import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';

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

const isEvalLaunch = (request: HostRequest): request is WorkerLaunchRequest =>
  (request.method === NATIVE_WORKER_ENSURE || request.method === NATIVE_WORKER_RESUME) &&
  request.evalCapsuleVersion !== undefined;

/** Refuses a trial worker that would start on a host with another eval capsule version. */
async function assertEvalCapsuleHost(
  request: HostRequest,
  host: HostIdentity,
  busy: readonly string[],
): Promise<void> {
  if (!isEvalLaunch(request) || host.evalCapsuleVersion === request.evalCapsuleVersion) return;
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
    `The eval trial needs eval capsule version ${request.evalCapsuleVersion}, the host has ${host.evalCapsuleVersion ?? 'none'}.`,
  );
}

/** Adds the host that answered a trial worker's launch, so the trial records the one that ran it. */
function withEvalWorkerHost<T>(request: HostRequest, host: HostIdentity, result: T): T {
  if (!isEvalLaunch(request)) return result;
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

/** `requestHost`, with the check and the host record of a trial worker's launch. */
export async function requestWork<T>(
  host: HostIdentity,
  request: HostRequest,
  busy: readonly string[],
): Promise<T> {
  await assertEvalCapsuleHost(request, host, busy);
  return withEvalWorkerHost(request, host, await requestHost<T>(host, request));
}
