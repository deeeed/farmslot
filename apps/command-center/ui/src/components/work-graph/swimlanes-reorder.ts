import type { SwimlaneCard, SwimlaneLane } from './swimlanes-model.js';

type ReorderLane = Pick<SwimlaneLane, 'slotId'> & {
  cards: readonly Pick<SwimlaneCard, 'nodeId' | 'draggable'>[];
};

export function computeLaneReorderPlan(options: {
  lanes: readonly ReorderLane[];
  draggedNodeId: string;
  targetSlotId: string | null;
  targetIndex?: number;
}): { slotId: string | null; orderedNodeIds: string[]; changed: boolean } {
  const targetLane = options.lanes.find((lane) => lane.slotId === options.targetSlotId);
  if (!targetLane) {
    return { slotId: options.targetSlotId, orderedNodeIds: [], changed: false };
  }
  const sourceLane = options.lanes.find((lane) =>
    lane.cards.some((card) => card.nodeId === options.draggedNodeId),
  );
  const draggedCard = sourceLane?.cards.find((card) => card.nodeId === options.draggedNodeId);
  if (!draggedCard || !draggedCard.draggable) {
    return { slotId: options.targetSlotId, orderedNodeIds: [], changed: false };
  }

  const currentTargetIds = targetLane.cards
    .filter((card) => card.draggable)
    .map((card) => card.nodeId);
  const withoutDragged = currentTargetIds.filter((id) => id !== options.draggedNodeId);
  // The drop index counts every card in the lane; cards that stay in place are not reordered.
  const fixedBefore = targetLane.cards
    .slice(0, options.targetIndex)
    .filter((card) => !card.draggable).length;
  const boundedIndex =
    options.targetIndex === undefined
      ? withoutDragged.length
      : Math.max(0, Math.min(withoutDragged.length, options.targetIndex - fixedBefore));
  const orderedNodeIds = [
    ...withoutDragged.slice(0, boundedIndex),
    options.draggedNodeId,
    ...withoutDragged.slice(boundedIndex),
  ];

  const sameLane = sourceLane?.slotId === options.targetSlotId;
  const sameOrder =
    sameLane &&
    orderedNodeIds.length === currentTargetIds.length &&
    orderedNodeIds.every((id, idx) => id === currentTargetIds[idx]);
  return {
    slotId: options.targetSlotId,
    orderedNodeIds,
    changed: !sameOrder,
  };
}

export function computeCardMoveStep(options: {
  lane: ReorderLane;
  nodeId: string;
  direction: 'left' | 'right';
}): { slotId: string | null; orderedNodeIds: string[]; changed: boolean } {
  const draggableIds = options.lane.cards
    .filter((card) => card.draggable)
    .map((card) => card.nodeId);
  const currentIndex = draggableIds.indexOf(options.nodeId);
  if (currentIndex < 0) {
    return { slotId: options.lane.slotId, orderedNodeIds: draggableIds, changed: false };
  }
  const nextIndex = options.direction === 'left' ? currentIndex - 1 : currentIndex + 1;
  if (nextIndex < 0 || nextIndex >= draggableIds.length) {
    return { slotId: options.lane.slotId, orderedNodeIds: draggableIds, changed: false };
  }
  const next = [...draggableIds];
  const [moved] = next.splice(currentIndex, 1);
  next.splice(nextIndex, 0, moved!);
  return { slotId: options.lane.slotId, orderedNodeIds: next, changed: true };
}
