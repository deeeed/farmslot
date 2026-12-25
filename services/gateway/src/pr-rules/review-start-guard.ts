import { getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { getAllRuns } from '../runs/store.js';

/** A review that a run or a dispatching queue item already claims is changed through that run. */
export function assertReviewNotStarting(intentId: string): void {
  if (
    getAllRuns().some((run) => run.prWork?.kind === 'review' && run.prWork.sourceId === intentId) ||
    getQueueSnapshot().some(
      (item) =>
        item.prWork?.kind === 'review' &&
        item.prWork.sourceId === intentId &&
        item.status === 'dispatching',
    )
  )
    throw new Error('Review execution is already starting; use the linked run controls');
}
