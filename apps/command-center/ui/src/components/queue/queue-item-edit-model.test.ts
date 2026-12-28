import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { QueueItem, SlotStatus } from '@farmslot/protocol';

import {
  canStartFreshChain,
  queueItemDraft,
  queueItemDraftErrors,
  queueItemFacts,
  queueItemHasReviewPlan,
  queueItemLock,
  queueItemPatch,
  queueItemPlacementLock,
  queueItemReviewPicker,
  queueItemRevision,
  queueItemSlotOptions,
} from './queue-item-edit-model.js';

const review = { runner: 'codex', model: null, effort: null, mode: 'cold' as const };

function queued(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'queue-1',
    flowType: 'fix-bug',
    project: 'farm',
    ticketOrPr: 'FARM-1',
    status: 'queued',
    priority: 10,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('an untouched draft saves nothing and each edit sends only its own field', () => {
  const item = queued({ slotId: 'a', allowedSlots: ['a', 'b'], reviewSequence: [review] });
  const draft = queueItemDraft(item);
  assert.deepEqual(queueItemPatch(item, draft), {});
  assert.deepEqual(queueItemPatch(item, { ...draft, allowedSlots: ['b', 'a'] }), {});
  assert.deepEqual(queueItemPatch(item, { ...draft, label: ' Night fix ' }), {
    label: 'Night fix',
  });
  assert.deepEqual(queueItemPatch(item, { ...draft, priority: '3' }), { priority: 3 });
  // The gateway refuses an empty list, so "any slot" is null.
  assert.deepEqual(queueItemPatch(item, { ...draft, slotId: '', allowedSlots: [] }), {
    slotId: null,
    allowedSlots: null,
  });
});

test('a changed review plan carries its context and an emptied one clears both', () => {
  const context = { reviewLineages: [{ reviewId: 'r1', familyId: 'f1' }] };
  const item = queued({
    reviewSequence: [{ ...review, mode: 'warm' }],
    reviewSequenceContext: context,
  });
  const draft = queueItemDraft(item);
  const kept = { sequence: item.reviewSequence!, context };
  assert.deepEqual(queueItemPatch(item, { ...draft, reviews: kept }), {});
  assert.deepEqual(queueItemPatch(item, { ...draft, reviews: { sequence: [review] } }), {
    reviewSequence: [review],
    reviewSequenceContext: null,
  });
  assert.deepEqual(queueItemPatch(item, { ...draft, reviews: { sequence: [] } }), {
    reviewSequence: null,
    reviewSequenceContext: null,
  });
});

test('only a COLD review-pr can start a fresh chain, and undoing it clears the context', () => {
  const item = queued({ flowType: 'review-pr', reviewMode: 'cold' });
  const freshContext = { freshChain: true, reviewLineages: [null] };
  assert.equal(canStartFreshChain(item), true);
  assert.equal(canStartFreshChain({ ...item, reviewMode: 'warm' }), false);
  assert.equal(canStartFreshChain(queued()), false);
  assert.deepEqual(queueItemPatch(item, { ...queueItemDraft(item), freshChain: true }), {
    reviewContext: freshContext,
  });
  const fresh = { ...item, reviewContext: freshContext };
  assert.deepEqual(queueItemPatch(fresh, { ...queueItemDraft(fresh), freshChain: false }), {
    reviewContext: null,
  });
});

test('invalid priorities and a pin outside the allowed slots are refused before the request', () => {
  const item = queued();
  const draft = queueItemDraft(item);
  for (const priority of ['', ' ', '0', '-1', '1.5', 'x'])
    assert.match(queueItemDraftErrors(item, { ...draft, priority })[0], /whole number/);
  assert.deepEqual(queueItemDraftErrors(item, draft), []);
  const pinned = { ...draft, slotId: 'a', allowedSlots: ['b'] };
  assert.match(queueItemDraftErrors(item, pinned)[0], /a is pinned but is not an allowed slot/);
  assert.deepEqual(queueItemDraftErrors(item, { ...pinned, allowedSlots: [] }), []);
});

test('locks name why an item or its slots cannot be edited', () => {
  assert.equal(queueItemLock(queued(), false), '');
  assert.match(queueItemLock(undefined, false), /no longer queued/);
  assert.match(queueItemLock(queued({ status: 'dispatching' }), false), /dispatching/);
  assert.match(queueItemLock(queued(), true), /backlog item is gone/);
  assert.equal(queueItemPlacementLock(queued()), '');
  assert.match(
    queueItemPlacementLock(queued({ reviewWorkspaceTarget: { machine: 'mini' } })),
    /Runs on mini/,
  );
  assert.match(queueItemPlacementLock(queued({ kind: 'restore' })), /own machine/);
  assert.match(queueItemPlacementLock(queued({ flowType: 'review-pr' })), /review machine/);
});

test('review plans show where they run, and an unreadable one opens empty with its reason', () => {
  assert.equal(queueItemHasReviewPlan(queued()), true);
  assert.equal(queueItemHasReviewPlan(queued({ flowType: 'qa' })), false);
  assert.equal(queueItemHasReviewPlan(queued({ flowType: 'dev', mode: 'autonomous' })), true);
  const readable = queueItemReviewPicker(queued({ reviewSequence: [review] }));
  assert.deepEqual([readable.picker.rows.length, readable.problem], [1, '']);
  const legacy = { ...review, validationDepth: 'full-live' };
  const unreadable = queueItemReviewPicker(queued({ reviewSequence: [legacy] }));
  assert.equal(unreadable.picker.rows.length, 0);
  assert.match(unreadable.problem, /validationDepth/);
});

test('only what the editor saves changes the revision', () => {
  const item = queued();
  assert.equal(queueItemRevision(item), queueItemRevision({ ...item, waitingReason: 'busy' }));
  assert.notEqual(queueItemRevision(item), queueItemRevision({ ...item, priority: 11 }));
});

test('slot options keep this project and let a vanished slot be removed', () => {
  const slot = (name: string, extra: Partial<SlotStatus> = {}) =>
    ({ slot: name, project: 'farm', machine: 'm', lifecycle: 'ready', ...extra }) as SlotStatus;
  const slots = [slot('a'), slot('off', { enabled: false }), slot('x', { project: 'other' })];
  const options = queueItemSlotOptions(queued(), slots, ['gone']);
  assert.deepEqual(
    options.map(({ slotId, disabled }) => [slotId, Boolean(disabled)]),
    [
      ['a', false],
      ['off', true],
      ['gone', false],
    ],
  );
});

test('fixed facts leave out what the item does not carry', () => {
  const labels = queueItemFacts(queued({ runner: 'codex' })).map(([label]) => label);
  assert.ok(labels.includes('Runner'));
  assert.ok(!labels.includes('Transport'));
});
