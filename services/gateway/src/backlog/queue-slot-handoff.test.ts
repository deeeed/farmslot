// The queue against the slot of a run that is still finishing: real status, pool and run files.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { QueueItem } from '@farmslot/protocol';

const PROJECT = 'handoff-fixture';
const SLOT = 'handoff-1';
const OTHER = 'handoff-2';
const REFUSED = 'Tmux session mm-1 uses the slot repository without verified slot ownership';

const home = await mkdtemp(path.join(os.tmpdir(), 'queue-slot-handoff-'));
Object.assign(process.env, {
  FARMSLOT_ROOT: home,
  FARMSLOT_HOME: home,
  FARMSLOT_PROJECTS_DIR: path.join(home, 'projects'),
  FARMSLOT_POOL_DIR: path.join(home, 'pool'),
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(home, 'farm-status.json'),
});
for (const dir of [`projects/${PROJECT}`, 'pool', 'runs', 'scripts', 'services/gateway'])
  await mkdir(path.join(home, dir), { recursive: true });
// The files a farm root is recognised by.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json'])
  await writeFile(path.join(home, marker), '');
await writeFile(
  path.join(home, 'projects', PROJECT, 'project.json'),
  JSON.stringify({ name: PROJECT, default_branch: 'main', hooks: {} }),
);
await writeFile(
  path.join(home, 'pool/local.json'),
  JSON.stringify({
    machine: 'local',
    host: 'localhost',
    ssh_user: os.userInfo().username,
    project: PROJECT,
    platform: 'cli',
    slots: [SLOT, OTHER].map((id) => ({ id, repo: path.join(home, id), session: id })),
  }),
);

const { statusFile, updateSlotStatus } = await import('../core/state.js');
const { loadFleetStatus } = await import('../fleet/state.js');
const { createRun, deleteRun, updateRun } = await import('../runs/store.js');
const { beginTerminalTeardown, endTerminalTeardown } =
  await import('../run-engine/terminal-teardown-registry.js');
const queue = await import('./dispatch-queue.js');

const readyRow = {
  machine: 'local',
  platform: 'cli',
  project: PROJECT,
  branch: 'main',
  agent: 'idle',
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
  phase: null,
  current_run_id: null,
  cleanup_run_id: null,
  held_reason: null,
};

queue.setQueueDispatchPressureCaptureForTests(async () => new Map());
beforeEach(queue.resetDispatchQueueForTests);
after(async () => {
  await queue.resetDispatchQueueForTests();
  await rm(home, { recursive: true, force: true });
});

/** Both slots on disk, a queued item, and the slots the queue created runs on. */
async function handoff(
  t: TestContext,
  status: 'completing' | 'done' | 'cancelled',
  row: Record<string, unknown>,
  target: { slotId: string } | { allowedSlots: string[] } = { slotId: SLOT },
) {
  assert.ok(statusFile.startsWith(home), 'the fixture must never touch the farm status file');
  await writeFile(
    statusFile,
    JSON.stringify({
      slots: [
        { ...readyRow, slot: SLOT },
        { ...readyRow, slot: OTHER },
      ],
    }),
  );
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'PROJ-1',
    slotId: SLOT,
  });
  updateRun(run.id, { status });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  const owner = (value: unknown) => (value === 'RUN' ? run.id : value);
  await updateSlotStatus(
    SLOT,
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key, owner(value)])),
  );
  await loadFleetStatus(true);
  const dispatched: Array<string | undefined> = [];
  let created: () => void = () => {};
  const firstDispatch = new Promise<void>((resolve) => (created = resolve));
  let createdOther: () => void;
  const otherDispatch = new Promise<void>((resolve) => (createdOther = resolve));
  const creating: { hold?: Promise<void>; planning?: () => Promise<void>; attempts: number } = {
    attempts: 0,
  };
  const shown: Array<string | undefined> = [];
  queue.initDispatchQueue(
    (_event, payload) => {
      const { items } = payload as { items: QueueItem[] };
      shown.push(items.find(({ ticketOrPr }) => ticketOrPr === 'PROJ-2')?.waitingReason);
    },
    async (item, claim) => {
      creating.attempts++;
      await creating.planning?.();
      // What the gateway calls in the same tick as the durable create.
      queue.assertQueueClaimHeld(claim);
      dispatched.push(item.slotId);
      if (item.slotId === OTHER) {
        await creating.hold;
        createdOther();
      } else created();
    },
  );
  const item = queue.addItem(
    { flowType: 'dev', mode: 'autonomous', project: PROJECT, ticketOrPr: 'PROJ-2', ...target },
    { kind: 'system' },
  );
  await queue.tryDispatchNext();
  const waitingReason = () => queue.listItems().find(({ id }) => id === item.id)?.waitingReason;
  return { run, dispatched, firstDispatch, otherDispatch, waitingReason, creating, shown };
}

