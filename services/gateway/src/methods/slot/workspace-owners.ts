import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isTerminalRunStatus,
  sameSlotWorkspace,
  type SlotRecovery,
  type SlotRecoveryPhase,
  type SlotWorkspace,
} from '@farmslot/protocol';

import { SLOT_CLEANUP_STOP_UNCONFIRMED, updateSlotStatusIf } from '../../core/index.js';
import { BlindRestoreOutcomeUnknownError } from '../../evals/blind-restore-state.js';
import { recoveryFromRow } from '../../fleet/slot-recovery.js';
import {
  findActiveGateHeldRunForSlot,
  findGateParkedRunForSlot,
} from '../../run-engine/gate-held-lifecycle.js';
import { getAllRuns, getRunWithArchived } from '../../runs/store.js';
import { isActiveSlotHolder, slotPinIsRequestOnly } from '../dispatch/slot-scoring.js';

type SlotRow = Readonly<Record<string, unknown>>;

/** A cancelled run still owns the checkout for replay. */
export const CANCELLED_OWNER_REASON = 'Use the owner-bound cancelled-run release action';

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

export async function recordWorkspaceRecoveryFailure(
  slotId: string,
  recovery: SlotRecovery,
  error: unknown,
  detail: string,
): Promise<void> {
  await updateSlotStatusIf(
    slotId,
    (row) =>
      (Number(row.slot_epoch) || 0) === recovery.identity.epoch &&
      recoveryFromRow(row)?.id === recovery.id,
    {
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: `Recovery ${recovery.phase}: ${detail}`,
      workspace: null,
      workspace_error: detail,
      workspace_recovery: { ...recovery, error: detail },
      releasing_since: null,
      ...(error instanceof BlindRestoreOutcomeUnknownError
        ? { [SLOT_CLEANUP_STOP_UNCONFIRMED]: true }
        : {}),
    },
  );
}

/** A done or failed cleanup owner with no result or completion gate; cancelled keeps its action. */
async function finishedCleanupOwner(row: SlotRow): Promise<string | null> {
  const owner = text(row.cleanup_run_id);
  const run = owner ? await getRunWithArchived(owner) : undefined;
  return run &&
    (run.status === 'done' || run.status === 'failed') &&
    !isHeldForResultDecision(run) &&
    !isCompletionPrerequisiteFailure(run)
    ? run.id
    : null;
}

/**
 * A cleanup owner a pending recovery may take over: a finished run whose resource stop did not
 * stay unconfirmed. Recovery cannot prove an earlier stop's closeout, so that one keeps the hold.
 */
export async function isTerminalCleanupOwner(row: SlotRow): Promise<boolean> {
  return row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true && !!(await finishedCleanupOwner(row));
}

/**
 * The finished run whose unfinished cleanup a pending recovery takes over, or null. Read-only: the
 * owner stays on the row, under the recovery fence, until that recovery's release has stopped it.
 */
export async function adoptableCleanupOwner(row: SlotRow): Promise<string | null> {
  const owner = text(row.cleanup_run_id);
  return owner && row.workspace_recovery && (await isTerminalCleanupOwner(row)) ? owner : null;
}

/**
 * Why a recovery entry may not start. A finished cleanup owner whose resource stop never
 * confirmed holds the slot for manual intervention on both request shapes: recovery cannot prove
 * that stop finished, and no command clears the hold yet. On `--recover`, an adoptable finished
 * cleanup owner does not block.
 */
export async function recoverEntryRefusal(
  { slotId, recover }: { slotId: string; recover?: boolean },
  row: SlotRow | null,
  adoptedCleanup: string | null,
): Promise<string | undefined> {
  if (row?.[SLOT_CLEANUP_STOP_UNCONFIRMED] === true) {
    const unconfirmed = await finishedCleanupOwner(row);
    if (unconfirmed)
      return `Run ${unconfirmed.slice(0, 8)}'s cleanup stop on slot ${slotId} is unconfirmed; recovery cannot prove its resources stopped, so the slot needs manual intervention`;
    if (row.workspace_recovery)
      return `Slot ${slotId} has an unconfirmed Git restore and needs manual intervention`;
  }
  if (!recover) return undefined;
  if (!row?.workspace_recovery) return undefined;
  if (text(row.handoff_run_id) || (text(row.cleanup_run_id) && !adoptedCleanup))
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

/** A handoff or another run's cleanup still outranks the run that holds the slot. */
function otherOwnerWaits(work: SlotWorkspace, ownerRunId: string): boolean {
  return Boolean(work.handoffRunId || (work.cleanupRunId && work.cleanupRunId !== ownerRunId));
}

/**
 * Whether an owner keeps an inspection from reading publication. With `settledHold`, a hold whose
 * run has ended (a cancelled owner, or a finished run's adoptable cleanup) is read anyway, so
 * automatic reclaim can tell merged work from unmerged work; it grants no ownership. With
 * `ownerRunId`, the run that holds the slot reads its own work.
 */
export function ownerBlocksPublicationRead(
  row: SlotRow,
  work: SlotWorkspace,
  options: { fetch?: boolean; settledHold?: boolean; ownerRunId?: string },
): boolean {
  if (options.ownerRunId && work.currentRunId === options.ownerRunId)
    return otherOwnerWaits(work, options.ownerRunId);
  if (
    options.settledHold &&
    row.lifecycle === 'held' &&
    row.phase === 'occupied' &&
    row.agent !== 'working' &&
    !work.handoffRunId
  )
    return work.protectedReason
      ? work.protectedReason !== CANCELLED_OWNER_REASON || !!work.cleanupRunId
      : !!work.cleanupRunId && !work.terminalCleanupOwner;
  return Boolean(
    work.protectedReason ||
    work.cleanupRunId ||
    work.handoffRunId ||
    row.lifecycle === 'manual' ||
    (row.agent === 'working' && !(row.workspace_recovery && work.terminalOwner)) ||
    (row.lifecycle === 'busy' && !work.terminalOwner && !options.fetch) ||
    (row.phase === 'releasing' && !options.fetch) ||
    (row.lifecycle === 'held' && row.phase === 'occupied' && !row.workspace_recovery),
  );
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
  if (run.status === 'cancelled') return CANCELLED_OWNER_REASON;
  if (isHeldForResultDecision(run) || isCompletionPrerequisiteFailure(run))
    return 'Resolve the owning run result or completion gate';
  if (!isTerminalRunStatus(run.status)) return `Run ${run.id.slice(0, 8)} is still active`;
  return undefined;
}
