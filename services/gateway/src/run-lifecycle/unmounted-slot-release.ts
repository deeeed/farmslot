// unmounted-slot-release.ts — free a run's slot while the volume holding its checkout is away.
import { Events, type Run } from '@farmslot/protocol';

import { withUnmountedCheckout } from '../core/exec-scope.js';
import { readSlotRow, SLOT_CLEANUP_STOP_UNCONFIRMED, updateSlotStatusIf } from '../core/index.js';
import { SLOT_CLEANUP_AWAITING_MOUNT } from '../core/slot-status-row.js';
import { readSlotStorageError, slotStorageError } from '../fleet/slot-storage.js';

import {
  recordSlotTeardownSkipped,
  releaseRunOwnedCapabilities,
  releaseRunSlotOwnership,
  stopRunOwnedTmuxAndWatches,
} from './slot-teardown.js';

/**
 * Release the run's slot, or defer what needs its checkout while the disk is away. A release that
 * lost the disk midway, or started before the node reported it missing, is deferred too.
 */
export async function releaseSlotOrAwaitVolume<T extends { released: boolean }>(
  run: Run,
  release: (run: Run) => Promise<T>,
): Promise<T | { released: false; skipped: string }> {
  const slotId = run.slotId;
  if (!slotId || run.reviewWorkspace) return release(run);
  const unmounted = slotStorageError(slotId);
  if (unmounted) return releaseUnmountedSlot(run, unmounted);
  let result: T;
  try {
    result = await release(run);
  } catch (error) {
    const lost = await readSlotStorageError(slotId);
    if (!lost) throw error;
    return releaseUnmountedSlot(run, lost);
  }
  if (result.released) return result;
  const lost = await readSlotStorageError(slotId);
  return lost ? releaseUnmountedSlot(run, lost) : result;
}

/**
 * Stops what runs outside the checkout (the worker, its windows and leases) and takes the run off
 * the slot. Everything that needs the checkout waits: the slot keeps this run's cleanup hold, and
 * the ordinary cleanup runs from it once the volume is mounted again. Not being able to stop
 * something here never confirms a stop that an earlier cleanup left unconfirmed.
 */
async function releaseUnmountedSlot(
  run: Run,
  reason: string,
): Promise<{ released: false; skipped: string }> {
  const slotId = run.slotId!;
  const attempt = async (what: string, stop: () => Promise<unknown>) => {
    try {
      await withUnmountedCheckout(stop);
    } catch (error) {
      // The cleanup that follows the remount stops it again, so this only gets reported.
      console.warn(
        `[slot.release] ${slotId}: ${what} not confirmed while its volume is away: ${(error as Error).message}`,
      );
    }
  };
  await attempt('native worker stop', async () => {
    const { cancelNativeRunWorkers } = await import('../runners/native/worker.js');
    await cancelNativeRunWorkers(run.id);
    await updateSlotStatusIf(slotId, (slot) => slot.handoff_run_id === run.id, {
      handoff_run_id: null,
    });
  });
  await attempt('worker stop', () => stopRunOwnedTmuxAndWatches(run));
  await attempt('lease release', () => releaseRunOwnedCapabilities(run));
  await recordSlotTeardownSkipped(run, reason);
  const before = await readSlotRow(slotId);
  await releaseRunSlotOwnership(run, { before }, heldReason(before, reason), {
    collectRecipes: false,
  });
  // Durable, so a restarted gateway that hears nothing about the volume keeps the hold too.
  await updateSlotStatusIf(
    slotId,
    (slot) => slot.phase === 'occupied' && slot.cleanup_run_id === run.id,
    { [SLOT_CLEANUP_AWAITING_MOUNT]: run.id },
  );
  const { broadcastEvent } = await import('../server.js');
  const { loadFleetStatus } = await import('../fleet/state.js');
  broadcastEvent(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
  return { released: false, skipped: `Workspace cleanup deferred: ${reason}` };
}

/**
 * An earlier stop that was never confirmed outlives the outage: its marker stays on the row, and
 * the hold still names it, so the slot waits for an operator after its disk is back.
 */
function heldReason(row: Awaited<ReturnType<typeof readSlotRow>>, reason: string): string {
  const held = row?.[SLOT_CLEANUP_STOP_UNCONFIRMED] === true && row.held_reason;
  if (!held || held.includes(reason)) return held || reason;
  return `${held}; ${reason}`;
}
