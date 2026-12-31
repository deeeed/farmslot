// @farmslot:serial — snapshots, overwrites, and restores the shared root `.farm-status.json`.
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';

import {
  claimSlotStatusIf,
  markRunSlotHeld,
  markSlotStatusIf,
  readSlotRow,
  resetSlotIf,
  sameSlotField,
  SLOT_PHASE_RELEASING,
  slotOwnershipReleaseFields,
  statusFile,
  transitionSlotStatus,
  updateSlotStatusIf,
} from './state.js';

test('immediate ownership reads share one keyed committed snapshot and see an external rewrite', async (t) => {
  const slotId = await withStatusFixture(t, { slot: 'indexed-owner-probe', current_run_id: 'run' });
  await claimSlotStatusIf('indexed-unrelated-probe', () => true, { current_run_id: 'other' });
  const parse = JSON.parse;
  let statusParses = 0;
  const parseMock = t.mock.method(
    JSON,
    'parse',
    (text: string, reviver?: Parameters<typeof parse>[1]) => {
      if (text.includes('"indexed-owner-probe"')) statusParses++;
      return parse(text, reviver);
    },
  );
  try {
    const first = await readSlotRow(slotId);
    assert.equal(first?.current_run_id, 'run');
    for (let i = 0; i < 4; i++) assert.equal(await readSlotRow(slotId), first);
    assert.equal(statusParses, 1);
    await writeFile(
      statusFile,
      JSON.stringify({ slots: [{ slot: slotId, current_run_id: 'external' }] }),
    );
    assert.equal((await readSlotRow(slotId))?.current_run_id, 'external');
  } finally {
    parseMock.mock.restore();
  }
});

async function withStatusFixture(
  t: { after: (fn: () => Promise<void>) => void },
  slot: Record<string, unknown>,
): Promise<string> {
  const priorStatus = await readFile(statusFile, 'utf8').catch(() => null);
  await writeFile(statusFile, JSON.stringify({ slots: [slot] }, null, 2) + '\n');
  t.after(async () => {
    if (priorStatus == null) await rm(statusFile, { force: true });
    else await writeFile(statusFile, priorStatus);
  });
  return String(slot.slot);
}

async function readSlotFixture(slotId: string): Promise<Record<string, unknown>> {
  const data = JSON.parse(await readFile(statusFile, 'utf8'));
  return data.slots.find((s: { slot: string }) => s.slot === slotId);
}

test('claimSlotStatusIf applies fields and bumps the ownership epoch atomically', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-1',
    lifecycle: 'ready',
    slot_epoch: 4,
  });

  const claim = await claimSlotStatusIf(slotId, () => true, {
    lifecycle: 'busy',
    phase: 'dispatching',
  });

  assert.equal(claim.claimed, true);
  assert.equal(claim.epoch, 5);
  const after = await readSlotFixture(slotId);
  assert.equal(after.slot_epoch, 5);
  assert.equal(after.phase, 'dispatching');
});

test('a claim on a slot with no status row creates the row it claims', async (t) => {
  // A freshly added pool entry has no status row until the first fleet
  // refresh — the claim must not conflate "no state" with a refusal.
  await withStatusFixture(t, { slot: 'some-other-slot', lifecycle: 'ready', slot_epoch: 2 });

  const claim = await claimSlotStatusIf('epoch-test-fresh', () => true, {
    lifecycle: 'busy',
    phase: 'preparing',
    current_run_id: 'run-a',
  });

  assert.equal(claim.claimed, true);
  assert.equal(claim.epoch, 1);
  const after = await readSlotFixture('epoch-test-fresh');
  assert.equal(after.lifecycle, 'busy');
  assert.equal(after.current_run_id, 'run-a');
  assert.equal(after.slot_epoch, 1);
  const untouched = await readSlotFixture('some-other-slot');
  assert.equal(untouched.slot_epoch, 2, 'existing rows unaffected');
});

test('a predicate-refused claim neither writes nor bumps the epoch', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-2',
    lifecycle: 'busy',
    phase: SLOT_PHASE_RELEASING,
    slot_epoch: 7,
  });

  const claim = await claimSlotStatusIf(slotId, (slot) => slot.phase !== SLOT_PHASE_RELEASING, {
    lifecycle: 'busy',
    phase: 'dispatching',
  });

  assert.equal(claim.claimed, false);
  assert.equal(claim.epoch, null);
  const after = await readSlotFixture(slotId);
  assert.equal(after.slot_epoch, 7);
  assert.equal(after.phase, SLOT_PHASE_RELEASING);
});

