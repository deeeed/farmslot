import type { QueueItem } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import {
  evalSuiteCapUsage,
  isEvalSuitePaused,
  listedCountChanged,
} from '../evals/suite-cap-store.js';
import { workGraphGoalQueueHold } from '../work-graph/goal-policy.js';

export interface QueueCapEffects {
  schedulePersist(reason: string): void;
  broadcastQueue(): void;
}

const EVAL_GROUP_PAUSED = 'Eval group paused; resume it to dispatch';

function inPausedEvalGroup(item: QueueItem): boolean {
  return Boolean(item.evalCell && isEvalSuitePaused(item.evalCell.capGroupId));
}

/** Shows the pause as the row's hold. It is read live, so a resume leaves nothing behind. */
export function withLiveEvalPause(item: QueueItem): QueueItem {
  if (inPausedEvalGroup(item)) item.waitingReason = EVAL_GROUP_PAUSED;
  else if (item.waitingReason === EVAL_GROUP_PAUSED) delete item.waitingReason;
  return item;
}

/** Stops a cell whose group was paused after the row was claimed and before its run exists. */
export function assertEvalGroupNotPaused(item: QueueItem): void {
  if (inPausedEvalGroup(item)) throw new GatewayMethodError('INVALID_STATE', EVAL_GROUP_PAUSED);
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
    // A trial that started or ended elsewhere changes the count clients last read.
    if (listedCountChanged(usage)) effects.broadcastQueue();
    if (usage.paused) return true;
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