// The row TAT-4647's COMPLETE left on mini-mm-1 3.6s before the run was done; TAT-5158 was
// dispatched onto it and failed (2026-12-23).
const refusedRelease = {
  lifecycle: 'held',
  phase: 'occupied',
  cleanup_run_id: 'RUN',
  held_reason: REFUSED,
};

test('a queued item waits out the hold a completing run left, then takes the slot', async (t) => {
  const h = await handoff(t, 'completing', refusedRelease);
  assert.deepEqual(h.dispatched, [], 'the completing run still has the slot');
  assert.equal(h.waitingReason(), `Slot ${SLOT} is still occupied: ${REFUSED}`);
  assert.equal(h.shown.at(-1), h.waitingReason(), 'viewers are sent the reason with the item');

  // Terminal: the real release starts, and its last write lands under the teardown.
  beginTerminalTeardown(SLOT);
  updateRun(h.run.id, { status: 'done' });
  await queue.tryDispatchNext();
  assert.deepEqual(h.dispatched, [], 'done is published before the slot is torn down');
  await updateSlotStatus(SLOT, { ...readyRow });
  await loadFleetStatus(true);
  await queue.tryDispatchNext();
  assert.deepEqual(h.dispatched, [], 'the teardown has not ended yet');

  // Nothing else wakes the queue here: no poll, no fleet event, no replay.
  endTerminalTeardown(SLOT);
  await h.firstDispatch;
  assert.deepEqual(h.dispatched, [SLOT]);
});

test('a ci-watch slot is not taken while its finished run is torn down', async (t) => {
  beginTerminalTeardown(SLOT);
  let ended = false;
  const end = () => {
    if (!ended) endTerminalTeardown(SLOT);
    ended = true;
  };
  t.after(end);
  const row = { lifecycle: 'held', phase: 'ci-watch', current_run_id: 'RUN' };
  const h = await handoff(t, 'done', row);
  assert.deepEqual(h.dispatched, []);
  assert.equal(h.waitingReason(), `Slot ${SLOT} is still being released`);
  end();
  await h.firstDispatch;
  assert.deepEqual(h.dispatched, [SLOT]);
});

test('a teardown that ends during a pass still dispatches from the newest slot row', async (t) => {
  const h = await handoff(t, 'completing', refusedRelease);
  beginTerminalTeardown(SLOT);
  // A pass read the fleet with the hold in it and is still creating another item's run.
  let finishCreating: () => void = () => {};
  h.creating.hold = new Promise((resolve) => (finishCreating = resolve));
  queue.addItem(
    { flowType: 'dev', mode: 'autonomous', project: PROJECT, ticketOrPr: 'PROJ-3', slotId: OTHER },
    { kind: 'system' },
  );
  const pass = queue.tryDispatchNext();
  while (h.dispatched.length === 0) await setImmediate();
  await updateSlotStatus(SLOT, { ...readyRow });
  endTerminalTeardown(SLOT);
  // The pass outlives the wake by a few turns, so a wake that only joined it would be lost.
  for (let turns = 0; turns < 5; turns++) await setImmediate();
  finishCreating();
  await pass;
  await h.firstDispatch;
  assert.deepEqual(h.dispatched, [OTHER, SLOT]);
});

