// Tells a trial worker's launch what its host must have, and records which host started it. The launch reply names it, because a launch
// may first refresh an idle host: what admission saw is not always what executed.
import { NATIVE_HOST_EVAL_CAPSULE_VERSION } from '@farmslot/agent-runtime/native/ipc';
import {
  type AgentRole,
  type EvalTrialNativeHost,
  isRecord,
  type NativeSessionInfo,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import { nodeNativeHostFacts } from '../fleet/node-build-facts.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

/** Sent beside a trial worker's launch or resume: the node refuses a host on another version. */
export function trialHostRequirement(
  run: Run | undefined,
  role: AgentRole,
): { evalCapsuleVersion?: number } {
  return run?.engineState?.evalExperiment && role === primaryRoleForFlow(run.flowType)
    ? { evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION }
    : {};
}

type ConfirmedSession = Pick<NativeSessionInfo, 'generation' | 'nativeHost'>;

/** The host a node's reply named, when well-formed and about this worker process. */
function reportedHost({ generation, nativeHost }: ConfirmedSession) {
  const host: unknown = nativeHost;
  if (typeof generation !== 'string' || !generation) return undefined;
  if (!isRecord(host) || host.workerGeneration !== generation) return undefined;
  if (typeof host.hostUpdatePending !== 'boolean') return undefined;
  const facts = nodeNativeHostFacts({
    nativeHostSkew: true,
    nativeHostRuntimeBuild: host.hostRuntimeBuild,
    nativeHostEvalCapsuleVersion: host.hostEvalCapsuleVersion,
  });
  const reported: EvalTrialNativeHost = {
    workerGeneration: generation,
    ...(facts.nativeHostRuntimeBuild ? { hostRuntimeBuild: facts.nativeHostRuntimeBuild } : {}),
    ...(facts.nativeHostEvalCapsuleVersion
      ? { hostEvalCapsuleVersion: facts.nativeHostEvalCapsuleVersion }
      : {}),
    hostUpdatePending: host.hostUpdatePending,
  };
  return reported;
}

/** Call it once a trial's worker started or resumed. Other runs and roles are left alone. */
export async function recordTrialNativeHost(
  runId: string,
  role: AgentRole,
  session: ConfirmedSession,
): Promise<void> {
  const run = getRun(runId);
  const link = run?.engineState?.evalExperiment;
  if (!run || !link?.blind || role !== primaryRoleForFlow(run.flowType)) return;
  const recorded = link.blind.nativeHost;
  // The same worker process, reconciled: what held when it started stands.
  if (recorded?.workerGeneration === session.generation) return;
  // Another process whose host is unknown (an older node, a lost reply) must not keep the old one.
  const nativeHost = reportedHost(session);
  if (!recorded && !nativeHost) return;
  const updated = updateRun(runId, {
    engineState: {
      ...run.engineState,
      evalExperiment: { ...link, blind: { ...link.blind, nativeHost } },
    },
  });
  await persistRunNow(updated, 'eval trial native host');
}
