// A stopped worker's move to another account of its runner, driven by worker-recovery.ts.
import { NATIVE_WORKER_CLOSE, type NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import { nativeWorkerLaunchDigest } from '@farmslot/agent-runtime/native/worker-launch';
import {
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  sameNativeProfileReference,
} from '@farmslot/protocol';

import { fallbackProfileSwitchAuthorization, getRun, updateRun } from '../../runs/store.js';

import { routeNativeExecution } from './node.js';
import { prepareNativeWorkerLaunch } from './worker-launch.js';

/** Stops the worker between turns, and only while the failed command is still its last input. */
export async function stopWorkerForAccountSwitch(
  binding: NativeWorkerSessionBinding,
  snapshot: NativeSessionReadResult,
  failedCommandId: string,
): Promise<NativeSessionReadResult> {
  const { session } = snapshot;
  const last = snapshot.commands.at(-1);
  if (last?.commandId !== failedCommandId || last.outcome !== 'failed')
    throw new Error('The worker took new input; its account stays as it is');
  if (session.processStopped) return snapshot;
  if (session.state !== 'idle' || snapshot.pendingRequests.length)
    throw new Error('The worker is not between turns; its account stays as it is');
  const closed = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_CLOSE, {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    generation: session.generation,
    leaseId: binding.leaseId,
  })) as { session: NativeSessionInfo };
  if (
    closed.session.id !== session.id ||
    closed.session.generation !== session.generation ||
    !closed.session.processStopped
  )
    throw new Error('The worker stop before its account switch is unconfirmed');
  return { ...snapshot, session: closed.session };
}

export interface PreparedAccountSwitch {
  launch: NativeWorkerLaunch;
  resumeParams: Record<string, unknown>;
  /** Recorded once the host confirms the new generation. */
  binding: Pick<NativeWorkerSessionBinding, 'profile' | 'accountLabel' | 'launchDigest'>;
}

/** The target account's launch for a recorded switch the binding does not have yet. */
export async function prepareAccountSwitch(
  binding: NativeWorkerSessionBinding,
  from: NativeWorkerLaunch,
  input: Parameters<typeof prepareNativeWorkerLaunch>[0],
): Promise<PreparedAccountSwitch | undefined> {
  const change = binding.recovery?.accountSwitch;
  if (!change || sameNativeProfileReference(binding.profile, change.profile)) return undefined;
  const { profile, scope, privacyTier } = change;
  const { launch } = await prepareNativeWorkerLaunch({
    ...input,
    accountLabel: undefined,
    profile,
  });
  return {
    launch,
    resumeParams: {
      ...nativeProfileSessionParams(profile),
      accountSwitch: { from, scope, privacyTier },
    },
    binding: { profile, accountLabel: undefined, launchDigest: nativeWorkerLaunchDigest(launch) },
  };
}

/** Later dispatches, reviewers and replays of the run use the account its worker moved to. */
export function recordRunAccount(runId: string, change: PreparedAccountSwitch): void {
  const run = getRun(runId)!;
  updateRun(
    runId,
    {
      nativeProfile: change.binding.profile,
      metrics: { ...run.metrics, providerAccountLabel: change.binding.profile?.profileId },
    },
    fallbackProfileSwitchAuthorization,
  );
}
