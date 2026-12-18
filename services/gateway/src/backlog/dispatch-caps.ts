import type { QueueItem } from '@farmslot/protocol';

import { evalSuiteCapUsage } from '../evals/suite-cap-store.js';
import { workGraphGoalQueueHold } from '../work-graph/goal-policy.js';

export interface QueueCapEffects {
  schedulePersist(reason: string): void;
  broadcastQueue(): void;
}

/**
 * Concurrency caps checked before a queued row is claimed: eval suite caps and ADR-078 AFK goal
 * envelopes (`maxConcurrentSlots`, budget stops). A held row stays queued with a visible
 * waiting reason so the operator sees why the next goal node waits for a free slot.
 */
export function isQueueCapHeld(
  item: QueueItem,
  queue: readonly QueueItem[],
  effects: QueueCapEffects,
): boolean {
  if (item.queueKind === 'eval-cell' && item.evalCell) {
    const usage = evalSuiteCapUsage(item.evalCell.capGroupId, queue);
    if (usage.active + usage.dispatching >= usage.cap) return true;
  }
  const goalHold = workGraphGoalQueueHold(item, queue);
  if (!goalHold) return false;
  if (item.waitingReason !== goalHold) {
    item.waitingReason = goalHold;
    effects.schedulePersist('work-graph-goal-hold');
    effects.broadcastQueue();
  }
  return true;
}
