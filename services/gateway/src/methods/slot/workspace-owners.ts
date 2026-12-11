import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isTerminalRunStatus,
  type SlotWorkspace,
  type SlotWorkspaceIdentity,
} from '@farmslot/protocol';

import { readSlotRow, updateSlotStatusIf } from '../../core/index.js';
import {
  findActiveGateHeldRunForSlot,
  findGateParkedRunForSlot,
} from '../../run-engine/gate-held-lifecycle.js';
import { getAllRuns, getRunWithArchived } from '../../runs/store.js';
import { isActiveSlotHolder, slotPinIsRequestOnly } from '../dispatch/slot-scoring.js';

type SlotRow = Readonly<Record<string, unknown>>;

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * A cleanup owner a pending recovery may take over: a done or failed run with no result or
 * completion gate. A cancelled run keeps its owner-bound release action.
 */
export async function isTerminalCleanupOwner(row: SlotRow): Promise<boolean> {
  const owner = text(row.cleanup_run_id);
  const run = owner ? await getRunWithArchived(owner) : undefined;
  return (
    !!run &&
    (run.status === 'done' || run.status === 'failed') &&
    !isHeldForResultDecision(run) &&
    !isCompletionPrerequisiteFailure(run)
  );
}

/**
 * A pending recovery takes over a finished run's unfinished cleanup (its release reruns the same
 * stop), so the run no longer holds the slot. False while an owner the recovery waits for remains.
 */
export async function adoptFinishedCleanup(slotId: string, row: SlotRow): Promise<boolean> {
  const owner = text(row.cleanup_run_id);
  if (!owner) return true;
  if (!row.workspace_recovery || !(await isTerminalCleanupOwner(row))) return false;
  const journal = JSON.stringify(row.workspace_recovery);
  return updateSlotStatusIf(
    slotId,
    (current) =>
      current.cleanup_run_id === owner &&
      current.slot_epoch === row.slot_epoch &&
      JSON.stringify(current.workspace_recovery) === journal,
    { cleanup_run_id: null },
  );
}

/**
 * The row a recovery starts from. With a pending journal, a finished run's cleanup is taken over
 * first, whether the entry came from `--recover` alone or with the identity the CLI observed.
 * That owner is the only change this entry made, so it leaves the expected identity too.
 */
export async function readRecoveryEntry(
  slotId: string,
  expected: SlotWorkspaceIdentity | undefined,
): Promise<{ row: SlotRow | null; expected: SlotWorkspaceIdentity | undefined }> {
  const row = await readSlotRow(slotId);
  const owner = text(row?.cleanup_run_id);
  if (!row || !owner || !(await adoptFinishedCleanup(slotId, row))) return { row, expected };
  return {
    row: await readSlotRow(slotId),
    expected: expected?.cleanupRunId === owner ? { ...expected, cleanupRunId: null } : expected,
  };
}

/** Who holds the inspected checkout, and whether a pending recovery may take over its cleanup. */
export async function readWorkspaceOwners(
  slotId: string,
  row: Readonly<Record<string, unknown>>,
  work: SlotWorkspace,
): Promise<void> {
  work.protectedReason = await workspaceProtectedReason(slotId, row);
  work.terminalOwner = !!work.currentRunId && !work.protectedReason;
  if (work.cleanupRunId) work.terminalCleanupOwner = await isTerminalCleanupOwner(row);
}

export async function workspaceProtectedReason(
  slotId: string,
  row: Readonly<Record<string, unknown>>,
): Promise<string | undefined> {
  if (findActiveGateHeldRunForSlot(slotId)) return 'Resolve the publication gate before releasing';
  const owner = text(row.current_run_id);
  const active = getAllRuns().find(
    (run) => run.slotId === slotId && isActiveSlotHolder(run) && !slotPinIsRequestOnly(run, row),
  );
  if (active) return `Run ${active.id.slice(0, 8)} still needs this checkout`;
  const parked = findGateParkedRunForSlot(slotId);
  if (parked && (!owner || owner === parked.id)) return 'Slot retains a parked workspace';
  if (!owner) return undefined;
  const run = await getRunWithArchived(owner);
  if (!run) return 'The owning run record is missing';
  if (run.status === 'cancelled') return 'Use the owner-bound cancelled-run release action';
  if (isHeldForResultDecision(run) || isCompletionPrerequisiteFailure(run))
    return 'Resolve the owning run result or completion gate';
  if (!isTerminalRunStatus(run.status)) return `Run ${run.id.slice(0, 8)} is still active`;
  return undefined;
}
