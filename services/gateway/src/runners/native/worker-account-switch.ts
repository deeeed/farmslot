// A stopped worker's move to another account of its runner, driven by worker-recovery.ts.
import { NATIVE_WORKER_CLOSE, type NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import { nativeWorkerLaunchDigest } from '@farmslot/agent-runtime/native/worker-launch';
import {
  nativeProfileScopeToPrivacyTier,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerAccountSwitch,
  type NativeWorkerSessionBinding,
  parsePrivacyTier,
  privacyTierAllows,
  sameNativeProfileReference,
} from '@farmslot/protocol';

import { loadProjectVars } from '../../core/index.js';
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
  if (session.processStopped) {
    const last = snapshot.commands.at(-1);
    if (last?.commandId !== failedCommandId || last.outcome !== 'failed')
      throw new Error('The worker took new input; its account stays as it is');
    return snapshot;
  }
  const closed = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_CLOSE, {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    generation: session.generation,
    leaseId: binding.leaseId,
    // The host checks this as it closes, so input that raced this call is never cut off.
    ifFailedCommandId: failedCommandId,
  })) as { session: NativeSessionInfo };
  if (
    closed.session.id !== session.id ||
    closed.session.generation !== session.generation ||
    !closed.session.processStopped
  )
    throw new Error('The worker stop before its account switch is unconfirmed');
  return { ...snapshot, session: closed.session };
}

/**
 * A recorded switch may wait for days while the run's or project's tier narrows, so a new process
 * is admitted against the tiers as they are now. One the host already started is only reconciled.
 */
export async function assertAccountSwitchStillAllowed(
  runId: string,
  binding: NativeWorkerSessionBinding,
): Promise<void> {
  const change = binding.recovery?.accountSwitch;
  if (!change) return;
  const run = getRun(runId)!;
  const { projectJson } = await loadProjectVars(run.project);
  const tier = nativeProfileScopeToPrivacyTier(change.scope);
  const project = parsePrivacyTier(projectJson.privacy_tier, `${run.project}: privacy_tier`);
  for (const source of [run.privacyTier, project, change.privacyTier])
    if (source !== undefined && !privacyTierAllows(source, tier))
      throw new Error(
        `Privacy tier "${source}" no longer allows account "${change.profile.profileId}"`,
      );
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

/** Settles the switch's own receipt, saved together with the recovery it completes. */
export function settleSwitchReceipt(runId: string, change: NativeWorkerAccountSwitch): void {
  const run = getRun(runId)!;
  updateRun(runId, {
    providerFallbacks: run.providerFallbacks?.map((receipt) => {
      const target = receipt.candidates.find(
        ({ accountLabel }) => accountLabel === change.profile.profileId,
      );
      if (receipt.id !== change.receiptId || !target) return receipt;
      // The conversation keeps its own model, not the target runner's default one.
      const used = { ...target, model: run.metrics.model ?? target.model };
      return {
        ...receipt,
        outcome: 'auto_switched' as const,
        answer: { actionId: target.id, at: new Date().toISOString(), target: used },
      };
    }),
  });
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
