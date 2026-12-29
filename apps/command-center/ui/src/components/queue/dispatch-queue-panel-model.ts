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
