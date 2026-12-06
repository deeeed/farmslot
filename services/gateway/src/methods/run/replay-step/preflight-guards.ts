import {
  isCompletionPrerequisiteFailure,
  isTerminalRunStatus,
  PipelineSteps as PS,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { assertPRRunActivation } from '../../../backlog/pr-admission.js';
import { readSlotRow } from '../../../core/index.js';
import {
  isReplaySlotDisconnected,
  readSlotCheckoutHead,
} from '../../../host-services/replay-slot-ops.js';
import { checkoutBeforeIdleReturn } from '../../../run-lifecycle/safe-idle-slot.js';
import { requestedRunSlotId } from '../../../runs/slot-pin.js';
import { getAllRuns, getRun } from '../../../runs/store.js';
import { slotReleasePreflight } from '../../slot/release.js';

import {
  assertCancelledReplayNodeAvailable,
  assertReplayAfterDispatchAllowed,
  assertReplayKeepsCompletionRefusal,
  assertReselectionKeepsRetainedSlot,
  recoverReplaySlotId,
  unreleasedPriorSlotError,
} from './slot-reclaim-policy.js';
import { hasActiveReviewFix, normalizeReplayPrerequisites } from './state-helpers.js';
import { activeStatusForReplayStep, type PriorSlotReleaseRequest } from './types.js';

export interface PreflightGuardInput {
  runId: string;
  existing: Run;
  flowSteps: readonly string[];
  replayStepName: string;
  targetIdx: number;
  findSlotIdx: number;
  prepareIdx: number;
  adoptedTaskSignal: WorkerSignal | null;
}

export interface PreflightGuardResult {
  reselectsSlot: boolean;
  requestedSlotId: string | null;
  priorRelease: PriorSlotReleaseRequest | null;
  replaySnapshot: Run;
  retainsCompletionSlot: boolean;
}

/**
 * Ownership, connectivity, checkout, completion-retention, and review-stop guards
 * that refuse an unsafe replay before any durable mutation or engine cancel.
 */
export async function validateReplayPreflightGuards(
  input: PreflightGuardInput,
): Promise<PreflightGuardResult> {
  const {
    runId,
    existing,
    flowSteps,
    replayStepName,
    targetIdx,
    findSlotIdx,
    prepareIdx,
    adoptedTaskSignal,
  } = input;

  // Ownership refuse before any mutation. Sync repair/normalize run next (no
  // await). Durable soft-lock is taken immediately before the first long await
  // (engine cancel / slot reclaim) so concurrent claim cannot win mid-replay.
  if (existing.status === 'cancelled' && existing.workGraphId && existing.workNodeId) {
    assertCancelledReplayNodeAvailable(existing, runId);
  }
  // The final status write re-checks PR ownership, but only after the steps are
  // reset; a refusal there would already have erased the run's history.
  if (isTerminalRunStatus(existing.status))
    assertPRRunActivation(
      { ...existing, status: activeStatusForReplayStep(replayStepName) },
      getAllRuns(),
    );

  // A replay from find-slot or earlier settles the prior claim before selecting again.
  const reselectsSlot = targetIdx >= 0 && targetIdx <= findSlotIdx;
  const requestedSlotId = requestedRunSlotId(existing);
  const priorSlotId = reselectsSlot ? existing.slotId : null;
  const priorSlotRow = priorSlotId ? await readSlotRow(priorSlotId) : null;
  // The release that settles it runs after the engine is cancelled, so its
  // guards (gate hold, park record, native owner) refuse before that, leaving
  // the run driven: here, and again with no await before the cancel.
  const priorRelease: PriorSlotReleaseRequest | null =
    priorSlotId && priorSlotRow?.current_run_id === runId
      ? { slotId: priorSlotId, keepWork: true, expectedRunId: runId }
      : null;
  if (priorRelease && !isCompletionPrerequisiteFailure(getRun(runId) ?? existing)) {
    const preflight = await slotReleasePreflight(priorRelease, { restartRunId: runId });
    // Remote commands wait for a disconnected node, then fail and leave the slot held.
    const vars = preflight?.vars;
    if (vars && isReplaySlotDisconnected(vars))
      throw unreleasedPriorSlotError(
        priorRelease.slotId,
        runId,
        `machine ${vars.machine} is not connected`,
      );
  }
  // A gate replay reads the worker's artifacts from its slot before the engine
  // starts, outside the engine's wait for a reconnecting node. Refuse while that
  // node is offline, before the open decision is superseded, so the run stays
  // held and restart recovery retries the replay once the node reconnects.
  if (replayStepName === PS.HUMAN_GATE && !hasActiveReviewFix(existing)) {
    const gateSlotId = recoverReplaySlotId(existing, targetIdx, findSlotIdx, prepareIdx);
    const { loadSlotVars, SlotConfigError } = await import('../../../core/config.js');
    // A slot with no pool entry has no machine to check; every other error refuses.
    const vars = gateSlotId
      ? await loadSlotVars(gateSlotId).catch((error: unknown) => {
          if (error instanceof SlotConfigError && error.code === 'SLOT_NOT_FOUND') return null;
          throw error;
        })
      : null;
    if (vars && isReplaySlotDisconnected(vars))
      throw new Error(
        `Cannot replay ${PS.HUMAN_GATE} yet: machine ${vars.machine} for slot ${gateSlotId} is not connected. Replay again once the node reconnects.`,
      );
  }
  const idleCheckout =
    targetIdx > prepareIdx && prepareIdx >= 0 ? checkoutBeforeIdleReturn(existing) : undefined;
  if (idleCheckout && (await readSlotRow(idleCheckout.slotId))?.current_run_id !== existing.id) {
    const { loadSlotVars } = await import('../../../core/config.js');
    const vars = await loadSlotVars(idleCheckout.slotId);
    const actual = await readSlotCheckoutHead(vars);
    if (
      actual.exitCode !== 0 ||
      actual.branch !== idleCheckout.branch ||
      actual.head !== idleCheckout.headSha
    )
      throw new Error(
        `Cannot replay ${replayStepName}: slot ${idleCheckout.slotId} no longer has this run's retained checkout; replay from prepare or earlier`,
      );
  }
  const replaySnapshot = getRun(runId) ?? existing;
  const retainsCompletionSlot = isCompletionPrerequisiteFailure(replaySnapshot);
  if (retainsCompletionSlot) {
    assertReplayKeepsCompletionRefusal(replaySnapshot, flowSteps, targetIdx);
    if (reselectsSlot)
      assertReselectionKeepsRetainedSlot(replaySnapshot, priorSlotRow, replayStepName);
  }
  assertReplayAfterDispatchAllowed(
    replaySnapshot,
    flowSteps,
    targetIdx,
    replayStepName,
    Boolean(adoptedTaskSignal),
  );
  const reviewStepIdxForGuard = replaySnapshot.steps.findIndex(
    (candidate) => candidate.name === PS.REVIEW,
  );
  const hasPersistedUnconfirmedReviewStop = (candidateRun: Run): boolean =>
    (candidateRun.agentContexts ?? []).some(
      (ctx) =>
        ctx.role === 'review' &&
        Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
        !ctx.nativeSession?.releasedAt,
    );
  const hasReviewStepUncertainStop =
    reviewStepIdxForGuard >= 0 &&
    replaySnapshot.steps[reviewStepIdxForGuard]?.outputs?.nativeWorkerOperationUncertain === 'stop';
  // A publication-gate reviewer records `stopUnconfirmedAt` while `REVIEW` is already `done`.
  // Allow `HUMAN_GATE` replay to enter and reconcile its own reviewer lease below, while still
  // blocking any step after `HUMAN_GATE` or any replay that would bypass a `REVIEW` stop hold.
  const allowsHumanGateStopReconciliation =
    replayStepName === PS.HUMAN_GATE &&
    !hasReviewStepUncertainStop &&
    reviewStepIdxForGuard >= 0 &&
    replaySnapshot.steps[reviewStepIdxForGuard]?.status === 'done';
  if (
    reviewStepIdxForGuard >= 0 &&
    targetIdx > reviewStepIdxForGuard &&
    !allowsHumanGateStopReconciliation &&
    (hasReviewStepUncertainStop || hasPersistedUnconfirmedReviewStop(replaySnapshot))
  ) {
    throw new Error(
      `Cannot replay ${replayStepName}: reviewer process stop is still unconfirmed; replay ${PS.REVIEW} or earlier to confirm stop first`,
    );
  }
  normalizeReplayPrerequisites(
    runId,
    replaySnapshot,
    flowSteps,
    targetIdx,
    replayStepName,
    adoptedTaskSignal ? PS.DISPATCH : undefined,
  );

  return {
    reselectsSlot,
    requestedSlotId,
    priorRelease,
    replaySnapshot,
    retainsCompletionSlot,
  };
}
