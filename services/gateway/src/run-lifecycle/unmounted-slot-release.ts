// unmounted-slot-release.ts — free a run's slot while the volume holding its checkout is away.
import { Events, type Run } from '@farmslot/protocol';

import { withUnmountedCheckout } from '../core/exec-scope.js';
import { readSlotRow, SLOT_CLEANUP_STOP_UNCONFIRMED, updateSlotStatusIf } from '../core/index.js';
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
 * the ordinary cleanup runs from it once the volume is mounted again.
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
  await releaseRunSlotOwnership(run, { before: await readSlotRow(slotId) }, reason, {
    collectRecipes: false,
  });
  // A stop that could not be confirmed without the disk is repeated by that cleanup.
  await updateSlotStatusIf(
    slotId,
    (slot) => slot.cleanup_run_id === run.id && slot[SLOT_CLEANUP_STOP_UNCONFIRMED] === true,
    { [SLOT_CLEANUP_STOP_UNCONFIRMED]: null },
  );
  const { broadcastEvent } = await import('../server.js');
  const { loadFleetStatus } = await import('../fleet/state.js');
  broadcastEvent(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
  return { released: false, skipped: `Workspace cleanup deferred: ${reason}` };
}
