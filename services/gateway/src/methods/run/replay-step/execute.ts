import {
  Events,
  isCompletionPrerequisiteFailure,
  type RunReplayStepParams,
  type RunReplayStepResult,
} from '@farmslot/protocol';

import {
  bumpRunGeneration,
  cancelRunEngine,
  isRunEngineDriven,
  setRunFlags,
  startRun,
} from '../../../run-engine/orchestrator.js';
import { replaySlotCapabilityRequirements } from '../../../run-engine/slot-capability-requirements.js';
import { getRun, persistRunNow, updateRun } from '../../../runs/store.js';
import { runWithSystemOriginator } from '../../../security/work-originator.js';
import { withRunSources } from '../../../sources/runtime.js';
import { assertReleaseRunGuards } from '../../slot/release.js';

import {
  archiveSessionAndClearWorkerSignals,
  restoreContractAndCleanNestedArtifacts,
} from './artifact-cleanup.js';
import {
  acquireCancelledReplaySoftLock,
  dropCancelledReplaySoftLockAfterRevive,
  releaseCancelledReplaySoftLock,
} from './cancelled-soft-lock.js';
import { commitReplayState } from './commit-state.js';
import { refreshGateOrCompleteArtifacts, syncReplaySlotFlags } from './gate-artifacts.js';
import { releaseGateReentry, supersedeGateDecisionsForReplay } from './gate-reentry.js';
import { resolveAndValidateReplayPlan } from './preflight.js';
import { resolveReplayInputAndOverrides } from './preflight-input.js';
import { reconcileReviewStopsBeforeReplay } from './review-stop-reconciliation.js';
import { recordAdoptedDispatchStep } from './signal-adoption.js';
import {
  releasePriorSlotForReselection,
  rollBackReclaimedReplaySlot,
  settleReplaySlotPlacement,
} from './slot-claim.js';
import {
  assertReplayOutsideTerminalCleanup,
  assertReplayOwnsRun,
  type Emit,
  type GateReentry,
  type ReplaySlotClaimState,
  type ReviewReplayFlight,
  type RunReplayStepHooks,
} from './types.js';

