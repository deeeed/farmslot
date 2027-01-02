import { isCompletionPrerequisiteFailure, isTerminalRunStatus, type Run } from '@farmslot/protocol';

import { SLOT_CLEANUP_STOP_UNCONFIRMED } from '../core/index.js';
import { SLOT_CLEANUP_AWAITING_MOUNT } from '../core/slot-status-row.js';
import { isActiveSlotHolder } from '../methods/dispatch/slot-scoring.js';

/** The census blocker for a process still running in the slot repository. */
export function processInSlotRepoReason(pid: string): string {
  return `Process ${pid} still uses the slot repository; slot teardown was skipped`;
}

export const UNREADABLE_CENSUS_REASON =
  'Workspace process identity census is unreadable; slot teardown was skipped';

const [processReasonHead, processReasonTail] = processInSlotRepoReason('\0').split('\0');

/** Extract the blocking PID from a workspace census hold reason, or null if not a PID hold. */
export function extractProcessInSlotRepoPid(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  if (!reason.startsWith(processReasonHead) || !reason.endsWith(processReasonTail)) return null;
  const pid = reason.slice(processReasonHead.length, -processReasonTail.length);
  return /^\d+$/.test(pid) ? pid : null;
}

/** A hold the workspace census wrote: its process exits by itself, so the hold clears. */
export function isWorkspaceCensusReason(reason: unknown): boolean {
  if (typeof reason !== 'string') return false;
  if (reason === UNREADABLE_CENSUS_REASON) return true;
  return extractProcessInSlotRepoPid(reason) !== null;
}

export const PID_BLOCK_ALERT_THRESHOLD = 3;

export interface OccupiedPidHealthAlert {
  event: 'slot.occupied-pid-blocked';
  slotId: string;
  runId: string;
  pid: string;
  heldReason: string;
  consecutiveBlocks: number;
  firstBlockedAt: string;
  ageMs: number;
  observedAt: string;
}

interface ConsecutivePidBlockEntry {
  runId: string;
  pid: string;
  count: number;
  firstBlockedAt: number;
  alertEmitted: boolean;
}

const consecutivePidBlocks = new Map<string, ConsecutivePidBlockEntry>();

export interface OccupiedHoldBackoffState {
  key: string;
  nextAttemptAt: number;
  backoffMs: number;
}

/** Shared in-memory per-slot backoff state for `reconcileOccupiedHold` (cleared on slot release). */
export const occupiedHoldStates = new Map<string, OccupiedHoldBackoffState>();
export const occupiedHoldDemandRecheckAt = new Map<string, number>();

/** Reset per-slot exponential backoff (on manual release, mount recovery, or tests). */
export function resetOccupiedHoldBackoff(slotId?: string): void {
  if (slotId === undefined) {
    occupiedHoldStates.clear();
    occupiedHoldDemandRecheckAt.clear();
  } else {
    occupiedHoldStates.delete(slotId);
    occupiedHoldDemandRecheckAt.delete(slotId);
  }
}

/** Reset consecutive identical-PID block tracking (one slot or all slots in tests). */
export function clearConsecutivePidBlock(slotId?: string): void {
  if (slotId === undefined) consecutivePidBlocks.clear();
  else consecutivePidBlocks.delete(slotId);
}

/**
 * Record an identical PID teardown block on `slotId`. Emits one structured health alert
 * once `PID_BLOCK_ALERT_THRESHOLD` consecutive identical blocks occur for the same
 * `(slotId, runId, pid)`, and stays silent until the PID changes or the slot clears.
 */
export function recordConsecutivePidBlock(
  slotId: string,
  runId: string,
  pid: string,
  heldReason: string,
  nowMs = Date.now(),
): OccupiedPidHealthAlert | null {
  const existing = consecutivePidBlocks.get(slotId);
  const entry: ConsecutivePidBlockEntry =
    existing && existing.runId === runId && existing.pid === pid
      ? { ...existing, count: existing.count + 1 }
      : { runId, pid, count: 1, firstBlockedAt: nowMs, alertEmitted: false };
  if (entry.count >= PID_BLOCK_ALERT_THRESHOLD && !entry.alertEmitted) {
    entry.alertEmitted = true;
    consecutivePidBlocks.set(slotId, entry);
    const alert: OccupiedPidHealthAlert = {
      event: 'slot.occupied-pid-blocked',
      slotId,
      runId,
      pid,
      heldReason,
      consecutiveBlocks: entry.count,
      firstBlockedAt: new Date(entry.firstBlockedAt).toISOString(),
      ageMs: Math.max(0, nowMs - entry.firstBlockedAt),
      observedAt: new Date(nowMs).toISOString(),
    };
    console.warn(`[slot.health-alert] ${JSON.stringify(alert)}`);
    return alert;
  }
  consecutivePidBlocks.set(slotId, entry);
  return null;
}

