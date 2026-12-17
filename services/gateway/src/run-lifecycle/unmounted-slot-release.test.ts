// A slot released while its volume is away, on a real status file and run store. Only the stops
// that reach the slot's machine and the gateway's client broadcast are stubs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import { WebSocket } from 'ws';

import type { PoolConfig } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'unmounted-release-'));
for (const dir of ['pool', 'projects', 'runs', 'home']) await mkdir(path.join(root, dir));
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});

const realTeardown = await import('./slot-teardown.js');
mock.module('./slot-teardown.js', {
  namedExports: {
    ...realTeardown,
    stopRunOwnedTmuxAndWatches: async () => null,
    releaseRunOwnedCapabilities: async () => {},
  },
});
mock.module('../server.js', { namedExports: { broadcastEvent: () => {} } });

const { readSlotRow, updateSlotStatusIf } = await import('../core/index.js');
const {
  acceptNodeStorage,
  bindSlotCheckouts,
  slotAwaitingMount,
  slotStorageError,
  watchNodeStorage,
} = await import('../fleet/slot-storage.js');
const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
const { createRun, updateRun } = await import('../runs/store.js');
const { occupiedHoldRetryable } = await import('./cleanup-hold.js');
const { releaseSlotOrAwaitVolume } = await import('./unmounted-slot-release.js');
const { reconcileOccupiedHold } = await import('./stale-hold-reclaim.js');

const SLOT = 'away-1';
const REPO = '/Volumes/disk/away-1';
const GONE = 'Storage unavailable: /Volumes/disk is not mounted';
const pool: PoolConfig = {
  machine: 'far',
  host: 'far.invalid',
  sshUser: 'proof',
  platform: 'cli',
  os: 'darwin',
  project: 'proof',
  slots: [
    { id: SLOT, repo: REPO, enabled: true, mode: 'dispatch', project: 'proof', session: SLOT },
  ],
};
// Every release reads the fleet, which follows the pools on disk.
await writeFile(path.join(root, 'pool/far.json'), JSON.stringify({ schema_version: 2, ...pool }));
const loseVolume = () =>
  acceptNodeStorage('far', {
    unavailable: [{ path: REPO, volume: '/Volumes/disk', error: GONE }],
  });

mock.method(console, 'warn', () => {});
beforeEach(() => {
  acceptNodeStorage('far', { unavailable: [] });
  bindSlotCheckouts([pool]);
});
after(async () => {
  bindSlotCheckouts([]);
  await rm(root, { recursive: true, force: true });
});

async function failedRunOnSlot() {
  const { id } = createRun({
    flowType: 'dev',
    project: 'proof',
    ticketOrPr: 'AWAY',
    slotId: SLOT,
  });
  await writeFile(
    process.env.FARMSLOT_TEST_STATUS_FILE!,
    JSON.stringify({
      slots: [{ slot: SLOT, lifecycle: 'busy', phase: 'working', current_run_id: id }],
    }),
  );
  return updateRun(id, { status: 'failed' });
}

test('a stop left unconfirmed as the disk drops still holds the slot after the outage', async () => {
  const run = await failedRunOnSlot();
  const released = await releaseSlotOrAwaitVolume(run, async () => {
    // What the ordinary release writes when a shutdown hook outlives its grace.
    await updateSlotStatusIf(SLOT, (row) => row.current_run_id === run.id, {
      current_run_id: null,
      cleanup_run_id: run.id,
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: 'dev-server: shutdown hook still running',
      cleanup_stop_unconfirmed: true,
    });
    loseVolume();
    return { released: false };
  });
  assert.equal(released.released, false);
  const row = (await readSlotRow(SLOT))!;
  assert.equal(row.cleanup_stop_unconfirmed, true);
  assert.equal(row.cleanup_run_id, run.id);
  assert.equal(row.held_reason, `dev-server: shutdown hook still running; ${GONE}`);
  assert.equal(occupiedHoldRetryable(SLOT, row, run), false, 'no automatic cleanup after remount');

  // Asked again during the outage, the hold does not grow.
  await releaseSlotOrAwaitVolume(run, async () => assert.fail('its volume is away'));
  assert.equal((await readSlotRow(SLOT))!.held_reason, row.held_reason);
});

test('a release deferred only by the volume is retried once it is back', async () => {
  const run = await failedRunOnSlot();
  loseVolume();
  await releaseSlotOrAwaitVolume(run, async () => assert.fail('its volume is away'));
  const row = (await readSlotRow(SLOT))!;
  assert.equal(row.held_reason, GONE);
  assert.notEqual(row.cleanup_stop_unconfirmed, true);
  assert.equal(occupiedHoldRetryable(SLOT, row, run), true);
});

test('a hold whose node stops reporting volumes waits for a confirmed mount', async (t) => {
  const run = await failedRunOnSlot();
  loseVolume();
  await releaseSlotOrAwaitVolume(run, async () => assert.fail('its volume is away'));
  const held = (await readSlotRow(SLOT))!;
  assert.equal(held.held_reason, GONE);

  // An older node takes the machine over: the loss is dropped, but not as a remount.
  const older: WebSocket = Object.create(WebSocket.prototype);
  t.after(() => unregisterByWs(older));
  registerNode('far', 1, older);
  await watchNodeStorage('far');
  assert.equal(slotStorageError(SLOT), undefined);
  assert.equal(slotAwaitingMount(SLOT), GONE);
  assert.equal(occupiedHoldRetryable(SLOT, held, run), false);
  // The held-slot pass leaves it held, however often it runs.
  for (let pass = 0; pass < 2; pass++) assert.equal(await reconcileOccupiedHold(SLOT), false);
  assert.deepEqual(await readSlotRow(SLOT), held);

  // A report that the volume is still away keeps it unavailable.
  loseVolume();
  assert.equal(slotStorageError(SLOT), GONE);
  assert.equal(slotAwaitingMount(SLOT), undefined);
  unregisterByWs(older);
  registerNode('far', 1, older);
  await watchNodeStorage('far');
  assert.equal(slotAwaitingMount(SLOT), GONE);

  // A report that it is mounted confirms the remount: the cleanup may run again.
  acceptNodeStorage('far', { unavailable: [] });
  assert.equal(slotAwaitingMount(SLOT), undefined);
  assert.equal(occupiedHoldRetryable(SLOT, (await readSlotRow(SLOT))!, run), true);
});
