import {
  isCompletionPrerequisiteFailure,
  isTerminalRunStatus,
  PipelineSteps as PS,
  resolveRunSlotId,
} from '@farmslot/protocol';

import { getQueueSnapshot } from '../../../backlog/dispatch-queue.js';
import { SLOT_PHASE_RELEASING } from '../../../core/index.js';
import { getAllRuns, getRun } from '../../../runs/store.js';

import type { SlotReclaimCheck } from './types.js';

// Which queue row, if any, replaced this run when it was cancelled?
//
// Graph and node identity alone is not enough to answer that. Launch-plan
// comparison rows are deliberately built with the baseline's workGraphId and
// workNodeId, so a graph/node match can select a sibling candidate's work.
// Removing that row would delete required comparison work, and the candidate
// projection keeps the dead queue id so it never rematerializes.
//
// Candidate ids are scoped to their plan — see `launchCandidateKey`, which keys
// on [backlogItemId, launchPlanId, candidateId]. A replacement plan may reuse a
// candidate id, so the plan must match too, or replaying a run from a superseded
// plan would delete the current plan's work. Plain runs have none of these on
// either side.
export function isReplacementFor(
  item: {
    workGraphId?: string;
    workNodeId?: string;
    launchPlanId?: string;
    launchCandidateId?: string;
  },
  run: NonNullable<ReturnType<typeof getRun>>,
): boolean {
  return (
    item.workGraphId === run.workGraphId &&
    item.workNodeId === run.workNodeId &&
    item.launchPlanId === run.launchPlanId &&
    item.launchCandidateId === run.launchCandidateId
  );
}

/**
 * Refuse cancelled-run reclaim when another live Run already owns the node
 * (queue row may already be gone after handoff) or the replacement row has a
 * stamped live runId. Must run before any replay mutation.
 */
export function assertCancelledReplayNodeAvailable(
  existing: NonNullable<ReturnType<typeof getRun>>,
  runId: string,
): void {
  const liveOwner = getAllRuns().find(
    (run) =>
      run.id !== runId &&
      !isTerminalRunStatus(run.status) &&
      isReplacementFor(
        {
          workGraphId: run.workGraphId,
          workNodeId: run.workNodeId,
          launchPlanId: run.launchPlanId,
          launchCandidateId: run.launchCandidateId,
        },
        existing,
      ),
  );
  if (liveOwner) {
    throw new Error(
      `Run ${runId.slice(0, 8)} could not be replayed: its node is already owned by ` +
        `live run ${liveOwner.id.slice(0, 8)}. The cancelled run is left cancelled. ` +
        'Next: follow the live run for this node.',
    );
  }
  const replacement = getQueueSnapshot().find((item) => isReplacementFor(item, existing));
  if (replacement?.runId) {
    const handedOff = getRun(replacement.runId);
    if (handedOff && !isTerminalRunStatus(handedOff.status)) {
      throw new Error(
        `Run ${runId.slice(0, 8)} could not be replayed: its node was redispatched ` +
          `to run ${replacement.runId.slice(0, 8)} (queue item ${replacement.id.slice(0, 8)}). ` +
          'The cancelled run is left cancelled. Next: follow the new run for this node.',
      );
    }
  }
}

/**
 * The slot a replay must re-claim before it runs, for every target after
 * find-slot, or prepare onward in a flow without one. A run that failed before prepare
 * keeps its slotId after cleanup freed the slot, so the binding is stale until
 * re-claimed.
 */
export function recoverReplaySlotId(
  existing: NonNullable<ReturnType<typeof getRun>>,
  targetIdx: number,
  findSlotIdx: number,
  prepareIdx: number,
): string | null {
  if (targetIdx < 0) return null;
  const afterSelection =
    (findSlotIdx >= 0 && targetIdx > findSlotIdx) || (prepareIdx >= 0 && targetIdx >= prepareIdx);
  return afterSelection ? resolveRunSlotId(existing) : null;
}

/**
 * A later-step retry would normalize the refused COMPLETE/FINALIZE to done, and
 * the run would stop retaining its slot even when the retry fails. Retry the
 * refused step itself, or an earlier one.
 */