test('a teardown write guarded on a stale epoch is rejected after a rival claim', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-3',
    lifecycle: 'busy',
    phase: SLOT_PHASE_RELEASING,
    current_run_id: 'run-a',
    slot_epoch: 1,
  });
  // Teardown captured epoch 1; a rival claim then bumps it.
  const teardownEpoch = 1;
  await claimSlotStatusIf(slotId, () => true, {
    lifecycle: 'busy',
    phase: 'dispatching',
    current_run_id: 'run-b',
  });

  const wrote = await updateSlotStatusIf(
    slotId,
    (slot) => (Number(slot.slot_epoch) || 0) === teardownEpoch,
    { lifecycle: 'ready', current_run_id: null },
  );

  assert.equal(wrote, false, 'the stale teardown must not clobber the rival claim');
  const after = await readSlotFixture(slotId);
  assert.equal(after.current_run_id, 'run-b');
  assert.equal(after.lifecycle, 'busy');
});

test('markSlotStatusIf validates, marks, and captures the epoch in one write (no bump)', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-4',
    lifecycle: 'busy',
    phase: 'working',
    current_run_id: 'run-a',
    slot_epoch: 3,
  });

  const mark = await markSlotStatusIf(slotId, (slot) => slot.current_run_id === 'run-a', {
    phase: SLOT_PHASE_RELEASING,
  });

  assert.deepEqual(mark, { applied: true, epoch: 3 });
  const after = await readSlotFixture(slotId);
  assert.equal(after.phase, SLOT_PHASE_RELEASING);
  assert.equal(after.slot_epoch, 3, 'teardown marks never bump the epoch');

  // Owner validation and marking are the same write: a mismatched owner
  // refuses without touching anything.
  const refused = await markSlotStatusIf(slotId, (slot) => slot.current_run_id === 'run-b', {
    phase: 'working',
  });
  assert.deepEqual(refused, { applied: false, epoch: null });
});

test('resetSlotIf applies the ready/idle reset only while its predicate holds', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-5',
    lifecycle: 'busy',
    phase: SLOT_PHASE_RELEASING,
    current_run_id: 'run-a',
    slot_epoch: 2,
  });

  // Rival claim bumps the epoch mid-teardown.
  await claimSlotStatusIf(slotId, () => true, {
    lifecycle: 'busy',
    phase: 'dispatching',
    current_run_id: 'run-b',
  });
  const blocked = await resetSlotIf(slotId, (slot) => (Number(slot.slot_epoch) || 0) === 2);
  assert.equal(blocked, false);
  let after = await readSlotFixture(slotId);
  assert.equal(after.current_run_id, 'run-b', 'rival claim survives');

  const allowed = await resetSlotIf(slotId, (slot) => (Number(slot.slot_epoch) || 0) === 3);
  assert.equal(allowed, true);
  after = await readSlotFixture(slotId);
  assert.equal(after.lifecycle, 'ready');
  assert.equal(after.current_run_id, null);
});

test('transitionSlotStatus classifies and writes in one pass, preserving a pending handoff on owner release', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'epoch-test-6',
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    current_run_id: 'dying-owner',
    handoff_run_id: 'incoming-run',
    slot_epoch: 5,
  });

  const transition = await transitionSlotStatus(slotId, (slot) =>
    slot.current_run_id === 'dying-owner'
      ? { fields: slotOwnershipReleaseFields(), endsOwnership: true }
      : null,
  );
  assert.deepEqual(transition, { applied: true, epoch: 5 }, 'mark-type: no epoch bump');
  const after = await readSlotFixture(slotId);
  assert.equal(after.lifecycle, 'ready');
  assert.equal(after.current_run_id, null);
  assert.equal(
    after.handoff_run_id,
    'incoming-run',
    'the pending handoff reservation must survive the owner release',
  );

  const refused = await transitionSlotStatus(slotId, (slot) =>
    slot.current_run_id === 'dying-owner'
      ? { fields: slotOwnershipReleaseFields(), endsOwnership: true }
      : null,
  );
  assert.deepEqual(
    refused,
    { applied: false, epoch: null },
    'a null decision writes nothing — classification cannot go stale between check and write',
  );
});

