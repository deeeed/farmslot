// stale-hold-reclaim.ts — the reconciler's decision for an occupied `held` slot whose
// run has finished (done, failed, cancelled) or no longer exists (MANUAL-000227).
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isTerminalRunStatus,
  type Run,
} from '@farmslot/protocol';

import { readSlotRow, resetSlotIf, SLOT_CLEANUP_STOP_UNCONFIRMED } from '../core/index.js';
import { isActiveSlotHolder, slotPinIsRequestOnly } from '../methods/dispatch/slot-scoring.js';
import { getRun, getRunWithArchived, listRuns } from '../runs/store.js';

import { reclaimCancelledSlot } from './cancelled-slot-reclaim.js';
import { cleanupHoldRunId, isWorkspaceCensusReason } from './cleanup-hold.js';
import { retryOccupiedRunSlot } from './slot-teardown.js';

/**
 * How long a cancelled run keeps the slot it owns for replay (ADR-054) before the
 * reconciler reclaims it. A new dispatch that needs the slot still reclaims it at once.
 */
export const CANCELLED_REPLAY_HOLD_RECLAIM_MS = 30 * 60_000;

export type StaleHoldRunStatus = 'done' | 'failed' | 'cancelled' | 'missing';

export interface StaleTerminalHold {
  slotId: string;
  runId: string;
  runStatus: StaleHoldRunStatus;
  heldReason: string | null;
}

/** The structured audit record logged for every reclaimed stale hold. */
export interface StaleHoldReclaimedEvent extends StaleTerminalHold {
  event: 'slot.stale-hold-reclaimed';
  reclaimedAt: string;
}

export type StaleHoldRun = Pick<
  Run,
  'id' | 'slotId' | 'status' | 'park' | 'updatedAt' | 'statusChangedAt'
> &
  Partial<Pick<Run, 'steps'>>;

/**
 * Whether this occupied hold belongs to a run that can no longer use it. Holds that name
 * no run (an operator's or another tool's), live runs and their gates, handoffs, workspace
 * recoveries, unconfirmed worker stops and a gone run's process census holds are never stale. A cancelled run's replay hold
 * becomes stale after {@link CANCELLED_REPLAY_HOLD_RECLAIM_MS}.
 */
export function staleTerminalHold(
  slotId: string,
  row: Readonly<Record<string, unknown>>,
  run: StaleHoldRun | undefined,
  nowMs: number,
): StaleTerminalHold | null {
  if (row.lifecycle !== 'held' || row.phase !== 'occupied') return null;
  if (row.handoff_run_id || row.workspace_recovery || row[SLOT_CLEANUP_STOP_UNCONFIRMED] === true)
    return null;
  const runId = cleanupHoldRunId(row);
  if (runId === undefined) return null;
  const heldReason = typeof row.held_reason === 'string' ? row.held_reason : null;
  // A census hold means a process still uses the checkout; with no run, nothing can stop it.
  if (!run)
    return isWorkspaceCensusReason(heldReason)
      ? null
      : { slotId, runId, runStatus: 'missing', heldReason };
  if (
    run.slotId !== slotId ||
    !isTerminalRunStatus(run.status) ||
    isActiveSlotHolder(run) ||
    isHeldForResultDecision(run) ||
    isCompletionPrerequisiteFailure(run)
  )
    return null;
  if (run.status === 'cancelled' && row.current_run_id === run.id) {
    const since = Date.parse(run.statusChangedAt ?? run.updatedAt);
    if (!Number.isFinite(since) || nowMs - since < CANCELLED_REPLAY_HOLD_RECLAIM_MS) return null;
  }
  return { slotId, runId, runStatus: run.status as StaleHoldRunStatus, heldReason };
}

function recordStaleHoldReclaimed(hold: StaleTerminalHold): void {
  const event: StaleHoldReclaimedEvent = {
    event: 'slot.stale-hold-reclaimed',
    ...hold,
    reclaimedAt: new Date().toISOString(),
  };
  console.log(`[slot.reclaim] ${JSON.stringify(event)}`);
}

/** A run other than a request-only pin occupies the slot. */
function liveHolder(slotId: string, row: Readonly<Record<string, unknown>>): boolean {
  return listRuns({ active: true }).runs.some(
    (run) => run.slotId === slotId && isActiveSlotHolder(run) && !slotPinIsRequestOnly(run, row),
  );
}

/**
 * The reconciler's pass over one occupied `held` slot. A stale hold is released back to
 * ready and audited; any other hold keeps the guarded cleanup retry it always had.
 */
export async function reconcileOccupiedHold(slotId: string): Promise<boolean> {
  const row = await readSlotRow(slotId);
  const runId = row ? cleanupHoldRunId(row) : undefined;
  const run = runId ? await getRunWithArchived(runId) : undefined;
  const hold = row ? staleTerminalHold(slotId, row, run, Date.now()) : null;
  if (hold?.runStatus === 'missing') {
    // No run is left to clean up after, replay or decide on: the row is all that remains.
    const reset = await resetSlotIf(
      slotId,
      (current) =>
        current.lifecycle === 'held' &&
        current.phase === 'occupied' &&
        cleanupHoldRunId(current) === hold.runId &&
        !current.handoff_run_id &&
        current[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
        !getRun(hold.runId) &&
        !liveHolder(slotId, current),
    );
    if (reset) recordStaleHoldReclaimed(hold);
    return reset;
  }
  if (hold?.runStatus === 'cancelled' && row?.current_run_id === hold.runId) {
    let reclaimed: boolean;
    try {
      reclaimed = await reclaimCancelledSlot(slotId, null);
    } catch (error) {
      // A refused cleanup keeps the hold and its replay refusal; the next pass retries it.
      // Reporting it here keeps one slot's refusal from ending the pass for the others.
      console.warn(
        `[slot.reclaim] ${slotId}: cancelled run ${hold.runId} keeps its hold: ${(error as Error).message}`,
      );
      return false;
    }
    if (reclaimed) recordStaleHoldReclaimed(hold);
    return reclaimed;
  }
  const released = await retryOccupiedRunSlot(slotId);
  if (released && hold) recordStaleHoldReclaimed(hold);
  return released;
}
