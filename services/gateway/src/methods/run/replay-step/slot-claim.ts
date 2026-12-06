import { randomUUID } from 'node:crypto';

import {
  Events,
  isTerminalRunStatus,
  PipelineSteps as PS,
  type Run,
  type RunSlotCapabilityRequirements,
  type RunStatus,
} from '@farmslot/protocol';

import { readSlotRow, SLOT_PHASE_RELEASING } from '../../../core/index.js';
import { acquireRunTransition } from '../../../run-lifecycle/transition-coordinator.js';
import { getRun, persistRunNow, updateRun } from '../../../runs/store.js';
import { runtimeCapabilityStatus } from '../../runtime-capabilities.js';

import { blockedMonitorOwnsSlot, blockedMonitorProofReady } from './blocked-worker-resume.js';
import {
  recoverReplaySlotId,
  replaySlotReclaimCheck,
  unreleasedPriorSlotError,
} from './slot-reclaim-policy.js';
import {
  assertReplayOwnsRun,
  type Emit,
  type ReplayPlan,
  type ReplaySlotClaimState,
  rollbackReclaimedSlotReleaseOptions,
  shouldInjectReplayClaimFailure,
} from './types.js';

export async function releasePriorSlotForReselection(input: {
  runId: string;
  existing: Run;
  ownedGeneration: number;
  startedFromDone: boolean;
  machineTransitionHeld: boolean;
  emit: Emit;
  assertNativeReplayCurrent: () => void;
}): Promise<void> {
  const {
    runId,
    existing,
    ownedGeneration,
    startedFromDone,
    machineTransitionHeld,
    emit,
    assertNativeReplayCurrent,
  } = input;
  if (!existing.slotId) return;
  const slot = await readSlotRow(existing.slotId);
  if (slot?.current_run_id !== runId) return;
  const { slotRelease } = await import('../../slot.js');
  let released: boolean;
  try {
    ({ released } = await slotRelease(
      { slotId: existing.slotId, keepWork: true, expectedRunId: runId },
      emit,
      { restartRunId: runId, machineTransitionHeld },
    ));
  } catch (error) {
    throw unreleasedPriorSlotError(
      existing.slotId,
      runId,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  // A release this one queued behind (the run's own teardown) may have freed it.
  if (!released && (await readSlotRow(existing.slotId))?.current_run_id === runId) {
    throw unreleasedPriorSlotError(
      existing.slotId,
      runId,
      'it is still being released or another release holds it',
    );
  }
  assertReplayOwnsRun(runId, ownedGeneration, startedFromDone);
  assertNativeReplayCurrent();
}

export async function settleReplaySlotPlacement(input: {
  runId: string;
  existing: Run;
  plan: ReplayPlan;
  slotCapabilities: RunSlotCapabilityRequirements | undefined;
  ownedGeneration: number;
  claimState: ReplaySlotClaimState;
  assertNativeReplayCurrent: () => void;
}): Promise<{ replayTaskFile: string | null; effectiveSlotId: string | null }> {
  const {
    runId,
    existing,
    plan,
    slotCapabilities,
    ownedGeneration,
    claimState,
    assertNativeReplayCurrent,
  } = input;

  let replayTaskFile = existing.taskFile ?? null;
  let effectiveSlotId = existing.slotId;

  if (
    plan.targetIdx >= 0 &&
    plan.writeTaskIdx >= 0 &&
    plan.targetIdx > plan.writeTaskIdx &&
    !replayTaskFile
  ) {
    const writeTaskStep = existing.steps.find((candidate) => candidate.name === PS.WRITE_TASK);
    const taskFile = writeTaskStep?.outputs?.taskFile;
    if (typeof taskFile === 'string' && taskFile.trim()) {
      replayTaskFile = taskFile;
      console.log(
        `[run] replay from ${plan.replayStepName} — restored taskFile from write-task output`,
      );
    }
  }

  // Re-select engine placement while retaining the caller's explicit pin.
  if (plan.reselectsSlot) {
    replayTaskFile = null;
    effectiveSlotId = plan.requestedSlotId;
    updateRun(runId, {
      slotId: plan.requestedSlotId,
      requestedSlotId: plan.requestedSlotId,
      taskFile: null,
      ...(slotCapabilities
        ? {
            engineState: {
              ...getRun(runId)!.engineState,
              slotCapabilityRequirements: slotCapabilities,
            },
          }
        : {}),
    });
    console.log(
      `[run] replay from ${plan.replayStepName} — reset placement + taskFile for re-selection`,
    );
    return { replayTaskFile, effectiveSlotId };
  }

  const replaySlotId = recoverReplaySlotId(
    plan.replaySnapshot,
    plan.targetIdx,
    plan.findSlotIdx,
    plan.prepareIdx,
  );
  if (replaySlotId) {
    if (!claimState.machineTransitionHeld && isTerminalRunStatus(existing.status)) {
      claimState.releaseClaimTransition = await acquireRunTransition(runId);
      claimState.machineTransitionHeld = true;
    }
    // Re-claim only when the slot is free or still owned by this run. A released run
    // can keep stale agentContext.slotId history after its slot is reassigned; blindly
    // writing slot status here would steal that physical worker from the new run.
    try {
      assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
      assertNativeReplayCurrent();
      // Claim-type write: bumps the ownership epoch so a teardown racing this
      // reclaim aborts its remaining writes instead of clobbering it.
      const { claimSlotStatusIf } = await import('../../../core/index.js');
      let holder = '';
      const { claimed, epoch } = await claimSlotStatusIf(
        replaySlotId,
        (slot) => {
          const live = getRun(runId);
          if (live?.engineState?.operatorForceCompleted) return false;
          // A blocked monitor adopts a signal from the current worker. It may
          // only claim that same worker; an intervening release or reassignment
          // must not turn this into a generic free-slot reclaim.
          if (plan.probeBlockedMonitor && !blockedMonitorOwnsSlot(slot, runId)) return false;
          const reclaim = replaySlotReclaimCheck(slot, runId, {
            ownerRunExists: (ownerId) => Boolean(getRun(ownerId)),
          });
          if (!reclaim.ok)
            holder =
              reclaim.reason === 'owned-by-other'
                ? ` (run ${reclaim.owner} holds it)`
                : ` (it is ${reclaim.lifecycle})`;
          // A retained completion failure, and a cancelled run's kept slot
          // (ADR-054, 2026-10-19), still own their checkout; rollback
          // restores that claim instead of releasing it.
          if (
            reclaim.ok &&
            (existing.status === 'blocked' ||
              existing.status === 'cancelled' ||
              plan.retainsCompletionSlot) &&
            blockedMonitorOwnsSlot(slot, runId)
          ) {
            claimState.priorOwnedSlotFields = {
              lifecycle: slot.lifecycle,
              phase: slot.phase,
              agent: slot.agent,
              current_run_id: slot.current_run_id,
            };
          }
          if (reclaim.ok && slot.handoff_run_id === runId) {
            claimState.priorOwnedSlotFields = {
              lifecycle: slot.lifecycle,
              phase: slot.phase,
              agent: slot.agent,
              current_run_id: slot.current_run_id ?? null,
              current_flow_type: slot.current_flow_type,
              current_ticket_or_pr: slot.current_ticket_or_pr,
              current_mode: slot.current_mode,
              current_family_id: slot.current_family_id,
              current_lane: slot.current_lane,
              current_variant: slot.current_variant,
            };
          }
          return reclaim.ok;
        },
        {
          lifecycle: 'busy',
          phase: plan.adoptedTaskSignal || plan.blockedAttempt ? 'working' : 'preparing',
          agent: plan.adoptedTaskSignal || plan.blockedAttempt ? 'working' : 'orchestrator',
          current_run_id: runId,
          current_flow_type: existing.flowType || null,
          current_ticket_or_pr: existing.ticketOrPr,
          current_mode: existing.mode ?? null,
          current_family_id: existing.familyId ?? null,
          current_lane: existing.lane ?? null,
          current_variant: existing.variant ?? null,
        },
      );
      if (!claimed) {
        throw new Error(
          `slot ${replaySlotId} is no longer safely reclaimable${holder}; replay from find-slot to select a fresh worker`,
        );
      }
      claimState.reclaimedSlotId = replaySlotId;
      claimState.reclaimedSlotEpoch = epoch;
      if (
        plan.blockedAttempt &&
        !blockedMonitorProofReady(existing, await runtimeCapabilityStatus({ slotId: replaySlotId }))
      ) {
        throw new Error(
          'Proof resources changed during replay. Refresh their health before resuming monitoring.',
        );
      }
      assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
      assertNativeReplayCurrent();
      effectiveSlotId = replaySlotId;
      updateRun(runId, { slotId: replaySlotId });
      // The disposable gateway recipe injects a failure after a real claim.
      if (shouldInjectReplayClaimFailure(runId)) {
        if (
          process.env.FARMSLOT_TEST_REPLAY_TRANSFER_AFTER_CLAIM_RUN_IDS?.split(',').includes(runId)
        ) {
          await claimSlotStatusIf(
            replaySlotId,
            (slot) => slot.current_run_id === runId && slot.slot_epoch === epoch,
            { current_run_id: randomUUID() },
          );
        }
        if (
          process.env.FARMSLOT_TEST_REPLAY_RELEASING_AFTER_CLAIM_RUN_IDS?.split(',').includes(runId)
        ) {
          const { markSlotStatusIf } = await import('../../../core/index.js');
          await markSlotStatusIf(
            replaySlotId,
            (slot) => slot.current_run_id === runId && slot.slot_epoch === epoch,
            { phase: SLOT_PHASE_RELEASING },
          );
        }
        throw new Error('Injected replay failure after claim');
      }
      console.log(`[run] replay from ${plan.replayStepName} — re-claimed slot ${replaySlotId}`);
    } catch (err) {
      console.warn(`[run] slot re-claim failed (${(err as Error).message})`);
      throw err;
    }
  }
  if (plan.targetIdx >= 0 && plan.targetIdx <= plan.writeTaskIdx) {
    // Replaying from write-task: clear taskFile so it regenerates with current slot
    replayTaskFile = null;
    updateRun(runId, { taskFile: null });
    console.log(`[run] replay from ${plan.replayStepName} — cleared taskFile for regeneration`);
  }

  return { replayTaskFile, effectiveSlotId };
}

export async function rollBackReclaimedReplaySlot(input: {
  runId: string;
  existingStatus: RunStatus;
  priorRunSlotId: string | null;
  requestedSlotId: string | null;
  initialNativeStatus: RunStatus | undefined;
  nativeReplayGeneration: number | undefined;
  revived: boolean;
  claimState: ReplaySlotClaimState;
  emit: Emit;
  err: unknown;
}): Promise<void> {
  const {
    runId,
    existingStatus,
    priorRunSlotId,
    requestedSlotId,
    initialNativeStatus,
    nativeReplayGeneration,
    revived,
    claimState,
    emit,
    err,
  } = input;
  const { reclaimedSlotId, reclaimedSlotEpoch, priorOwnedSlotFields, machineTransitionHeld } =
    claimState;
  if (
    !reclaimedSlotId ||
    revived ||
    !(
      initialNativeStatus === undefined ||
      (getRun(runId)?.engineState?.generation === nativeReplayGeneration &&
        getRun(runId)?.status === initialNativeStatus)
    )
  ) {
    return;
  }

  try {
    if (priorOwnedSlotFields) {
      const { markSlotStatusIf } = await import('../../../core/index.js');
      const restored = await markSlotStatusIf(
        reclaimedSlotId,
        (slot) =>
          slot.current_run_id === runId &&
          slot.slot_epoch === reclaimedSlotEpoch &&
          slot.phase !== SLOT_PHASE_RELEASING,
        priorOwnedSlotFields,
      );
      if (restored.applied) {
        const restoredSlotId =
          priorRunSlotId === reclaimedSlotId &&
          (priorOwnedSlotFields as Record<string, unknown>).current_run_id !== runId
            ? null
            : priorRunSlotId;
        if (getRun(runId)?.slotId !== restoredSlotId) {
          const run = updateRun(runId, { slotId: restoredSlotId });
          await persistRunNow(run, 'replay-rollback-slot');
          emit(Events.RUN_UPDATED, { run });
        }
      }
    } else {
      if (reclaimedSlotEpoch === null)
        throw new Error(`Cannot undo replay reclaim of ${reclaimedSlotId} without its claim epoch`);
      const { slotRelease } = await import('../../slot.js');
      const release = await slotRelease(
        { slotId: reclaimedSlotId, keepWork: true, expectedRunId: runId },
        () => {},
        {
          ...rollbackReclaimedSlotReleaseOptions(existingStatus, runId, reclaimedSlotEpoch),
          machineTransitionHeld,
        },
      );
      if (!release.released) {
        const current = await readSlotRow(reclaimedSlotId);
        if (
          current?.current_run_id === runId &&
          current.slot_epoch === reclaimedSlotEpoch &&
          current.phase !== SLOT_PHASE_RELEASING
        ) {
          throw new Error('slot release refused while replay still owns the reclaimed slot');
        }
        if (current?.current_run_id !== runId && getRun(runId)?.slotId === reclaimedSlotId) {
          const run = updateRun(runId, { slotId: null, requestedSlotId });
          await persistRunNow(run, 'replay-rollback-slot');
          emit(Events.RUN_UPDATED, { run });
        }
      }
    }
  } catch (releaseErr) {
    const replayMessage = err instanceof Error ? err.message : String(err);
    const rollbackMessage = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
    throw new AggregateError(
      [err, releaseErr],
      `Replay failed: ${replayMessage}; rollback of reclaimed slot ${reclaimedSlotId} failed: ${rollbackMessage}`,
    );
  }
}
