// The orphan reconciler's final reset of a slot whose owner is gone or terminal.
import { isCompletionPrerequisiteFailure, isHeldForResultDecision } from '@farmslot/protocol';

import { SLOT_PHASE_RELEASING } from '../core/state.js';
import { activeRunSlotIds } from '../dispatch/slot-scoring.js';
import { withRunTransition } from '../run-lifecycle/transition-coordinator.js';

import type { RunRecoveryCollaborators } from './recovery.js';

type OrphanResetCollaborators = Pick<
  RunRecoveryCollaborators,
  | 'getRun'
  | 'isTerminalTeardownInFlight'
  | 'listRuns'
  | 'resetSlotIf'
  | 'restoreLeftoverBlindTrialGit'
>;

/**
 * Reset `slot` to ready while it is still the orphan observed. Resolves `held` when its blind
 * trial Git could not be restored, `changed` when the slot stopped being that orphan.
 */
export async function resetOrphanedSlot(
  deps: OrphanResetCollaborators,
  slot: { slot: string; lifecycle?: unknown; phase?: unknown },
  ownerId: unknown,
): Promise<'reset' | 'held' | 'changed'> {
  const stillOrphaned = (row: Readonly<Record<string, unknown>>) => {
    // Fleet refresh may have awaited a slow or reconnecting node while a
    // replay reclaimed this slot. Recheck at the serialized write, after
    // that run's lifecycle transition has finished.
    if (
      row.current_run_id !== ownerId ||
      row.lifecycle !== slot.lifecycle ||
      (row.phase ?? null) !== (slot.phase ?? null) ||
      row.phase === SLOT_PHASE_RELEASING ||
      deps.isTerminalTeardownInFlight(slot.slot) ||
      activeRunSlotIds(deps.listRuns({ active: true }).runs).has(slot.slot)
    )
      return false;
    const currentOwner = typeof ownerId === 'string' ? deps.getRun(ownerId) : undefined;
    return !(
      currentOwner &&
      (isCompletionPrerequisiteFailure(currentOwner) ||
        isHeldForResultDecision(currentOwner) ||
        (currentOwner.output?.closedAt &&
          (currentOwner.output.cleanupPending || currentOwner.output.closeError)))
    );
  };
  // A terminal owner whose release never ran can leave its blind trial's isolated Git.
  const resetIfStillOrphaned = async () => {
    if (
      deps.restoreLeftoverBlindTrialGit &&
      !(await deps.restoreLeftoverBlindTrialGit(slot.slot, stillOrphaned, [ownerId]))
    )
      return 'held' as const;
    return (await deps.resetSlotIf(slot.slot, stillOrphaned))
      ? ('reset' as const)
      : ('changed' as const);
  };
  return typeof ownerId === 'string'
    ? withRunTransition(ownerId, resetIfStillOrphaned)
    : resetIfStillOrphaned();
}
