// orphan-owner-hold.ts: the persisted reasons a slot's owner keeps it from orphan reset.
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  nativeWorkerBindingIsHeld,
  type Run,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { FarmStatusSlotRow } from '../core/state.js';
import { manualReservationFromRow } from '../fleet/manual-reservation.js';
import { getRunWithArchived } from '../runs/store.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';

import type { RunRecoveryCollaborators } from './recovery.js';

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

/** Runs `work`, or logs that the slot stays with its owner when the ownership check refuses it. */
async function ownershipRefused(slotId: string, work: () => unknown): Promise<boolean> {
  try {
    await work();
    return false;
  } catch (error) {
    // Recovery is safe: the refusal is the ownership check working, and nothing here overrides it.
    if (!(error instanceof GatewayMethodError) || error.code !== 'AUTH_FORBIDDEN') throw error;
    console.log(`[run-engine] reconcile: ${slotId} left to its owner; ${error.message}`);
    return true;
  }
}

/**
 * Whether a run on this slot still holds a native worker the gateway may not control. Checked
 * before the pass touches the slot: some cleanups treat a refused worker stop as one to retry
 * later and release the rest. A finished run with no held worker leaves nothing to protect.
 */
export async function foreignWorkerOnSlot(
  deps: Pick<RunRecoveryCollaborators, 'getRun' | 'readSlotField'>,
  slotId: string,
): Promise<boolean> {
  for (const field of ['current_run_id', 'cleanup_run_id', 'handoff_run_id']) {
    const runId = await deps.readSlotField(slotId, field);
    if (typeof runId !== 'string' || !runId) continue;
    const run = deps.getRun(runId) ?? (await getRunWithArchived(runId));
    const held = run?.agentContexts?.some((context) =>
      nativeWorkerBindingIsHeld(context.nativeSession),
    );
    if (run && held && (await ownershipRefused(slotId, () => assertNativeRunOwner(run))))
      return true;
  }
  return false;
}

/**
 * Runs one slot's cleanup retry. When the ownership check refuses it, the slot stays as it is and
 * the pass goes on to the slots after it; every other failure still ends the pass.
 */
export async function retryUnlessForeign(
  slotId: string,
  deps: Pick<RunRecoveryCollaborators, 'reconcileOccupiedHold' | 'retryOccupiedRunSlot'>,
  occupiedHold = false,
): Promise<void> {
  const retry = (occupiedHold && deps.reconcileOccupiedHold) || deps.retryOccupiedRunSlot;
  await ownershipRefused(slotId, () => retry(slotId));
}

export interface OrphanSlotHoldResult {
  ownerId: unknown;
  owner: Run | undefined;
  hold: string | null;
}

/**
 * Persisted hold preventing orphan reconciliation from resetting `slotId`: either an active
 * `manual_reservation` (ADR-076) or an owning run with owed teardown/gate recovery.
 */
export async function resolveOrphanSlotHold(
  deps: {
    readSlotRow?: (slotId: string) => Promise<Readonly<FarmStatusSlotRow> | null>;
    readSlotField: (slotId: string, field: string) => Promise<unknown>;
    getRun: (runId: string) => Run | undefined;
  },
  slotId: string,
): Promise<OrphanSlotHoldResult> {
  const row = deps.readSlotRow
    ? await deps.readSlotRow(slotId)
    : {
        manual_reservation: await deps.readSlotField(slotId, 'manual_reservation'),
        current_run_id: await deps.readSlotField(slotId, 'current_run_id'),
      };
  const manualReservation = manualReservationFromRow(row);
  if (manualReservation) {
    return {
      ownerId: null,
      owner: undefined,
      hold: `left alone; active manual reservation (${manualReservation.sessionId}) holds it`,
    };
  }
  const ownerId = row?.current_run_id;
  const owner = typeof ownerId === 'string' ? deps.getRun(ownerId) : undefined;
  return { ownerId, owner, hold: owner ? orphanOwnerHold(owner, slotId) : null };
}
