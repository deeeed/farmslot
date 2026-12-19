import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { cancelledRunHoldReason } from '@farmslot/protocol';

import * as farm from './slot-upkeep.test-support.js';

const { createRun, updateRun } = await import('../runs/store.js');
const { inspectSlotWorkspace } = await import('../methods/slot/workspace.js');
const { cancelledHoldEnd, checkoutKeepsWork, reclaimableHold } =
  await import('./held-slot-reclaim.js');

// The full passes run in held-slot-reclaim.live.ts (yarn test:slot-upkeep-live).
test('only failed recoveries and cancelled replay holds are candidates', () => {
  const created = createRun({ flowType: 'dev', project: 'proof', ticketOrPr: 'row' });
  const cancelled = updateRun(created.id, { status: 'cancelled', slotId: 'row' });
  const recovery = farm.failedRecovery('transient');
  const hold = {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: cancelled.id,
    held_reason: cancelledRunHoldReason(cancelled.id),
  };
  assert.equal(reclaimableHold('row', hold, cancelled)?.kind, 'cancelled');
  assert.equal(reclaimableHold('row', recovery, undefined)?.kind, 'recovery');
  for (const fields of [
    { lifecycle: 'busy' },
    { lifecycle: 'manual' },
    { phase: 'releasing' },
    { agent: 'working' },
    { enabled: false },
    { handoff_run_id: 'next' },
    { cleanup_stop_unconfirmed: true },
  ]) {
    const label = JSON.stringify(fields);
    assert.equal(reclaimableHold('row', { ...hold, ...fields }, cancelled), null, label);
    assert.equal(reclaimableHold('row', { ...recovery, ...fields }, undefined), null, label);
  }
  assert.equal(reclaimableHold('row', { ...hold, held_reason: 'Operator' }, cancelled), null);
  for (const status of ['paused', 'monitoring', 'done'] as const)
    assert.equal(reclaimableHold('row', hold, { ...cancelled, status }), null, status);
  assert.equal(reclaimableHold('other', hold, cancelled), null);
});

test('a cancelled hold ends on expiry or a merged pull request, never both disabled', () => {
  const now = Date.now();
  const run = { statusChangedAt: new Date(now).toISOString(), updatedAt: '' };
  const old = { statusChangedAt: new Date(now - 24 * 3_600_000).toISOString(), updatedAt: '' };
  assert.equal(cancelledHoldEnd(run, 'merged', undefined, now), null, 'no pull request');
  assert.equal(cancelledHoldEnd({ ...run, prNumber: 1 }, 'merged', undefined, now), 'merged');
  assert.equal(cancelledHoldEnd({ ...run, prNumber: 1 }, 'pushed', undefined, now), null);
  assert.equal(cancelledHoldEnd({ ...run, prNumber: 1 }, 'baseline', undefined, now), null);
  const merged = { ...run, prNumber: 1, prState: 'MERGED' as const };
  assert.equal(cancelledHoldEnd(merged, 'baseline', undefined, now), 'merged', 'fast-forward');
  assert.equal(cancelledHoldEnd(merged, 'unpushed', undefined, now), null);
  assert.equal(cancelledHoldEnd(old, 'baseline', undefined, now), 'expired');
  assert.equal(cancelledHoldEnd(old, 'baseline', { cancelled_hold_hours: 25 }, now), null);
  assert.equal(cancelledHoldEnd(merged, 'merged', { cancelled_hold_hours: 0 }, now), null);
  assert.equal(cancelledHoldEnd(old, 'baseline', { cancelled_hold_hours: 0 }, now), null);
});

test('a cookie or a clean moved submodule is not work; edits and own commits are', async () => {
  const repo = farm.addCheckout('checkout');
  await farm.advanceSubmodule('two.txt');
  farm.git(repo, 'pull', '-q', 'origin', 'main');
  await writeFile(path.join(repo, '.watchman-cookie-host-1-1'), '');
  await farm.writeFleet({});
  const keeps = async () =>
    checkoutKeepsWork('checkout', await inspectSlotWorkspace('checkout', { fetch: true }));
  assert.match(farm.git(repo, 'status', '--porcelain'), /sdk/);
  assert.equal(await keeps(), null);
  await writeFile(path.join(repo, 'sdk/note.txt'), 'untracked work\n');
  assert.equal(await keeps(), 'it has 1 local change');
  farm.git(path.join(repo, 'sdk'), 'clean', '-qfd');
  farm.git(repo, 'checkout', '-qb', 'wip');
  await farm.commitFile(repo, 'wip.txt', 'unmerged\n');
  assert.equal(await keeps(), 'its commits are unpushed but not merged');
  farm.git(repo, 'branch', '-qf', 'main', 'wip');
  farm.git(repo, 'checkout', '-q', '-B', 'merged', 'origin/main');
  assert.equal(await keeps(), 'its main branch has 1 unmerged commit(s)', 'the reset moves main');
});
