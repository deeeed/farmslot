import type { QueueItem } from '../contracts/dispatch.js';
import type { SlotStatus } from '../contracts/slots.js';

export function isActiveQueueItem(item: QueueItem): boolean {
  return item.status === 'queued' || item.status === 'dispatching';
}

export function isRestoreQueueItem(item: QueueItem): boolean {
  return item.kind === 'restore' || item.queueKind === 'restore';
}

/** Slot previews show explicit placement, never a promise about a fleet-wide dispatch. */
export function pendingDispatches(
  items: readonly QueueItem[],
  slot?: Pick<SlotStatus, 'slot' | 'project'>,
): QueueItem[] {
  return items
    .filter((item) => {
      if (!isActiveQueueItem(item) || isRestoreQueueItem(item) || item.runId) return false;
      if (!slot) return true;
      if (item.project !== slot.project || item.reviewWorkspaceTarget) return false;
      if (item.allowedSlots && !item.allowedSlots.includes(slot.slot)) return false;
      return item.slotId ? item.slotId === slot.slot : item.allowedSlots?.length === 1;
    })
    .sort(compareQueueItems);
}

export function compareQueueItems(a: QueueItem, b: QueueItem): number {
  const dispatchingRank = (item: QueueItem) => (item.status === 'dispatching' ? 0 : 1);
  return (
    dispatchingRank(a) - dispatchingRank(b) ||
    a.priority - b.priority ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}
