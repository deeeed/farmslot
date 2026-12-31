// The orphan reconciler's final reset of a slot whose owner is gone or terminal.
import { randomUUID } from 'node:crypto';

import { isCompletionPrerequisiteFailure, isHeldForResultDecision } from '@farmslot/protocol';

import {
  SLOT_PHASE_RELEASING,
  SLOT_RELEASE_GATEWAY_INSTANCE,
  SLOT_RELEASING_SINCE,
  slotReleasingFenceFields,
} from '../core/state.js';
import { activeRunSlotIds } from '../dispatch/slot-scoring.js';
import { isManualReservationActive } from '../fleet/manual-reservation.js';
import { releaseSlotDeviceClaims } from '../fleet/slot-device-claims.js';
import { reconcileCheckoutFence } from '../run-lifecycle/lead-close-fence.js';
import { withRunTransition } from '../run-lifecycle/transition-coordinator.js';

import type { RunRecoveryCollaborators } from './recovery.js';
import { beginTerminalTeardown, endTerminalTeardown } from './terminal-teardown-registry.js';

type OrphanResetCollaborators = Pick<
  RunRecoveryCollaborators,
  | 'getRun'
  | 'isTerminalTeardownInFlight'
  | 'listRuns'
  | 'resetSlotIf'
  | 'restoreLeftoverBlindTrialGit'
  | 'updateSlotStatusIf'
>;

type Row = Readonly<Record<string, unknown>>;
type OrphanResetOutcome = 'reset' | 'held' | 'changed' | 'fenced';

const restores = new Set<Promise<unknown>>();

/** Settles once every fenced orphan restore this process started has finished. */
export async function orphanedSlotRestoresSettled(): Promise<void> {
  while (restores.size) await Promise.allSettled([...restores]);
}

/**
 * Reset `slot` to ready while it is still the orphan observed. Resolves `held` when its blind
 * trial Git could not be restored, `changed` when the slot stopped being that orphan, and
 * `restoring` when a fenced restore now runs apart from the caller's pass.
 */
export async function resetOrphanedSlot(
  deps: OrphanResetCollaborators,
  slot: { slot: string; lifecycle?: unknown; phase?: unknown },
  ownerId: unknown,
): Promise<OrphanResetOutcome | 'restoring'> {
  const closing = await reconcileCheckoutFence(slot.slot);
  if (closing) {
    console.log(`[run-engine] reconcile: ${closing}`);
    return 'fenced';
  }
  const ownerReleasable = () => {
    const currentOwner = typeof ownerId === 'string' ? deps.getRun(ownerId) : undefined;
    return !(
      currentOwner &&
      (isCompletionPrerequisiteFailure(currentOwner) ||
        isHeldForResultDecision(currentOwner) ||
        (currentOwner.output?.closedAt &&
          (currentOwner.output.cleanupPending || currentOwner.output.closeError)))
    );
  };
  const stillOrphaned = (row: Row) =>
    // Fleet refresh may have awaited a slow or reconnecting node while a
    // replay reclaimed this slot. Recheck at the serialized write, after
    // that run's lifecycle transition has finished.
    row.current_run_id === ownerId &&
    row.lifecycle === slot.lifecycle &&
    (row.phase ?? null) === (slot.phase ?? null) &&
    row.phase !== SLOT_PHASE_RELEASING &&
    !isManualReservationActive(row) &&
    !deps.isTerminalTeardownInFlight(slot.slot) &&
    !activeRunSlotIds(deps.listRuns({ active: true }).runs).has(slot.slot) &&
    ownerReleasable();
  const transition = <T>(work: () => Promise<T>) =>
    typeof ownerId === 'string' ? withRunTransition(ownerId, work) : work();
  const restore = deps.restoreLeftoverBlindTrialGit;
  if (!restore)
    return transition(async () =>
      (await deps.resetSlotIf(slot.slot, stillOrphaned)) ? 'reset' : 'changed',
    );
  // A terminal owner whose release never ran can leave its blind trial's isolated Git. Its
  // restore rewrites the checkout, so it runs behind the releasing fence every claim refuses,
  // and apart from the shared pass: one slow node must not hold up the rest of the fleet.
  const token = `orphan-restore:${randomUUID()}`;
  const fenced = await transition(() =>
    deps.updateSlotStatusIf(slot.slot, (row) => stillOrphaned(row) && !row.cleanup_release_token, {
      ...slotReleasingFenceFields(),
      cleanup_release_token: token,
    }),
  );
  if (!fenced) return 'changed';
  // Later passes leave a live teardown alone. The stale-fence timeout can only turn it into a hold.
  beginTerminalTeardown(slot.slot);
  const ownsFence = (row: Row) =>
    row.cleanup_release_token === token &&
    row.phase === SLOT_PHASE_RELEASING &&
    row.current_run_id === ownerId &&
    ownerReleasable();
  const work = (async (): Promise<OrphanResetOutcome> => {
    if (!(await restore(slot.slot, ownsFence, [ownerId]))) {
      const reopened = await deps.updateSlotStatusIf(slot.slot, ownsFence, {
        lifecycle: slot.lifecycle,
        phase: slot.phase ?? null,
        cleanup_release_token: null,
        [SLOT_RELEASING_SINCE]: null,
        [SLOT_RELEASE_GATEWAY_INSTANCE]: null,
      });
      return reopened ? 'held' : 'changed';
    }
    await releaseSlotDeviceClaims(slot.slot, typeof ownerId === 'string' ? ownerId : null, {
      owns: ownsFence,
    });
    return (await deps.resetSlotIf(slot.slot, ownsFence)) ? 'reset' : 'changed';
  })()
    .then(
      (outcome) => logOrphanReset(slot, outcome),
      (error: unknown) =>
        console.warn(
          `[run-engine] reconcile: ${slot.slot} restore or reset did not settle; fence kept: ${(error as Error).message}`,
        ),
    )
    .finally(() => {
      endTerminalTeardown(slot.slot);
      restores.delete(work);
    });
  restores.add(work);
  return 'restoring';
}

export function logOrphanReset(
  slot: { slot: string; lifecycle?: unknown; phase?: unknown },
  outcome: OrphanResetOutcome | 'restoring',
): void {
  if (outcome === 'fenced') return;
  console.log(
    outcome === 'reset'
      ? `[run-engine] reconcile: orphaned ${slot.slot} (${String(slot.lifecycle)}/${String(slot.phase)}) → ready`
      : outcome === 'held'
        ? `[run-engine] reconcile: ${slot.slot} kept: blind trial Git not restored; retried next pass`
        : outcome === 'restoring'
          ? `[run-engine] reconcile: ${slot.slot} fenced; restoring any blind trial Git before the reset`
          : `[run-engine] reconcile: ${slot.slot} ownership changed while refreshing; left alone`,
  );
}
