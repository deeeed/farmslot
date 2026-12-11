import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isTerminalRunStatus,
  sameSlotWorkspace,
  type SlotRecovery,
  type SlotRecoveryPhase,
  type SlotWorkspace,
} from '@farmslot/protocol';

import { readSlotRow, SLOT_CLEANUP_STOP_UNCONFIRMED } from '../../core/index.js';
import {
  findActiveGateHeldRunForSlot,
  findGateParkedRunForSlot,
} from '../../run-engine/gate-held-lifecycle.js';
import {
  SHUTDOWN_HOOK_SETTLE_GRACE_MS,
  stopSlotResources,
} from '../../run-lifecycle/slot-resource-stop.js';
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
 * The finished run whose unfinished cleanup a pending recovery takes over, or null. Read-only: the
 * owner stays on the row, under the recovery fence, until that recovery's release has stopped it.
 */
export async function adoptableCleanupOwner(row: SlotRow): Promise<string | null> {
  const owner = text(row.cleanup_run_id);
  return owner && row.workspace_recovery && (await isTerminalCleanupOwner(row)) ? owner : null;
}

/** Why a `--recover` entry may not start; an adoptable finished cleanup owner does not block. */
export async function recoverEntryRefusal(
  slotId: string,
  row: SlotRow | null,
  adoptedCleanup: string | null,
): Promise<string | undefined> {
  if (!row?.workspace_recovery) return 'Slot has no pending workspace recovery';
  if ((text(row.cleanup_run_id) && !adoptedCleanup) || text(row.handoff_run_id))
    return 'Slot has a cleanup or handoff owner';
  return workspaceProtectedReason(slotId, row);
}

/**
 * The journal phases a recovery may skip. An adopted owner's stop is unproven, so its cleanup
 * always runs again.
 */
export function resumedRecoveryPhases(
  existing: SlotRecovery | undefined,
  workspace: SlotWorkspace,
  adoptedCleanup: string | null,
): SlotRecoveryPhase[] {
  const kept: SlotRecoveryPhase[] =
    existing && sameSlotWorkspace(existing.identity, workspace)
      ? existing.completed
      : existing?.completed.includes('cleanup')
        ? ['cleanup']
        : [];
  return adoptedCleanup ? kept.filter((phase) => phase !== 'cleanup') : kept;
}

/**
 * Rerun an adopted owner's unconfirmed shutdown hooks while `fenced` holds. The release that
 * follows keeps infrastructure up, so only these hooks can confirm the stop. Throws while any
 * stop stays unconfirmed; the owner and its unconfirmed flag remain on the row.
 */
export async function confirmAdoptedCleanupStop(
  slotId: string,
  cleanupRunId: string,
  fenced: (row: SlotRow) => boolean,
): Promise<void> {
  const row = await readSlotRow(slotId);
  if (row?.[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true) return;
  const stillOwned = async () => {
    const current = await readSlotRow(slotId);
    return !!current && fenced(current) && text(current.cleanup_run_id) === cleanupRunId;
  };
  const stopped = await stopSlotResources(
    slotId,
    cleanupRunId,
    stillOwned,
    [],
    SHUTDOWN_HOOK_SETTLE_GRACE_MS,
  );
  const failure = 'lost' in stopped ? stopped.lost : stopped.failures.join('; ');
  if (failure) throw new Error(`Cleanup stop is still unconfirmed: ${failure}`);
}

/** A release under the recovery fence stopped the slot's processes, so any cleanup hold ends. */
export const STOPPED_CLEANUP_FIELDS = {
  cleanup_run_id: null,
  [SLOT_CLEANUP_STOP_UNCONFIRMED]: null,
} as const;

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
