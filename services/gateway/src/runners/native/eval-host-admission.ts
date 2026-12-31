// The gateway's half of the eval capsule check for a trial worker's launch or resume. A current
// node checks the host itself (agent-runtime eval-worker-host.ts); an older one ignores the version
// the request carries, so what it last reported decides here.
import { NATIVE_HOST_VERSION_SKEW } from '@farmslot/agent-runtime/native/host-unavailable';
import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
} from '@farmslot/agent-runtime/native/worker-launch';
import type { NativeSessionListResult } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import type { ConnectedNode } from '../../fleet/machine-registry.js';

/**
 * Refuses to start a trial's worker on a skewed host whose node gave no eval verdict. A node that
 * gave one gets the request, since a launch is also what lets it refresh an idle host. A worker the
 * host already has is reconciled there.
 */
export async function assertReportedEvalHost(
  node: ConnectedNode,
  method: string,
  params: Record<string, unknown>,
  list: () => Promise<NativeSessionListResult>,
): Promise<void> {
  if (params.evalCapsuleVersion === undefined) return;
  if (method !== NATIVE_WORKER_ENSURE && method !== NATIVE_WORKER_RESUME) return;
  if (!node.nativeHostSkew || node.nativeHostEvalCapsuleIncompatible !== undefined) return;
  // ENSURE never restarts a worker the host has; RESUME does once its process stopped.
  const held = (await list()).sessions.find(({ id }) => id === params.sessionId);
  if (held && (method === NATIVE_WORKER_ENSURE || !held.processStopped)) return;
  throw new GatewayMethodError(
    NATIVE_HOST_VERSION_SKEW,
    `Native eval trial worker refused: ${node.machine} runs native/host.js runtime ${node.nativeHostRuntimeVersion ?? 'of another build'} without an eval capsule version, and this trial needs version ${String(params.evalCapsuleVersion)}. Nothing was started; the host refreshes once its sessions are idle.`,
  );
}