test('workspace recovery cannot be claimed or reset without verified recovery identity', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'recovery-fence',
    slot_epoch: 3,
    lifecycle: 'held',
    phase: 'occupied',
    workspace_recovery: { id: 'recovery-1' },
  });
  assert.equal((await claimSlotStatusIf(slotId, () => true, { lifecycle: 'busy' })).claimed, false);
  assert.equal(await resetSlotIf(slotId, () => true), false);
  assert.equal(await resetSlotIf(slotId, () => true, false, 'foreign'), false);
  assert.equal((await readSlotFixture(slotId)).lifecycle, 'held');
  assert.equal(await resetSlotIf(slotId, () => true, false, 'recovery-1'), true);
  const ready = await readSlotFixture(slotId);
  assert.equal(ready.lifecycle, 'ready');
  assert.equal(ready.workspace_recovery, null);
});

test('markRunSlotHeld holds only a slot its run still owns', async (t) => {
  // 2aecebfe: COMPLETE released the artifact-only run's slot, then FINALIZE held it for ci-watch,
  // leaving it held by no run.
  const slotId = await withStatusFixture(t, {
    slot: 'held-owner-test',
    lifecycle: 'ready',
    phase: null,
    current_run_id: null,
    slot_epoch: 3,
  });
  assert.equal(await markRunSlotHeld(slotId, 'released-run', 'ci-watch'), false);
  assert.deepEqual(
    [(await readSlotFixture(slotId)).lifecycle, (await readSlotFixture(slotId)).phase],
    ['ready', null],
  );
  await updateSlotStatusIf(slotId, () => true, { current_run_id: 'owner-run', lifecycle: 'busy' });
  assert.equal(await markRunSlotHeld(slotId, 'owner-run', 'ci-watch'), true);
  const held = await readSlotFixture(slotId);
  assert.deepEqual([held.lifecycle, held.phase, held.agent], ['held', 'ci-watch', 'idle']);
});

test('new ownership clears a superseded inactive cleanup pointer in the claim write', async (t) => {
  const slotId = await withStatusFixture(t, {
    slot: 'cleanup-adoption',
    slot_epoch: 18,
    current_run_id: null,
    cleanup_run_id: 'cancelled-predecessor',
    cleanup_release_token: null,
    cleanup_stop_unconfirmed: null,
    releasing_since: null,
    phase: 'pr-watch',
  });
  const claim = await claimSlotStatusIf(slotId, () => true, {
    current_run_id: 'successor',
    lifecycle: 'busy',
    phase: 'preparing',
  });
  assert.deepEqual(claim, { claimed: true, epoch: 19 });
  const after = await readSlotFixture(slotId);
  assert.equal(after.current_run_id, 'successor');
  assert.equal(after.cleanup_run_id, null);
});

for (const fence of [
  { cleanup_run_id: 'successor' },
  { cleanup_release_token: 'active-release' },
  { cleanup_stop_unconfirmed: 'stop still uncertain' },
  { phase: 'releasing' },
  { releasing_since: '2026-11-04T16:54:30Z' },
])
  test(`ownership adoption preserves cleanup fence ${JSON.stringify(fence)}`, async (t) => {
    const slotId = await withStatusFixture(t, {
      slot: 'cleanup-adoption-fence',
      slot_epoch: 18,
      current_run_id: null,
      cleanup_run_id: 'predecessor',
      ...fence,
    });
    await claimSlotStatusIf(slotId, () => true, { current_run_id: 'successor' });
    const after = await readSlotFixture(slotId);
    assert.equal(after.cleanup_run_id, fence.cleanup_run_id ?? 'predecessor');
  });

test('a slot field read as missing and as null is the same value; real values still differ', () => {
  assert.equal(sameSlotField(undefined, null), true);
  assert.equal(sameSlotField(null, undefined), true);
  assert.equal(sameSlotField('run-a', 'run-a'), true);
  assert.equal(sameSlotField('run-a', null), false);
  assert.equal(sameSlotField(undefined, 'run-a'), false);
  assert.equal(sameSlotField('run-a', 'run-b'), false);
});

test('a reset leaves a slot whose checkout a lead close still changes', async (t) => {
  const close_fence = { run_id: 'closing', token: 'close-1', since: '2026-12-31T00:00:00Z' };
  const slotId = await withStatusFixture(t, { slot: 'closing-probe', close_fence });
  assert.equal(await resetSlotIf(slotId, () => true), false);
  assert.deepEqual((await readSlotRow(slotId))?.close_fence, close_fence);
  await updateSlotStatusIf(slotId, () => true, { close_fence: null });
  assert.equal(await resetSlotIf(slotId, () => true), true);
});
