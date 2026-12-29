import {
  type BacklogItem,
  Methods,
  type QueueItem,
  reasoningEffortLabel,
  type SlotStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { queueItemPlacementLock } from './queue-item-edit-model.js';

// Keep this in sync with isOrphanedBacklogQueueItem in services/gateway/src/backlog/store.ts.
export function isOrphanedBacklogQueueItemForUi(
  item: QueueItem,
  backlogItems: readonly Pick<BacklogItem, 'id'>[],
): boolean {
  return (
    item.status !== 'dispatching' &&
    Boolean(item.backlogItemId) &&
    !backlogItems.some((candidate) => candidate.id === item.backlogItemId)
  );
}

export function queueRemoveRequestForUi(
  item: QueueItem,
  backlogItems: readonly Pick<BacklogItem, 'id'>[],
): { method: string; params: { itemId: string } } {
  if (!item.backlogItemId)
    return { method: Methods.DISPATCH_QUEUE_REMOVE, params: { itemId: item.id } };
  const backlog = backlogItems.find((candidate) => candidate.id === item.backlogItemId);
  if (backlog) return { method: Methods.BACKLOG_DEQUEUE, params: { itemId: item.backlogItemId } };
  return { method: Methods.DISPATCH_QUEUE_REMOVE_ORPHAN, params: { itemId: item.id } };
}

export function queueItemLabel(item: QueueItem): string {
  return (
    item.label?.trim() ||
    item.evalCell?.candidateLabel?.trim() ||
    `${item.flowType} ${item.ticketOrPr}`
  );
}

/** The short name of the place `queueItemPlacementLock` explains. */
function offSlotPlace(item: QueueItem): string {
  if (item.reviewWorkspaceTarget) return item.reviewWorkspaceTarget.machine;
  if (item.kind === 'restore' || item.queueKind === 'restore') return 'Own machine';
  const staticReview = item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live';
  return staticReview ? 'Review machine' : 'Set by PR automation';
}

/** Where the item runs, short enough for a chip, with every slot or the reason in the title. */
export function queueSlotChip(item: QueueItem): { text: string; title: string } {
  const lock = queueItemPlacementLock(item);
  if (lock) return { text: offSlotPlace(item), title: lock };
  const slots = item.allowedSlots ?? [];
  const allowed = slots.length ? `Allowed slots: ${slots.join(', ')}` : 'Any eligible slot';
  if (item.slotId)
    return { text: item.slotId, title: `Preferred slot: ${item.slotId}. ${allowed}` };
  if (slots.length === 0) return { text: 'Any slot', title: allowed };
  return { text: slots.length === 1 ? slots[0] : `${slots.length} slots`, title: allowed };
}

/** The gateway is creating the item's run, so the item can no longer be changed or removed. */
export const isQueueItemStarting = (item: QueueItem): boolean => item.status === 'dispatching';

/** Why the item waits, or an empty string. Without the gateway's reason, only slots are judged. */
export function queueBlocker(item: QueueItem, slots: readonly SlotStatus[]): string {
  if (isQueueItemStarting(item)) return '';
  if (item.waitingReason) return item.waitingReason;
  if (queueItemPlacementLock(item)) return '';
  const candidates = slots.filter((slot) => {
    if (slot.project !== item.project) return false;
    if (item.slotId) return slot.slot === item.slotId;
    if (item.allowedSlots?.length) return item.allowedSlots.includes(slot.slot);
    return true;
  });
  if (candidates.length === 0) return 'waiting for visible allowed slot(s)';
  return candidates.some((slot) => isSlotReady(slot)) ? '' : 'waiting for allowed slot(s)';
}

/** The longest compact queue that opens expanded, so it does not push the runs off screen. */
const EXPANDED_ROWS_MAX = 3;

/** Whether a compact queue shows its summary; `choice` is the operator's own toggle, if any. */
export function queueMinimized(compact: boolean, rows: number, choice: boolean | null): boolean {
  return compact && rows > 0 && (choice ?? rows > EXPANDED_ROWS_MAX);
}

function topCounts<T>(
  items: readonly QueueItem[],
  pick: (item: QueueItem) => T | null,
): { value: T; count: number }[] {
  const groups = new Map<string, { value: T; count: number }>();
  for (const item of items) {
    const value = pick(item);
    if (value === null) continue;
    const key = JSON.stringify(value);
    const group = groups.get(key) ?? { value, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 2);
}

/** What a minimized queue says about its rows, which come in queue order. */
export function queueSummary(rows: readonly QueueItem[], slots: readonly SlotStatus[]) {
  return {
    total: rows.length,
    projects: topCounts(rows, (item) => item.project),
    engines: topCounts(rows, ({ runner, model }) => (runner || model ? { runner, model } : null)),
    waiting: rows.filter((item) => queueBlocker(item, slots)).length,
    next: rows[0] ? queueItemLabel(rows[0]) : '',
    more: Math.max(0, rows.length - 1),
  };
}

export function isSlotReady(slot: SlotStatus): boolean {
  return (
    slot.enabled !== false &&
    slot.dispatchable !== false &&
    slot.agent !== 'working' &&
    slot.lifecycle === 'ready'
  );
}

export function graphContext(
  item: QueueItem,
  backlogItems: BacklogItem[],
  workGraphs: WorkGraphProjection[],
): string {
  const backlog = item.backlogItemId
    ? backlogItems.find((candidate) => candidate.id === item.backlogItemId)
    : undefined;
  const graph = item.workGraphId
    ? workGraphs.find((candidate) => candidate.graph.id === item.workGraphId)
    : undefined;
  const parts = [
    graph ? `graph:${graph.graph.title}` : item.workGraphId ? `graph:${item.workGraphId}` : '',
    item.workNodeId ? `node:${item.workNodeId}` : '',
    backlog?.title ? `spec:${backlog.title}` : '',
    item.reviewSequence?.length
      ? `reviews:${item.reviewSequence
          .map((review) =>
            [
              review.runner,
              review.model ?? 'default model',
              reasoningEffortLabel(review.effort),
              review.mode.toUpperCase(),
            ].join('/'),
          )
          .join(', ')}`
      : '',
  ].filter(Boolean);
  return parts.join(' · ');
}
