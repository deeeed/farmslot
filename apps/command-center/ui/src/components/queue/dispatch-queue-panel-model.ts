import {
  type BacklogItem,
  Methods,
  type QueueItem,
  reasoningEffortLabel,
  type SlotStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';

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

/** Where the item may run, short enough for a chip, with every slot in the title. */
export function queueSlotChip(item: Pick<QueueItem, 'slotId' | 'allowedSlots'>): {
  text: string;
  title: string;
} {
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
