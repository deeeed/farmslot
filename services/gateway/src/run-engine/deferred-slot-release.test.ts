import assert from 'node:assert/strict';
import test from 'node:test';

import { DeferredSlotReleases, requireSlotReleased } from './deferred-slot-release.js';

test('a late old-generation callback cannot replace or delete a successor release', () => {
  let generation = 1;
  const releases = new DeferredSlotReleases((_runId, candidate) => candidate === generation);
  releases.defer('run', 1, { slotId: 'old-slot' });
  generation = 2;
  releases.defer('run', 2, { slotId: 'new-slot' });
  releases.defer('run', 1, { slotId: 'late-old-slot' });
  assert.equal(releases.take('run', 1), undefined);
  assert.deepEqual(releases.take('run', 2), { slotId: 'new-slot' });
  assert.equal(releases.take('run', 2), undefined);
});

test('a successor never inherits a release its predecessor left behind', () => {
  const releases = new DeferredSlotReleases(() => true);
  releases.defer('run', 1, { slotId: 'old-slot' });
  assert.equal(releases.take('run', 2), undefined);
  assert.deepEqual(releases.take('run', 1), { slotId: 'old-slot' });
});

test('a terminal release that left its slot held is reported, not dropped', () => {
  const run = { slotId: 'slot-1' };
  assert.throws(
    () =>
      requireSlotReleased(run, {
        released: false,
        skipped: 'Workspace cleanup deferred: Process 7 still uses the slot repository',
      }),
    /Slot slot-1 was not released: Workspace cleanup deferred: Process 7/,
  );
  requireSlotReleased(run, { released: true });
  requireSlotReleased(run, { released: false }); // Another owner has the slot: nothing is stranded.
});
