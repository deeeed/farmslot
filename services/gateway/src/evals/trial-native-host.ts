// Records which native host runs a trial's worker. It is read once the worker is on the host, since
// a launch may first refresh an idle host: what admission saw is not always what executed.
import {
  type AgentRole,
  type EvalTrialNativeHost,
  isRecord,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
} from '@farmslot/protocol';

import { nativeHostBuildFacts } from '../fleet/node-build-facts.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { resolveNativeExecutionNode } from '../runners/native/node.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

const METADATA_TIMEOUT_MS = 5_000;

type HostRoute = Pick<NativeWorkerSessionBinding, 'executionNodeId' | 'ownerPrincipalId'>;

async function readNativeHost(route: HostRoute): Promise<EvalTrialNativeHost> {
  const { executionNodeId, ownerPrincipalId: owner } = route;
  const metadata: unknown =
    executionNodeId === 'local'
      ? nativeSessionManager.metadata()
      : await sendNodeRequest(
          resolveNativeExecutionNode(owner, executionNodeId),
          'native.session.metadata',
          { owner },
          { timeout: METADATA_TIMEOUT_MS },
        );
  if (!isRecord(metadata)) throw new Error('the node reported no native host metadata');
  const { build, evalCapsuleVersion } = nativeHostBuildFacts(
    metadata.hostRuntimeBuild,
    metadata.hostEvalCapsuleVersion,
  );
  return {
    ...(build ? { hostRuntimeBuild: build } : {}),
    ...(evalCapsuleVersion ? { hostEvalCapsuleVersion: evalCapsuleVersion } : {}),
    hostUpdatePending: metadata.hostUpdatePending === true,
  };
}

/** Call it once a trial's worker started or resumed. Other runs and roles are left alone. */
export async function recordTrialNativeHost(
  runId: string,
  role: AgentRole,
  route: HostRoute,
): Promise<void> {
  const started = getRun(runId);
  if (!started?.engineState?.evalExperiment?.blind) return;
  if (role !== primaryRoleForFlow(started.flowType)) return;
  let nativeHost: EvalTrialNativeHost | undefined;
  try {
    nativeHost = await readNativeHost(route);
  } catch (error) {
    // The worker is already running: a missing record must not turn its launch into a failure.
    // The record is cleared, so it never names a host the worker may have left.
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[eval] trial ${runId} has no native host record: ${reason}`);
  }
  const { engineState } = getRun(runId) ?? {};
  const link = engineState?.evalExperiment;
  if (!link?.blind) return;
  const recorded = link.blind.nativeHost;
  // The same host again, on a reconciled dispatch: whether it was pending at launch stands.
  if (recorded?.hostRuntimeBuild === nativeHost?.hostRuntimeBuild && recorded && nativeHost) return;
  if (!recorded && !nativeHost) return;
  const updated = updateRun(runId, {
    engineState: {
      ...engineState,
      evalExperiment: { ...link, blind: { ...link.blind, nativeHost } },
    },
  });
  await persistRunNow(updated, 'eval trial native host');
}