export async function executeReplayRunStep(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks = {},
  reviewFlight?: ReviewReplayFlight,
  machineTransitionHeld = false,
): Promise<RunReplayStepResult> {
  const { existing, input } = await resolveReplayInputAndOverrides(params);
  const plan = await resolveAndValidateReplayPlan(params, existing, input, hooks);
  const softLock = await acquireCancelledReplaySoftLock(existing, params.runId);

  const claimState: ReplaySlotClaimState = {
    reclaimedSlotId: null,
    reclaimedSlotEpoch: null,
    priorOwnedSlotFields: null,
    releaseClaimTransition: undefined,
    machineTransitionHeld,
  };
  const priorRunSlotId = existing.slotId ?? null;
  const selectionGeneration = existing.engineState?.generation;
  const entryStatus = existing.status;
  let revived = false;
  let nativeReplayGeneration: number | undefined;
  let gateReentry: GateReentry | undefined;

  // Re-drive the engine under the run's stored ownership, not as the caller whose request or event
  // started this replay. Test contexts can disable the start (the same switch runCreate honors).
  const startReplayEngine = (expectedGeneration?: number): Promise<void> | undefined => {
    if (
      !hooks.startEngine &&
      process.env.NODE_TEST_CONTEXT === '1' &&
      process.env.FARMSLOT_DISABLE_RUN_ENGINE_START === '1'
    )
      return undefined;
    return runWithSystemOriginator(() =>
      hooks.startEngine
        ? hooks.startEngine(params.runId)
        : startRun(params.runId, expectedGeneration === undefined ? {} : { expectedGeneration }),
    ).catch((err: unknown) => {
      console.error(`[run] replay failed: ${(err as Error).message}`);
    });
  };

  const leaveGateReentry = async (failed: boolean, error?: unknown) => {
    const entry = gateReentry;
    gateReentry = undefined;
    await releaseGateReentry(
      {
        runId: params.runId,
        entryStatus,
        replayStepName: plan.replayStepName,
        emit,
        startReplayEngine,
      },
      entry,
      failed,
      error,
    );
  };

  try {
    const slotCapabilities = plan.reselectsSlot
      ? await withRunSources(existing, () => replaySlotCapabilityRequirements(existing), {
          planning: true,
        })
      : undefined;
    if (hooks.afterSlotPlanning) await hooks.afterSlotPlanning();
    const planned = getRun(params.runId);
    if (planned) assertReplayOutsideTerminalCleanup(planned);
    if (
      planned?.slotId !== priorRunSlotId ||
      planned?.engineState?.generation !== selectionGeneration ||
      // The engine still runs here and may have failed COMPLETE/FINALIZE.
      (planned && isCompletionPrerequisiteFailure(planned) !== plan.retainsCompletionSlot)
    )
      throw new Error('Run changed while reading replay device requirements');
    // The engine ran on through planning and may have reached a publication gate.
    if (plan.priorRelease) assertReleaseRunGuards(plan.priorRelease, params.runId);

    // Invalidate any in-flight engine loop so it bails instead of overwriting our state.
    const cancelledEngine = (hooks.engineDriven ?? isRunEngineDriven)(params.runId);
    cancelRunEngine(params.runId);
    // Capture immediately: sampling generation after later awaits reads a
    // force-complete bump and makes the fence compare equal to itself.
    const ownedGeneration = bumpRunGeneration(params.runId);
    if (reviewFlight) reviewFlight.generation = ownedGeneration;
    nativeReplayGeneration = ownedGeneration;
    const assertNativeReplayCurrent = () => {
      if (plan.initialNativeStatus === undefined) return;
      const current = getRun(params.runId);
      if (
        !current ||
        current.engineState?.generation !== ownedGeneration ||
        current.status !== plan.initialNativeStatus
      )
        throw new Error('Native replay was superseded by another run action');
    };
    assertReplayOwnsRun(params.runId, ownedGeneration, plan.startedFromDone);
    assertNativeReplayCurrent();

    const replaysCompletionOrGate =
      plan.targetIdx >= 0 &&
      plan.completeIdx >= 0 &&
      plan.humanGateIdx >= 0 &&
      plan.targetIdx >= plan.completeIdx &&
      plan.targetIdx <= plan.humanGateIdx;
    const replaysPostGate =
      plan.targetIdx >= 0 && plan.humanGateIdx >= 0 && plan.targetIdx > plan.humanGateIdx;
    const replaysTaskGeneration =
      plan.targetIdx >= 0 && plan.writeTaskIdx >= 0 && plan.targetIdx <= plan.writeTaskIdx;
    const replaysThroughGate =
      plan.targetIdx >= 0 && plan.humanGateIdx >= 0 && plan.targetIdx <= plan.humanGateIdx;

    const { supersededGateAudit, gateReentry: activeGateReentry } = supersedeGateDecisionsForReplay(
      {
        runId: params.runId,
        existing,
        replayStepName: plan.replayStepName,
        replaysTaskGeneration,
        replaysThroughGate,
        ownedGeneration,
        cancelledEngine,
      },
    );
    gateReentry = activeGateReentry;

    // Test-only pause after sync supersession. Do not `await` a missing hook:
    // that still yields and reopens the decision-resolver race this block closes.
    if (hooks.afterGenerationBump) await hooks.afterGenerationBump();
    assertReplayOwnsRun(params.runId, ownedGeneration, plan.startedFromDone);
    assertNativeReplayCurrent();

    await reconcileReviewStopsBeforeReplay({
      runId: params.runId,
      existing,
      targetIdx: plan.targetIdx,
      reselectsSlot: plan.reselectsSlot,
      nativeFreshRestart: plan.nativeFreshRestart,
      machineTransitionHeld: claimState.machineTransitionHeld,
      assertNativeReplayCurrent,
    });

    if (plan.reselectsSlot) {
      await releasePriorSlotForReselection({
        runId: params.runId,
        existing,
        ownedGeneration,
        startedFromDone: plan.startedFromDone,
        machineTransitionHeld: claimState.machineTransitionHeld,
        emit,
        assertNativeReplayCurrent,
      });
    }

    if (plan.nativeFreshRestart) {
      const { restartNativeWorkerContexts } =
        await import('../../../runners/native/worker-restart.js');
      await restartNativeWorkerContexts(params.runId, assertNativeReplayCurrent, {
        machineTransitionHeld: claimState.machineTransitionHeld,
      });
      assertNativeReplayCurrent();
    }

    const { replayTaskFile, effectiveSlotId } = await settleReplaySlotPlacement({
      runId: params.runId,
      existing,
      plan,
      slotCapabilities,
      ownedGeneration,
      claimState,
      assertNativeReplayCurrent,
    });

    if (plan.adoptedTaskSignal) {
      assertReplayOwnsRun(params.runId, ownedGeneration, plan.startedFromDone);
      assertNativeReplayCurrent();
      recordAdoptedDispatchStep(params.runId, existing, plan.adoptedTaskSignal);
    }

    await refreshGateOrCompleteArtifacts({
      runId: params.runId,
      existing,
      plan,
      effectiveSlotId,
      replayTaskFile,
      ownedGeneration,
      hooks,
      assertNativeReplayCurrent,
    });

    syncReplaySlotFlags({
      runId: params.runId,
      params,
      existing,
      plan,
      effectiveSlotId,
      ownedGeneration,
      assertNativeReplayCurrent,
    });

    const blockedFixTaskFile = await restoreContractAndCleanNestedArtifacts({
      runId: params.runId,
      existing,
      plan,
      effectiveSlotId,
      ownedGeneration,
      assertNativeReplayCurrent,
    });

    await archiveSessionAndClearWorkerSignals({
      runId: params.runId,
      existing,
      plan,
      effectiveSlotId,
      ownedGeneration,
      hooks,
      assertNativeReplayCurrent,
    });

    assertReplayOwnsRun(params.runId, ownedGeneration, plan.startedFromDone);
    assertNativeReplayCurrent();

    commitReplayState({
      params,
      existing,
      plan,
      hooks,
      ownedGeneration,
      replayTaskFile,
      blockedFixTaskFile,
      supersededGateAudit,
      replaysCompletionOrGate,
      replaysPostGate,
      replaysTaskGeneration,
      softLock,
      assertNativeReplayCurrent,
    });

    // Durable revive before dropping replacement work — crash between these two
    // leaves a live owner on disk; loadQueue drops any same-candidate row even when
    // launchAttempt differs (N vs N+1 requeue).
    await persistRunNow(getRun(params.runId)!, 'replay-revive');
    revived = true;
    if (claimState.releaseClaimTransition) {
      const release = claimState.releaseClaimTransition;
      claimState.releaseClaimTransition = undefined;
      await release();
      claimState.machineTransitionHeld = false;
    }
    if (gateReentry) gateReentry.revived = true;
    await dropCancelledReplaySoftLockAfterRevive(params.runId, softLock);
    emit(Events.RUN_UPDATED, { run: getRun(params.runId) });

    // Persist the selected profile for preparation. Implicit chained follow-ups
    // still reuse the warm slot without preparing it.
    if (params.prepareProfile) {
      updateRun(params.runId, { prepareProfile: params.prepareProfile });
    }

    // Binary operator skip — no health gating (ADR-037 §5)
    if (params.skipPrepare) {
      setRunFlags(params.runId, { skipPrepare: true });
    }

    // Re-drive the engine from the reset step.
    const driver = startReplayEngine();
    if (driver && reviewFlight) reviewFlight.driver = driver;

    console.log(`[run] replaying ${params.runId.slice(0, 8)} from step ${plan.replayStepName}`);
    await leaveGateReentry(false);
    return { run: getRun(params.runId)! };
  } catch (err) {
    try {
      await releaseCancelledReplaySoftLock(softLock);
    } finally {
      try {
        await rollBackReclaimedReplaySlot({
          runId: params.runId,
          existingStatus: existing.status,
          priorRunSlotId,
          requestedSlotId: plan.requestedSlotId,
          initialNativeStatus: plan.initialNativeStatus,
          nativeReplayGeneration,
          revived,
          claimState,
          emit,
          err,
        });
      } finally {
        // Retire this replay even when queue persistence or slot rollback fails.
        await leaveGateReentry(true, err).catch((reopenErr: unknown) =>
          console.warn(
            `[run] replay of ${params.runId.slice(0, 8)} could not reopen its gate decisions: ${(reopenErr as Error).message}`,
          ),
        );
      }
    }
    throw err;
  } finally {
    await claimState.releaseClaimTransition?.();
  }
}
