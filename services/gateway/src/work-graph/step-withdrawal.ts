import { isTerminalRunStatus, type WorkNode } from '@farmslot/protocol';

import { getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { dequeueBacklogItem, getBacklogItemSnapshot } from '../backlog/store.js';
import { getAllRuns } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import type { WorkGraphRecord } from './interactive-edges.js';

/** A run of this step that has not ended; `node.status` trails dispatch until the next tick. */
export function stepHasLiveRun(node: WorkNode): boolean {
  return getAllRuns().some(
    (run) =>
      run.workGraphId === node.graphId &&
      run.workNodeId === node.id &&
      !isTerminalRunStatus(run.status),
  );
}

/**
 * Takes a step no worker has picked up back out of the dispatch queue, so it can wait for a new
 * link or leave the plan. Throws while the dispatcher is handing it to a worker.
 */
export async function withdrawQueuedStep(
  snapshot: WorkGraphRecord,
  node: WorkNode,
  originator?: WorkOriginator,
): Promise<void> {
  const queued = getQueueSnapshot().some(
    (row) => row.workGraphId === snapshot.graph.id && row.workNodeId === node.id,
  );
  const item = node.backlogItemId ? getBacklogItemSnapshot(node.backlogItemId) : undefined;
  if (item && (queued || item.status === 'queued'))
    await dequeueBacklogItem({ itemId: item.id }, originator, {
      graphId: snapshot.graph.id,
      nodeId: node.id,
    });
  // The recorded enqueue no longer stands; the scheduler queues the step again when it can start.
  snapshot.ledger = snapshot.ledger.filter(
    (entry) => entry.nodeId !== node.id || entry.result?.startsWith('run:'),
  );
  node.status = snapshot.graph.status === 'planning' ? 'planned' : 'waiting';
  node.waitingOn = [];
  delete node.schedulerAuthorizedAt;
  node.updatedAt = new Date().toISOString();
}