test(
  'two slots released during one pass each get their waiting item',
  { timeout: 5000 },
  async (t) => {
    const h = await handoff(t, 'completing', refusedRelease);
    await updateSlotStatus(OTHER, refusedRelease);
    const third = queue.addItem(
      {
        flowType: 'dev',
        mode: 'autonomous',
        project: PROJECT,
        ticketOrPr: 'PROJ-3',
        slotId: OTHER,
      },
      { kind: 'system' },
    );
    await queue.tryDispatchNext();
    assert.deepEqual(h.dispatched, []);
    for (const slot of [SLOT, OTHER]) beginTerminalTeardown(slot);
    const pass = queue.tryDispatchNext();
    for (const slot of [SLOT, OTHER]) await updateSlotStatus(slot, { ...readyRow });
    for (const slot of [SLOT, OTHER]) endTerminalTeardown(slot);
    await pass;
    await Promise.all([h.firstDispatch, h.otherDispatch]);
    assert.deepEqual(h.dispatched, [SLOT, OTHER]);
    assert.ok(!queue.listItems().some(({ id }) => id === third.id));
  },
);

test('a slot refused while selection was awaiting is not dispatched from the older row', async (t) => {
  let refuse: (() => Promise<void>) | undefined;
  queue.setQueueDispatchPressureCaptureForTests(async () => {
    await refuse?.();
    return new Map();
  });
  t.after(() => queue.setQueueDispatchPressureCaptureForTests(async () => new Map()));
  refuse = async () => {
    refuse = undefined;
    beginTerminalTeardown(SLOT);
    await updateSlotStatus(SLOT, { ...refusedRelease, current_run_id: null });
    endTerminalTeardown(SLOT);
  };
  const h = await handoff(t, 'done', {
    lifecycle: 'held',
    phase: 'ci-watch',
    current_run_id: 'RUN',
  });
  await queue.tryDispatchNext();
  assert.equal(h.creating.attempts, 0, 'refused at selection, before any planning');
  assert.equal(h.waitingReason(), `Slot ${SLOT} is still occupied: ${REFUSED}`);
});

test('a release refused while the run is being planned sends the item back to wait', async (t) => {
  const h = await handoff(t, 'completing', refusedRelease);
  await updateSlotStatus(SLOT, { ...readyRow });
  await loadFleetStatus(true);
  let planned = false;
  h.creating.planning = async () => {
    planned = true;
    await updateSlotStatus(SLOT, refusedRelease);
  };
  await queue.tryDispatchNext();
  assert.ok(planned, 'the slot was free at selection');
  assert.deepEqual(h.dispatched, [], 'no run is created on the held slot');
  assert.equal(h.waitingReason(), `Slot ${SLOT} is still occupied: ${REFUSED}`);

  h.creating.planning = undefined;
  beginTerminalTeardown(SLOT);
  await updateSlotStatus(SLOT, { ...readyRow });
  endTerminalTeardown(SLOT);
  await h.firstDispatch;
  assert.deepEqual(h.dispatched, [SLOT]);
});

test('an item with another allowed slot takes it instead of the one being released', async (t) => {
  beginTerminalTeardown(SLOT);
  t.after(() => endTerminalTeardown(SLOT));
  // The slot already reads ready: only the teardown still holds it.
  const h = await handoff(t, 'done', {}, { allowedSlots: [SLOT, OTHER] });
  assert.deepEqual(h.dispatched, [OTHER]);
});

test("a cancelled run's replay hold is still dispatched to, because selection reclaims it", async (t) => {
  const h = await handoff(t, 'cancelled', {
    ...refusedRelease,
    cleanup_run_id: null,
    current_run_id: 'RUN',
  });
  assert.deepEqual(h.dispatched, [SLOT]);
});
