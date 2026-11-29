// The orphan reconciler's occupied-hold pass on a real status file and run store: which held
// slots it releases, which it leaves alone, and what it records. The guarded cleanup effects
// (a terminal run's teardown, a runless census) are stubs that record their call and release
// the row the way the real ones do; a cancelled run's slot release must never be called.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { cancelledRunHoldReason, type Run } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'stale-hold-reconcile-'));
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects', 'runs/archive', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
await writeFile(path.join(root, 'CLAUDE.md'), '# Stale hold fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));

const state = await import('../core/state.js');
const retried: Array<[string, string | undefined]> = [];
const censused: string[] = [];
const releasedCancelled: string[] = [];
const releaseIfOwned = (slotId: string, runId: string) =>
  state.resetSlotIf(slotId, (row) => (row.current_run_id ?? row.cleanup_run_id) === runId);

const realTeardown = await import('./slot-teardown.js');
mock.module('./slot-teardown.js', {
  namedExports: {
    ...realTeardown,
    retryOccupiedRunSlot: async (slotId: string, expectedRunId?: string) => {
      retried.push([slotId, expectedRunId]);
      return expectedRunId !== undefined && releaseIfOwned(slotId, expectedRunId);
    },
    reclaimRunlessHold: async (
      slotId: string,
      _observed: Readonly<Record<string, unknown>>,
      runId: string,
    ) => {
      censused.push(slotId);
      return releaseIfOwned(slotId, runId);
    },
  },
});
mock.module('./cancel-transition.js', {
  namedExports: {
    defaultCancelCollaborators: () => ({
      releaseCapabilities: async () => {},
      releaseSlot: async (holder: Run) => {
        releasedCancelled.push(holder.id);
        await releaseIfOwned(holder.slotId!, holder.id);
        return {};
      },
    }),
  },
});

const store = await import('../runs/store.js');
const { reconcileOrphanedSlots } = await import('../run-engine/recovery.js');
const { reconcileOccupiedHold } = await import('./stale-hold-reclaim.js');

type Deps = Parameters<typeof reconcileOrphanedSlots>[0];

function run(slotId: string, status: Run['status']): Run {
  const created = store.createRun({ flowType: 'dev', project: 'proof-farm', ticketOrPr: slotId });
  return store.updateRun(created.id, { status, slotId });
}

test('reconciliation releases done and gone holds and leaves replay, live, gated and operator holds', async (t) => {
  await store.loadAllRuns();
  const done = run('done-1', 'done');
  const cancelled = run('cancelled-1', 'cancelled');
  const gate = run('gate-1', 'human-gating');
  const decision = run('decision-1', 'needs-decision');
  // A record the archive scan cannot read: a lookup misses it, but it is not absent.
  await writeFile(path.join(root, 'runs/archive/run-unreadable.json'), '{ not json');
  const held = (slot: string, fields: Record<string, unknown>) => ({
    slot,
    machine: 'proof',
    project: 'proof-farm',
    lifecycle: 'held',
    phase: 'occupied',
    agent: 'idle',
    slot_epoch: 3,
    held_reason: 'Workspace cleanup deferred',
    ...fields,
  });
  const rows = [
    held('done-1', { current_run_id: done.id }),
    held('cancelled-1', {
      current_run_id: cancelled.id,
      held_reason: cancelledRunHoldReason(cancelled.id),
    }),
    held('gate-1', { current_run_id: gate.id }),
    held('decision-1', { current_run_id: decision.id }),
    held('operator-1', { current_run_id: null, held_reason: 'Operator hold' }),
    held('purged-1', { current_run_id: 'run-purged' }),
    held('unreadable-1', { current_run_id: 'run-unreadable' }),
  ];
  await writeFile(state.statusFile, JSON.stringify({ slots: rows }));
  const audit: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[slot.reclaim] {')) audit.push(line);
  };
  t.after(() => (console.log = log));
  const fleet = async () => ({
    slots: (
      JSON.parse(await readFile(state.statusFile, 'utf8')).slots as Array<Record<string, unknown>>
    ).map((row) => ({
      slot: String(row.slot),
      lifecycle: String(row.lifecycle),
      phase: typeof row.phase === 'string' ? row.phase : null,
      currentRunId: typeof row.current_run_id === 'string' ? row.current_run_id : null,
      slotEpoch: Number(row.slot_epoch) || 0,
    })),
  });
  const deps: Deps = {
    listRuns: store.listRuns,
    loadFleetStatus: fleet,
    isTerminalTeardownInFlight: () => false,
    readSlotField: state.readSlotField,
    getRun: store.getRun,
    updateRun: store.updateRun,
    resetSlot: state.resetSlot,
    resetSlotIf: state.resetSlotIf,
    updateSlotStatusIf: state.updateSlotStatusIf,
    broadcast: () => {},
    retryOccupiedRunSlot: async () => {
      throw new Error('the occupied-hold pass goes through reconcileOccupiedHold');
    },
    reconcileOccupiedHold,
    resumeInterruptedRecovery: () => {},
    absentExecutionNode: async () => null,
  };
  await reconcileOrphanedSlots(deps);

  const lifecycle = async (slot: string) => (await state.readSlotRow(slot))?.lifecycle;
  assert.equal(await lifecycle('done-1'), 'ready');
  assert.deepEqual(
    retried.find(([slot]) => slot === 'done-1'),
    ['done-1', done.id],
    'the retry is bound to the run the pass inspected',
  );
  assert.equal(await lifecycle('purged-1'), 'ready');
  assert.deepEqual(censused, ['purged-1'], 'an unreadable record never reaches the census');
  for (const slot of ['cancelled-1', 'gate-1', 'decision-1', 'operator-1', 'unreadable-1'])
    assert.equal(await lifecycle(slot), 'held', slot);
  // A cancelled run's replay hold is on-demand only: no reclaim, no replay refusal.
  assert.deepEqual(releasedCancelled, []);
  assert.equal(store.getRun(cancelled.id)!.slotReclaimed, undefined);
  assert.deepEqual(
    audit.map((line) => {
      const event = JSON.parse(line.slice('[slot.reclaim] '.length));
      return [event.event, event.slotId, event.runStatus];
    }),
    [
      ['slot.stale-hold-reclaimed', 'done-1', 'done'],
      ['slot.stale-hold-reclaimed', 'purged-1', 'missing'],
    ],
  );
});

test('a checkout that cannot be inspected keeps its hold and does not end the pass', async () => {
  // No pool configures this slot, so loading its checkout throws inside the census.
  const row = {
    slot: 'unmounted-1',
    lifecycle: 'held',
    phase: 'occupied',
    slot_epoch: 2,
    current_run_id: 'run-gone',
    held_reason: 'Workspace cleanup deferred',
  };
  await writeFile(state.statusFile, JSON.stringify({ slots: [row] }));
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  try {
    assert.equal(await realTeardown.reclaimRunlessHold('unmounted-1', row, 'run-gone'), false);
  } finally {
    console.log = log;
  }
  assert.equal((await state.readSlotRow('unmounted-1'))?.lifecycle, 'held');
  assert.match(
    logged.join('\n'),
    /unmounted-1: run run-gone is gone but its hold stays: Workspace inspection failed: /,
  );
});

test('a quarantined record is not absence, and the quarantine index follows the directory', async () => {
  const quarantine = path.join(root, 'runs/quarantine');
  await mkdir(quarantine, { recursive: true });
  assert.equal(await store.runRecordAbsent('run-quarantined'), true);
  await writeFile(path.join(quarantine, 'run-quarantined-1764400000000.json'), '{}');
  assert.equal(await store.runRecordAbsent('run-quarantined'), false);
  assert.equal(await store.runRecordAbsent('run-quarantined-1764400000000'), true);
  assert.equal(await store.runRecordAbsent('run-elsewhere'), true);
});
