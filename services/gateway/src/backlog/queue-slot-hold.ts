// queue-slot-hold.ts — slots the queue leaves alone while a run's teardown still has them.
import { type QueueItem, SLOT_LIFECYCLE, type SlotStatus } from '@farmslot/protocol';

import { tearingDownSlots } from '../core/native-worker-exclusion.js';
import { slotEntityBase } from '../fleet/state.js';
import { slotClaimBlockedByRelease } from '../methods/dispatch/slot-scoring.js';
import { getRun } from '../runs/store.js';

/**
 * Why a queued item may not take this slot yet, or null. A finishing run can leave an occupied
 * hold before it is terminal (COMPLETE's refused release), and publishes `done` before its slot
 * is torn down: a run created in either window is refused its claim and fails. A cancelled run's
 * replay hold is not one of these, because selection reclaims that slot on demand (ADR-054).
 */
export function queueSlotHold(slot: SlotStatus): string | null {
  if (tearingDownSlots.has(slot.slot)) return `Slot ${slot.slot} is still being released`;
  const { lifecycle, phase } = slot;
  if (slotClaimBlockedByRelease({ lifecycle, phase }) !== 'occupied') return null;
  if (slot.currentRunId && getRun(slot.currentRunId)?.status === 'cancelled') return null;
  return `Slot ${slot.slot} is still occupied: ${slot.heldReason ?? 'no reason recorded'}`;
}

/**
 * The last check before the run is durable: source and creation planning await after selection,
 * and a release refused meanwhile leaves the slot held. Reads the committed rows, which need no
 * await. The refused item goes back to the queue with the hold as its reason.
 */
export function assertQueuedSlotFree({ slotId }: Pick<QueueItem, 'slotId'>): void {
  const slot = slotEntityBase()?.slots.find((row) => row.slot === slotId);
  const hold = slot ? queueSlotHold(slot) : null;
  if (hold) throw new Error(hold);
}

export function canDispatchQueuedItemToSlot(slot: SlotStatus): boolean {
  // Ghost slots (absent from live pools) fail run creation with SLOT_NOT_FOUND.
  if (slot.missingFromPool || queueSlotHold(slot)) return false;
  const { ready, held } = SLOT_LIFECYCLE;
  return slot.agent !== 'working' && (slot.lifecycle === ready || slot.lifecycle === held);
}

/**
 * What selection scores for this item: its dispatchable slots, and the item narrowed past the
 * slots it must leave alone, so it takes another allowed slot instead of waiting on one of those.
 * Null when none is dispatchable now. An explicit slot is the caller's pin and stays.
 */
export function queueSlotScope(
  item: QueueItem,
  slots: readonly SlotStatus[],
): { item: QueueItem; eligibleSlots: SlotStatus[] } | null {
  const allowed = item.allowedSlots?.length ? new Set(item.allowedSlots) : null;
  const scoped = slots.filter(
    (slot) => slot.project === item.project && (!allowed || allowed.has(slot.slot)),
  );
  const eligibleSlots = scoped.filter(canDispatchQueuedItemToSlot);
  if (item.slotId) return { item, eligibleSlots };
  if (eligibleSlots.length === 0) return null;
  const open = scoped.filter((slot) => !queueSlotHold(slot));
  if (open.length === scoped.length) return { item, eligibleSlots };
  return { item: { ...item, allowedSlots: open.map((slot) => slot.slot) }, eligibleSlots };
}

/** What the queue row shows while the item waits for a slot; null leaves the row as it is. */
export function slotWaitReason(
  item: Pick<QueueItem, 'slotId' | 'allowedSlots' | 'prWork'>,
  slots: readonly SlotStatus[],
): string | null {
  const wanted = item.slotId ? [item.slotId] : (item.allowedSlots ?? []);
  for (const slot of slots) {
    const hold = wanted.includes(slot.slot) ? queueSlotHold(slot) : null;
    if (hold) return hold;
  }
  return item.prWork ? 'Waiting for an allowed slot and model to become available' : null;
}

let teardownWakes: Promise<void> = Promise.resolve();

/**
 * Dispatch when a slot's teardown ends: the slot's last write woke the queue while the teardown
 * still held it. A pass already running may have read the fleet before that write, and a pass
 * dispatches one item, so each ended teardown gets its own pass, one after another.
 */
export function dispatchAfterTeardowns(
  running: () => Promise<void> | null,
  dispatch: () => Promise<void>,
): void {
  tearingDownSlots.onCleared(() => {
    teardownWakes = teardownWakes
      .then(() => Promise.allSettled([running()]))
      .then(dispatch)
      .catch((err) => console.error('[dispatch-queue] dispatch after teardown failed:', err));
  });
}
