import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { BacklogItem, QueueItem } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import {
  graphContext,
  isOrphanedBacklogQueueItemForUi,
  queueRemoveRequestForUi,
  queueSlotChip,
} from './dispatch-queue-panel-model.js';

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'queue-1',
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'MANUAL-1',
    status: 'queued',
    priority: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    queueKind: 'dispatch',
    ...overrides,
  } as QueueItem;
}

test('queue panel orphan badge mirrors server dispatching guard', () => {
  const backlogItems = [{ id: 'backlog-1' }] as Pick<BacklogItem, 'id'>[];

  assert.equal(
    isOrphanedBacklogQueueItemForUi(
      queueItem({ backlogItemId: 'missing-backlog', status: 'queued' }),
      backlogItems,
    ),
    true,
  );
  assert.equal(
    isOrphanedBacklogQueueItemForUi(
      queueItem({ backlogItemId: 'missing-backlog', status: 'cancelled' }),
      backlogItems,
    ),
    true,
  );
  assert.equal(
    isOrphanedBacklogQueueItemForUi(
      queueItem({ backlogItemId: 'missing-backlog', status: 'dispatching' }),
      backlogItems,
    ),
    false,
  );
  assert.equal(
    isOrphanedBacklogQueueItemForUi(
      queueItem({ backlogItemId: 'backlog-1', status: 'queued' }),
      backlogItems,
    ),
    false,
  );
});

test('queue panel remove routing chooses backlog dequeue, orphan remove, or direct remove', () => {
  const backlogItems = [{ id: 'backlog-1' }] as Pick<BacklogItem, 'id'>[];

  assert.deepEqual(
    queueRemoveRequestForUi(
      queueItem({ id: 'queue-linked', backlogItemId: 'backlog-1' }),
      backlogItems,
    ),
    { method: Methods.BACKLOG_DEQUEUE, params: { itemId: 'backlog-1' } },
  );
  assert.deepEqual(
    queueRemoveRequestForUi(
      queueItem({ id: 'queue-orphan', backlogItemId: 'missing-backlog' }),
      backlogItems,
    ),
    { method: Methods.DISPATCH_QUEUE_REMOVE_ORPHAN, params: { itemId: 'queue-orphan' } },
  );
  assert.deepEqual(queueRemoveRequestForUi(queueItem({ id: 'queue-direct' }), backlogItems), {
    method: Methods.DISPATCH_QUEUE_REMOVE,
    params: { itemId: 'queue-direct' },
  });
});

test('the slot chip names the preferred slot, then the allowed ones, with all of them in its title', () => {
  assert.deepEqual(queueSlotChip(queueItem()), { text: 'Any slot', title: 'Any eligible slot' });
  assert.deepEqual(queueSlotChip(queueItem({ allowedSlots: ['a-1'] })), {
    text: 'a-1',
    title: 'Allowed slots: a-1',
  });
  assert.deepEqual(queueSlotChip(queueItem({ allowedSlots: ['a-1', 'a-2'] })), {
    text: '2 slots',
    title: 'Allowed slots: a-1, a-2',
  });
  assert.deepEqual(queueSlotChip(queueItem({ slotId: 'a-2', allowedSlots: ['a-1', 'a-2'] })), {
    text: 'a-2',
    title: 'Preferred slot: a-2. Allowed slots: a-1, a-2',
  });
});

test('an item that does not run on a slot says where it runs instead of any slot', () => {
  const review = queueItem({ flowType: 'review-pr' });
  assert.equal(queueSlotChip(review).text, 'Review machine');
  assert.match(queueSlotChip(review).title, /not on a slot/);
  assert.equal(
    queueSlotChip({ ...review, reviewWorkspaceTarget: { machine: 'mini' } }).text,
    'mini',
  );
  assert.equal(queueSlotChip({ ...review, reviewValidationDepth: 'full-live' }).text, 'Any slot');
  assert.equal(queueSlotChip(queueItem({ kind: 'restore' })).text, 'Own machine');
});

test('the context line leaves the runner and model to their badge', () => {
  const item = queueItem({ runner: 'pi', model: 'm1', effort: 'high', workNodeId: 'n1' });
  assert.equal(graphContext(item, [], []), 'node:n1');
});
