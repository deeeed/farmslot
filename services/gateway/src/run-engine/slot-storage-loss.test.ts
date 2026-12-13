import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import type { PoolConfig, Run, RunStatus } from '@farmslot/protocol';

import { acceptNodeStorage, bindSlotCheckouts } from '../fleet/slot-storage.js';
import { createRun, deleteRun, getRun, updateRun, updateRunStep } from '../runs/store.js';

import {
  failRunIfStorageLost,
  startSlotStorageReactions,
  type StorageLossEngine,
} from './slot-storage-loss.js';

const REPO = '/Volumes/disk/loss-slot';
const lost = {
  unavailable: [{ path: REPO, volume: '/Volumes/disk', error: 'Storage unavailable: gone' }],
};

function fixture(t: TestContext, status: RunStatus) {
  const warn = mock.method(console, 'warn', () => {});
  bindSlotCheckouts([
    {
      machine: 'far',
      host: 'far.invalid',
      platform: 'cli',
      project: 'proof',
      slots: [{ id: 'loss-slot', repo: REPO }],
    } as PoolConfig,
  ]);
  const run = createRun({
    flowType: 'dev',
    mode: 'interactive',
    project: 'example-mobile-farm',
    ticketOrPr: `STORAGE-LOSS-${status}`,
    slotId: 'loss-slot',
  });
  updateRunStep(run.id, 'monitor', { status: 'running' });
  updateRun(run.id, { status });
  const stopped: string[] = [];
  const failures: Array<{ id: string; reason: string }> = [];
  const engine: StorageLossEngine = {
    stopLoop: (runId) => void stopped.push(runId),
    fail: async (failed: Run, reason) => {
      failures.push({ id: failed.id, reason });
      updateRun(failed.id, { status: 'failed', error: reason });
    },
  };
  let stopReactions = () => {};
  const react = () => {
    stopReactions = startSlotStorageReactions(engine, async () => assert.fail('nothing came back'));
  };
  t.after(async () => {
    stopReactions();
    acceptNodeStorage('far', { unavailable: [] });
    bindSlotCheckouts([]);
    warn.mock.restore();
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  return { run, engine, react, stopped, failures };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a run using the checkout fails with the volume as its reason', async (t) => {
  const { run, react, stopped, failures } = fixture(t, 'monitoring');
  react();
  acceptNodeStorage('far', lost);
  await settled();
  assert.deepEqual(stopped, [run.id]);
  assert.deepEqual(failures, [{ id: run.id, reason: 'Storage unavailable: gone' }]);
  const steps = getRun(run.id)!.steps;
  const monitor = steps.find((step) => step.name === 'monitor')!;
  assert.equal(monitor.status, 'failed');
  assert.equal(monitor.detail, 'Storage unavailable: gone');
  assert.ok(steps.every((step) => step.status !== 'pending' && step.status !== 'running'));
});

test('a run waiting for a person or for CI outlives the outage', async (t) => {
  for (const status of ['human-gating', 'ci-watching', 'paused'] as const)
    await t.test(status, async (t) => {
      const { run, react, failures } = fixture(t, status);
      react();
      acceptNodeStorage('far', lost);
      await settled();
      assert.deepEqual(failures, []);
      assert.equal(getRun(run.id)!.status, status);
    });
});

test('a failing step takes the volume as its reason only while the volume is away', async (t) => {
  const { run, engine, failures } = fixture(t, 'preparing');
  const superseded = () => false;
  assert.equal(await failRunIfStorageLost(run.id, engine, superseded), false);
  acceptNodeStorage('far', lost);
  assert.equal(await failRunIfStorageLost(run.id, engine, () => true), true);
  assert.deepEqual(failures, [], 'An operator action that settled the run first stands');
  assert.equal(await failRunIfStorageLost(run.id, engine, superseded), true);
  assert.equal(failures.length, 1);
});
