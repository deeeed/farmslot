import assert from 'node:assert/strict';
import test from 'node:test';

import type { DrainAction, GatewayDrainStatusResult } from '@farmslot/protocol';

import { type DrainCall, DrainFailedError, waitForDrain } from './drain.js';

const blocked: GatewayDrainStatusResult = {
  draining: true,
  drained: false,
  expiresAt: '2026-12-15T00:00:00.000Z',
  blocking: [
    { runId: 'run-1', step: 'dispatch', machine: 'mini', startedAt: '2026-12-15T00:00:00Z' },
  ],
};

/** A gateway that never drains and records every action it receives. */
function stuckGateway(): { actions: DrainAction[]; call: DrainCall } {
  const actions: DrainAction[] = [];
  return {
    actions,
    call: async (action) => {
      actions.push(action);
      return action === 'cancel' ? { ...blocked, draining: false } : blocked;
    },
  };
}

test('a drain timeout cancels the drain and names what still blocks', async () => {
  const gateway = stuckGateway();
  await assert.rejects(waitForDrain(gateway.call, 'gateway', 0.05), (error) => {
    assert.ok(error instanceof DrainFailedError);
    assert.match(error.message, /did not drain within 0.05s; drain cancelled/);
    assert.match(error.message, /run run-1 step dispatch on mini/);
    return true;
  });
  assert.equal(gateway.actions.at(0), 'begin');
  assert.equal(gateway.actions.at(-1), 'cancel');
});

test('SIGINT during the wait cancels the drain before failing', async () => {
  const gateway = stuckGateway();
  const waiting = waitForDrain(gateway.call, 'node mini', 60);
  setTimeout(() => process.emit('SIGINT', 'SIGINT'), 20);
  await assert.rejects(waiting, /interrupted by SIGINT; drain cancelled/);
  assert.equal(gateway.actions.at(-1), 'cancel');
  assert.equal(process.listenerCount('SIGINT'), 0, 'signal handlers are removed');
});

test(
  'a drained answer that arrives after the deadline still cancels the drain',
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const actions: DrainAction[] = [];
    let releaseBegin = () => {};
    const beginHeld = new Promise<void>((resolve) => {
      releaseBegin = resolve;
    });
    const call: DrainCall = async (action) => {
      actions.push(action);
      if (action === 'cancel') return { ...blocked, draining: false };
      // The begin call outlasts the whole wait, then reports drained.
      await beginHeld;
      return { ...blocked, drained: true, blocking: [] };
    };
    const waiting = waitForDrain(call, 'gateway', 30);
    try {
      t.mock.timers.tick(30_000);
      await assert.rejects(waiting, /did not drain within 30s; drain cancelled/);
      assert.deepEqual(actions, ['begin', 'cancel']);
    } finally {
      // The late answer settles into the finished wait and changes nothing.
      releaseBegin();
    }
    await beginHeld;
    assert.deepEqual(actions, ['begin', 'cancel']);
  },
);
