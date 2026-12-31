// Records which native host started a trial's worker. The launch reply names it, because a launch
// may first refresh an idle host: what admission saw is not always what executed.
import { type AgentRole, type NativeSessionInfo, primaryRoleForFlow } from '@farmslot/protocol';

import { getRun, persistRunNow, updateRun } from '../runs/store.js';

/** Call it once a trial's worker started or resumed. Other runs and roles are left alone. */
export async function recordTrialNativeHost(
  runId: string,
  role: AgentRole,
  session: Pick<NativeSessionInfo, 'generation' | 'nativeHost'>,
): Promise<void> {
  const run = getRun(runId);
  const link = run?.engineState?.evalExperiment;
  if (!run || !link?.blind || role !== primaryRoleForFlow(run.flowType)) return;
  const recorded = link.blind.nativeHost;
  // The same worker process, reconciled: what held when it started stands.
  if (recorded?.workerGeneration === session.generation) return;
  // Another process whose host is unknown (an older node, a lost reply) must not keep the old one.
  const { nativeHost } = session;
  if (!recorded && !nativeHost) return;
  const updated = updateRun(runId, {
    engineState: {
      ...run.engineState,
      evalExperiment: { ...link, blind: { ...link.blind, nativeHost } },
    },
  });
  await persistRunNow(updated, 'eval trial native host');
}
