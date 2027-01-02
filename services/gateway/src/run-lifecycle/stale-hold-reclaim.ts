// stale-hold-reclaim.ts — the reconciler's decision for an occupied `held` slot whose
// run has finished (done, failed, cancelled) or no longer exists (MANUAL-000227).
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isTerminalRunStatus,
  type Run,
} from '@farmslot/protocol';

import { readSlotRow, SLOT_CLEANUP_STOP_UNCONFIRMED, updateSlotStatusIf } from '../core/index.js';
import { SLOT_CLEANUP_AWAITING_MOUNT } from '../core/slot-status-row.js';
import { slotMountConfirmed } from '../fleet/slot-storage.js';
import { isActiveSlotHolder } from '../methods/dispatch/slot-scoring.js';
import { getRunWithArchived, runRecordAbsent } from '../runs/store.js';

import { cleanupHoldRunId, clearConsecutivePidBlock, holdAwaitingMount } from './cleanup-hold.js';
import { reclaimRunlessHold, retryOccupiedRunSlot } from './slot-teardown.js';

export const OCCUPIED_HOLD_BACKOFF_MIN_MS = 5 * 60_000;
export const OCCUPIED_HOLD_BACKOFF_MAX_MS = 60 * 60_000;

interface OccupiedHoldBackoffState {
  key: string;
  nextAttemptAt: number;
  backoffMs: number;
}

const occupiedHoldStates = new Map<string, OccupiedHoldBackoffState>();

function occupiedHoldKey(runId: string | undefined, heldReason: string | null): string {
  return `${runId ?? ''}\0${heldReason ?? ''}`;
}

/** Reset per-slot exponential backoff (on manual release, mount recovery, or tests). */
export function resetOccupiedHoldBackoff(slotId?: string): void {
  if (slotId === undefined) occupiedHoldStates.clear();
  else occupiedHoldStates.delete(slotId);
}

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

export type StaleHoldRun = Pick<Run, 'id' | 'slotId' | 'status' | 'park'> &
  Partial<Pick<Run, 'steps'>>;

/**
 * Whether this occupied hold belongs to a run that can no longer use it. Holds that name
 * no run (an operator's or another tool's), live runs and their gates, handoffs, workspace
 * recoveries and unconfirmed worker stops are never stale. Nor is a cancelled run's replay
 * hold: it is released on demand only (ADR-054). A `missing` hold is only a candidate: its
 * reclaim still needs confirmed absence and a quiet checkout.
 */
export function staleTerminalHold(
  slotId: string,
  row: Readonly<Record<string, unknown>>,
  run: StaleHoldRun | undefined,
): StaleTerminalHold | null {
  if (row.lifecycle !== 'held' || row.phase !== 'occupied') return null;
  if (row.handoff_run_id || row.workspace_recovery || row[SLOT_CLEANUP_STOP_UNCONFIRMED] === true)
    return null;
  const runId = cleanupHoldRunId(row);
  if (runId === undefined) return null;
  const heldReason = typeof row.held_reason === 'string' ? row.held_reason : null;
  if (!run) return { slotId, runId, runStatus: 'missing', heldReason };
  if (
    run.slotId !== slotId ||
    !isTerminalRunStatus(run.status) ||
    isActiveSlotHolder(run) ||
    isHeldForResultDecision(run) ||
    isCompletionPrerequisiteFailure(run)
  )
    return null;
  if (run.status === 'cancelled' && row.current_run_id === run.id) return null;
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

/**
 * The reconciler's pass over one occupied `held` slot. A stale hold is released back to
 * ready and audited; any other hold keeps the guarded cleanup retry it always had. Every
 * release acts only on the hold this pass inspected.
 */
export async function reconcileOccupiedHold(
  slotId: string,
  now: () => number = Date.now,
): Promise<boolean> {
  let row = await readSlotRow(slotId);
  if (!row || row.lifecycle !== 'held' || row.phase !== 'occupied') {
    occupiedHoldStates.delete(slotId);
    return false;
  }
  // A cleanup deferred by its volume stays held, across restarts, until the volume is reported
  // mounted; a node that cannot report volumes never confirms it.
  if (holdAwaitingMount(row)) {
    if (!slotMountConfirmed(slotId)) return false;
    const awaiting = row[SLOT_CLEANUP_AWAITING_MOUNT];
    await updateSlotStatusIf(slotId, (slot) => slot[SLOT_CLEANUP_AWAITING_MOUNT] === awaiting, {
      [SLOT_CLEANUP_AWAITING_MOUNT]: null,
    });
    occupiedHoldStates.delete(slotId);
    row = await readSlotRow(slotId);
    if (!row || row.lifecycle !== 'held' || row.phase !== 'occupied') return false;
  }
  const runId = cleanupHoldRunId(row);
  const heldReason = typeof row.held_reason === 'string' ? row.held_reason : null;
  const key = occupiedHoldKey(runId, heldReason);
  const nowMs = now();
  let state = occupiedHoldStates.get(slotId);
  if (!state || state.key !== key) {
    // New hold or changed heldReason: retry immediately on this pass, then back off if unchanged.
    state = { key, nextAttemptAt: nowMs, backoffMs: 0 };
    occupiedHoldStates.set(slotId, state);
  }
  if (nowMs < state.nextAttemptAt) return false;

  const run = runId ? await getRunWithArchived(runId) : undefined;
  const hold = staleTerminalHold(slotId, row, run);
  let released: boolean;
  if (hold?.runStatus === 'missing') {
    // A lookup miss is not absence (an unreadable archive record is skipped), and with no
    // run only a fresh census of the checkout can show nothing still uses it.
    released =
      (await runRecordAbsent(hold.runId)) && (await reclaimRunlessHold(slotId, row, hold.runId));
    if (released) recordStaleHoldReclaimed(hold);
  } else {
    released = await retryOccupiedRunSlot(slotId, hold?.runId);
    if (released && hold) recordStaleHoldReclaimed(hold);
  }
  if (released) {
    occupiedHoldStates.delete(slotId);
    clearConsecutivePidBlock(slotId);
    return true;
  }
  // Check whether the hold's reason changed during the retry; reset backoff immediately if so.
  const after = await readSlotRow(slotId);
  if (!after || after.lifecycle !== 'held' || after.phase !== 'occupied') {
    occupiedHoldStates.delete(slotId);
    return false;
  }
  const afterKey = occupiedHoldKey(
    cleanupHoldRunId(after),
    typeof after.held_reason === 'string' ? after.held_reason : null,
  );
  if (afterKey !== key) {
    occupiedHoldStates.delete(slotId);
    return false;
  }
  const nextBackoffMs = Math.min(
    OCCUPIED_HOLD_BACKOFF_MAX_MS,
    Math.max(OCCUPIED_HOLD_BACKOFF_MIN_MS, state.backoffMs * 2),
  );
  occupiedHoldStates.set(slotId, {
    key,
    backoffMs: nextBackoffMs,
    nextAttemptAt: now() + nextBackoffMs,
  });
  return false;
}