/**
 * Lightweight read-only PID pre-check before repeating slot resource shutdowns on an
 * already-held slot. Returns the unchanged PID blocker string when teardown should skip
 * resource shutdowns, or `null` to proceed with normal teardown.
 */
export async function precheckUnchangedPidHold(
  run: Run,
  slotId: string,
  readRow: (slotId: string) => Promise<Readonly<Record<string, unknown>> | null>,
  inspectBlocker: () => Promise<string | null>,
): Promise<string | null> {
  const initialRow = await readRow(slotId);
  const priorBlockedPid = extractProcessInSlotRepoPid(initialRow?.held_reason);
  const retryingPidHeldSlot = Boolean(
    priorBlockedPid &&
    initialRow?.lifecycle === 'held' &&
    initialRow.phase === 'occupied' &&
    !initialRow.current_run_id &&
    initialRow.cleanup_run_id === run.id &&
    initialRow[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true,
  );
  if (!retryingPidHeldSlot || !priorBlockedPid) return null;
  const preCheckBlocker = await inspectBlocker();
  if (extractProcessInSlotRepoPid(preCheckBlocker) === priorBlockedPid && preCheckBlocker) {
    recordConsecutivePidBlock(slotId, run.id, priorBlockedPid, preCheckBlocker);
    return preCheckBlocker;
  }
  clearConsecutivePidBlock(slotId);
  return null;
}

/** Update consecutive PID block tracking from a completed teardown blocker check. */
export function recordPidBlockerOutcome(
  slotId: string,
  runId: string,
  blocker: string | null,
): void {
  const blockedPid = extractProcessInSlotRepoPid(blocker);
  if (blockedPid && blocker) recordConsecutivePidBlock(slotId, runId, blockedPid, blocker);
  else if (!blocker) clearConsecutivePidBlock(slotId);
}

export type CleanupHoldRun = Pick<Run, 'id' | 'slotId' | 'status' | 'park'> &
  Partial<Pick<Run, 'steps'>>;

/** The run whose cleanup a held slot retries, or undefined when the hold grants no authority. */
export function cleanupHoldRunId(row: Readonly<Record<string, unknown>>): string | undefined {
  const runId = row.current_run_id || row.cleanup_run_id;
  return typeof runId === 'string' ? runId : undefined;
}

/** Whether this hold's cleanup was deferred by its volume and waits for it to be reported mounted. */
export function holdAwaitingMount(row: Readonly<Record<string, unknown>>): boolean {
  const runId = cleanupHoldRunId(row);
  return runId !== undefined && row[SLOT_CLEANUP_AWAITING_MOUNT] === runId;
}

/**
 * Whether the held-slot pass may retry `run`'s cleanup of this occupied slot. Not while the hold
 * awaits its volume (`holdAwaitingMount`): `reconcileOccupiedHold` clears that once it is mounted.
 */
export function occupiedHoldRetryable<T extends CleanupHoldRun>(
  slotId: string,
  row: Readonly<Record<string, unknown>>,
  run: T | undefined,
): run is T {
  return Boolean(
    row.lifecycle === 'held' &&
    row.phase === 'occupied' &&
    row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
    !holdAwaitingMount(row) &&
    run &&
    run.slotId === slotId &&
    isTerminalRunStatus(run.status) &&
    // A cancelled run keeps the slot it still owns for replay until release,
    // delete or archive (ADR-054); its cleanup hold is retried as before.
    !(run.status === 'cancelled' && row.current_run_id === run.id) &&
    !isCompletionPrerequisiteFailure(run) &&
    !isActiveSlotHolder(run),
  );
}

/** How the held-slot pass finds the run whose cleanup it retries, archived runs included. */
export type CleanupHoldLookup = (id: string) => Promise<CleanupHoldRun | undefined>;

/**
 * A finished run's cleanup found a process still exiting in the slot repository. The held-slot
 * pass retries that cleanup every minute and releases the slot once the process is gone, so a
 * claim can wait for it instead of failing. `lookup` must be the pass's own (getRunWithArchived).
 */
export async function cleanupHoldClearsSoon(
  slotId: string,
  row: Readonly<Record<string, unknown>> | null,
  lookup: CleanupHoldLookup,
): Promise<boolean> {
  if (!row || row.current_run_id || row.handoff_run_id) return false;
  if (!isWorkspaceCensusReason(row.held_reason)) return false;
  const runId = cleanupHoldRunId(row);
  return runId !== undefined && occupiedHoldRetryable(slotId, row, await lookup(runId));
}