export function assertReplayKeepsCompletionRefusal(
  run: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
): void {
  if (!flowSteps) return;
  // Normalization marks every flow step before the target done; the refusal
  // must still hold on the steps it leaves alone.
  const untouched = run.steps.filter((step) => {
    const idx = flowSteps.indexOf(step.name);
    return idx < 0 || idx >= targetIdx;
  });
  if (!isCompletionPrerequisiteFailure({ status: run.status, steps: untouched }))
    throw new Error(
      `Cannot replay ${flowSteps[targetIdx]}: run ${run.id} retains its slot for a refused completion prerequisite — replay from the refused step or earlier`,
    );
}

/**
 * Only the named discard may release a retained completion slot, so a replay
 * that selects a fresh slot cannot settle the claim the run still holds.
 */
export function assertReselectionKeepsRetainedSlot(
  run: NonNullable<ReturnType<typeof getRun>>,
  slot: Readonly<Record<string, unknown>> | null,
  stepName: string,
): void {
  if (slot?.current_run_id !== run.id) return;
  throw new Error(
    `Cannot replay ${stepName}: run ${run.id} retains slot ${run.slotId} for a refused completion prerequisite; a fresh slot selection would abandon it. Replay a step after ${PS.FIND_SLOT} to keep its checkout, or discard it first through slot.release RPC with forceReset:true and expectedRunId:${run.id}`,
  );
}

/**
 * Release must confirm the old worker stopped on the slot's machine, so an
 * offline machine keeps the slot held: neither a retry nor the discard can
 * finish until it returns.
 */
export function unreleasedPriorSlotError(
  slotId: string,
  runId: string,
  cause: string,
  origin?: unknown,
): Error {
  return new Error(
    `Slot ${slotId} could not be released before restarting this run (${cause}). ` +
      `If its machine is offline, bring it back first; then replay again, or discard the workspace through slot.release RPC with forceReset:true and expectedRunId:${runId}`,
    origin === undefined ? undefined : { cause: origin },
  );
}

export function assertReplayAfterDispatchAllowed(
  existing: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
  replayStepName: string,
  dispatchAdopted = false,
): void {
  const workerLifecycleSteps = new Set<string>([PS.MONITOR, PS.REVIEW]);
  if (!workerLifecycleSteps.has(replayStepName)) return;
  if (!flowSteps || targetIdx < 0) return;
  const dispatchIdx = flowSteps.indexOf(PS.DISPATCH);
  if (dispatchIdx < 0 || targetIdx <= dispatchIdx) return;
  // Adoption already proved delivery from the worker's own fresh signal; the
  // step itself is only marked done once the slot reclaim succeeds.
  if (dispatchAdopted) return;

  const dispatchStep = existing.steps.find((candidate) => candidate.name === PS.DISPATCH);
  if (!dispatchStep) {
    throw new Error(
      `Cannot replay ${replayStepName}: dispatch has not completed — replay from dispatch instead`,
    );
  }
  if (dispatchStep.status === 'done') return;
  if (dispatchStep.status === 'failed') {
    throw new Error(
      `Cannot replay ${replayStepName}: dispatch failed — replay from dispatch instead`,
    );
  }
  throw new Error(
    `Cannot replay ${replayStepName}: dispatch has not completed — replay from dispatch instead`,
  );
}

export function replaySlotReclaimCheck(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  options?: { ownerRunExists?: (ownerId: string) => boolean },
): SlotReclaimCheck {
  // A slot mid-release must never be reclaimed — even by the same run id
  // (the release is tearing that very claim down and would kill/reset
  // whatever lands here). This closes the same-run-id ABA on the owner check.
  if (slot.phase === SLOT_PHASE_RELEASING) {
    return { ok: false, reason: 'not-reclaimable', lifecycle: 'busy/releasing' };
  }
  // A pending handoff reservation for another run blocks reclaim the same
  // way a release fence does — the reserved run's delivery is in flight.
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (reserved && reserved !== runId) {
    return { ok: false, reason: 'owned-by-other', owner: reserved };
  }
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  if (owner && owner !== runId) {
    const ownerStillActive = options?.ownerRunExists?.(owner) ?? true;
    if (ownerStillActive) return { ok: false, reason: 'owned-by-other', owner };
    return { ok: true };
  }

  const lifecycle = typeof slot.lifecycle === 'string' ? slot.lifecycle : '';
  if (owner === runId) return { ok: true };
  if (lifecycle === '' || lifecycle === 'ready' || lifecycle === 'released') return { ok: true };
  return { ok: false, reason: 'not-reclaimable', lifecycle };
}
