// orphan-owner-hold.ts: the persisted reasons a slot's owner keeps it from orphan reset.
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  type Run,
} from '@farmslot/protocol';

/** A refused blind trial still owes its worker stop and slot cleanup (ADR-065 Amendment 15). */
export const REFUSED_TRIAL_CLEANUP_OWED = "owes a refused trial's worker stop and slot cleanup";

/**
 * Why `owner` keeps `slotId` from an orphan reset, or null. Each reason is on the run record, so
 * it survives a restart that loses the in-memory teardown registry.
 */
export function orphanOwnerHold(owner: Run, slotId: string): string | null {
  if (isCompletionPrerequisiteFailure(owner) || isHeldForResultDecision(owner))
    return 'awaits completion gate recovery';
  if (owner.output?.closedAt && (owner.output.cleanupPending || owner.output.closeError))
    return 'awaits closed-run resource cleanup';
  if (owner.engineState?.refusedTrialCleanup?.slotId === slotId) return REFUSED_TRIAL_CLEANUP_OWED;
  return null;
}
