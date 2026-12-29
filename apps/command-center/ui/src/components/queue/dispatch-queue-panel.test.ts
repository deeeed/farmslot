import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { BacklogItem, QueueItem } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { litButtonClick, litText } from '../../testing/lit-text.js';

import {
  graphContext,
  isOrphanedBacklogQueueItemForUi,
  isQueueItemStarting,
  queueBlocker,
  queueMinimized,
  queueRemoveRequestForUi,
  queueSlotChip,
  queueSummary,
} from './dispatch-queue-panel-model.js';
import { renderQueueSummary, renderQueueToggle } from './dispatch-queue-panel-summary.js';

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

test('a compact queue opens minimized only above three rows, and a toggle always wins', () => {
  assert.equal(queueMinimized(true, 3, null), false);
  assert.equal(queueMinimized(true, 4, null), true);
  assert.equal(queueMinimized(true, 22, false), false, 'expanded by the operator');
  assert.equal(queueMinimized(true, 1, true), true, 'minimized by the operator');
  assert.equal(queueMinimized(true, 0, true), false, 'an empty queue has nothing to minimize');
  assert.equal(queueMinimized(false, 22, null), false, 'the full panel never minimizes');
});

test('the minimized queue says how much is queued, for what, and what is next', () => {
  const rows = Array.from({ length: 22 }, (_, index) =>
    queueItem({
      id: `q-${index}`,
      label: `Item ${index}`,
      project: index < 15 ? 'app' : index < 21 ? 'farm' : 'rare',
      ...(index < 12 ? { runner: 'pi', model: 'm1' } : {}),
    }),
  );
  const summary = queueSummary(rows, []);
  assert.deepEqual(summary, {
    total: 22,
    projects: [
      { value: 'app', count: 15 },
      { value: 'farm', count: 6 },
    ],
    engines: [{ value: { runner: 'pi', model: 'm1' }, count: 12 }],
    waiting: 22,
    next: 'Item 0',
    more: 21,
  });
  let expanded = 0;
  const view = renderQueueSummary(summary, () => expanded++);
  const text = litText(view).replace(/\s+/g, ' ');
  for (const shown of ['22 queued', 'app ×15', '22 waiting', 'Next: Item 0', '+21 more'])
    assert.ok(text.includes(shown), shown);
  assert.match(text, /Show all 22/);
  litButtonClick(view, 'queue-show-all')?.();
  assert.equal(expanded, 1);
});

test('the toggle names its action and says whether the queue is expanded', () => {
  let toggled = 0;
  const minimized = renderQueueToggle(true, 'Upcoming Work', () => toggled++);
  assert.match(litText(minimized), /aria-expanded=false[^>]*aria-label=Expand Upcoming Work/s);
  assert.match(
    litText(renderQueueToggle(false, 'Upcoming Work', () => {})),
    /aria-expanded=true[^>]*aria-label=Minimize Upcoming Work/s,
  );
  litButtonClick(minimized, 'queue-toggle')?.();
  assert.equal(toggled, 1);
});

test('only an item that runs on slots is said to wait for one', () => {
  assert.match(queueBlocker(queueItem(), []), /waiting/);
  assert.equal(queueBlocker(queueItem({ flowType: 'review-pr' }), []), '');
});

test('a waiting item shows the reason the gateway gives, on slots or off them', () => {
  const waitingReason = 'Native eval trial refused: mini still runs native/host.js runtime 0.53.0';
  assert.equal(queueBlocker(queueItem({ waitingReason }), []), waitingReason);
  assert.equal(
    queueBlocker(queueItem({ waitingReason, flowType: 'review-pr' }), []),
    waitingReason,
  );
});

test('a starting item is locked and no longer counted as waiting', () => {
  const starting = queueItem({ id: 'q-2', status: 'dispatching', waitingReason: 'old reason' });
  assert.equal(isQueueItemStarting(starting), true);
  assert.equal(isQueueItemStarting(queueItem()), false);
  assert.equal(queueBlocker(starting, []), '');
  assert.equal(queueSummary([queueItem(), starting], []).waiting, 1);
});
