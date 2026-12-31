// What a blind eval trial's worker needs from the native host its launch reaches. It is checked on
// the host the client selected, since a refresh, a retry or a resume can reach another host than
// the one the gateway admitted the trial on.
import type { NativeSessionInfo } from '@farmslot/protocol';

import { missingNativeHostCapability } from './host-capabilities.js';
import { nativeHostIsProtocolCompatible, nativeHostMetadata } from './host-runtime.js';
import {
  type HostIdentity,
  type HostRequest,
  NATIVE_HOST_EVAL_CAPSULE_VERSION,
  requestHost,
} from './ipc.js';
import { NATIVE_WORKER_ENSURE, NATIVE_WORKER_RESUME } from './worker-launch.js';

type BlindLaunch = Extract<
  HostRequest,
  { method: typeof NATIVE_WORKER_ENSURE | typeof NATIVE_WORKER_RESUME }
>;

const isBlindLaunch = (request: HostRequest): request is BlindLaunch =>
  (request.method === NATIVE_WORKER_ENSURE || request.method === NATIVE_WORKER_RESUME) &&
  request.launch.blind !== undefined;

/** Why `host` cannot serve `request`, when its protocol still answers. */
export async function missingHostSupport(
  request: HostRequest,
  host: HostIdentity,
): Promise<string | undefined> {
  const missing = missingNativeHostCapability(request, host);
  if (missing || !isBlindLaunch(request) || !nativeHostIsProtocolCompatible(host)) return missing;
  if (host.evalCapsuleVersion === NATIVE_HOST_EVAL_CAPSULE_VERSION) return undefined;
  // A worker the host already has is reconciled there. ENSURE never restarts one; RESUME does once
  // its process stopped.
  const id = request.params.sessionId;
  const { owner } = request;
  const listed = await requestHost<NativeSessionInfo[]>(host, { method: 'list', owner, id });
  const held = listed.find((session) => session.id === id);
  if (held && (request.method === NATIVE_WORKER_ENSURE || !held.processStopped)) return undefined;
  return `Native host upgrade required for eval capsule version ${NATIVE_HOST_EVAL_CAPSULE_VERSION}`;
}

/** Adds the host that answered a blind launch, so the trial records the one that ran it. */
export function withBlindWorkerHost<T>(request: HostRequest, host: HostIdentity, result: T): T {
  if (!isBlindLaunch(request)) return result;
  const { hostRuntimeBuild, hostEvalCapsuleVersion, hostUpdatePending } = nativeHostMetadata(host);
  const session = result as NativeSessionInfo;
  const nativeHost: NativeSessionInfo['nativeHost'] = {
    workerGeneration: session.generation,
    hostRuntimeBuild,
    hostEvalCapsuleVersion,
    hostUpdatePending: hostUpdatePending === true,
  };
  return { ...result, nativeHost };
}
