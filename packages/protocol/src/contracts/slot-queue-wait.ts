import { isRecord } from '../recipe/common.js';

import type { RunStatus, SlotQueueWait } from './runs.js';

/** The decision a run opens while no slot can take it. */
export const SLOT_PICKER_DECISION_TYPE = 'engine_no_suitable_slot';

/** The status label of a run that waits for a busy slot. */
export const QUEUED_FOR_SLOT_LABEL = 'Queued';

interface SlotQueueDecision {
  type?: string;
  resolvedAt?: string;
  payload?: unknown;
}

/**
 * The busy slots an open slot picker waits for, or undefined when the picker needs an
 * operator. The gateway decides which it is; clients only read the result.
 */
export function slotQueueWait(decision: SlotQueueDecision): SlotQueueWait | undefined {
  if (decision.type !== SLOT_PICKER_DECISION_TYPE || decision.resolvedAt) return undefined;
  const queue = isRecord(decision.payload) ? decision.payload.queue : undefined;
  return isSlotQueueWait(queue) ? queue : undefined;
}

function isSlotQueueWait(value: unknown): value is SlotQueueWait {
  return (
    isRecord(value) &&
    typeof value.total === 'number' &&
    Array.isArray(value.slots) &&
    value.slots.length > 0 &&
    value.slots.every((slot) => isRecord(slot) && typeof slot.slotId === 'string')
  );
}

/** An open decision a person has to make. A queued slot wait offers actions but needs none. */
export function decisionNeedsOperator(decision: SlotQueueDecision): boolean {
  return !decision.resolvedAt && !slotQueueWait(decision);
}

/** Decisions about what a run taught us. They stay open without holding the run up. */
const BACKGROUND_DECISION_TYPES: ReadonlySet<string> = new Set([
  'retrospective',
  'improvement',
  'engine_learnings_draft',
]);

/** An open decision the run itself waits on. A type not known as background counts as blocking. */
export function decisionBlocksRun(decision: SlotQueueDecision): boolean {
  return !BACKGROUND_DECISION_TYPES.has(decision.type ?? '') && decisionNeedsOperator(decision);
}

/** The slots a run is queued for while it looks for one. */
export function runSlotQueueWait(run: {
  status: RunStatus;
  decisions?: readonly SlotQueueDecision[];
}): SlotQueueWait | undefined {
  if (run.status !== 'slot-finding') return undefined;
  for (const decision of run.decisions ?? []) {
    const queue = slotQueueWait(decision);
    if (queue) return queue;
  }
  return undefined;
}

export function slotQueueWaitLabel(queue: SlotQueueWait): string {
  return queue.total === 1
    ? `${QUEUED_FOR_SLOT_LABEL}: waiting for ${queue.slots[0]!.slotId}`
    : `${QUEUED_FOR_SLOT_LABEL}: waiting for one of ${queue.total} busy slots`;
}
