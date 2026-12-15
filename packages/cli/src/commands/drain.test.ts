import assert from 'node:assert/strict';
import test from 'node:test';

import type { DrainAction, GatewayDrainStatusResult } from '@farmslot/protocol';

import { type DrainCall, DrainFailedError, runDrained, waitForDrain } from './drain.js';

const blocked: GatewayDrainStatusResult = {
  draining: true,
  drained: false,
  expiresAt: '2026-12-15T00:00:00.000Z',
  blocking: [
    { runId: 'run-1', step: 'dispatch', machine: 'mini', startedAt: '2026-12-15T00:00:00Z' },
  ],
};

/** A gateway that never drains, keeps the caller's hold id and records every action. */
function stuckGateway(): { actions: DrainAction[]; call: DrainCall } {
  const actions: DrainAction[] = [];
  let holdId: string | undefined;
  return {
    actions,
    call: async (action, extra) => {
      actions.push(action);
      if (action === 'begin') holdId = extra?.holdId;
      return action === 'cancel' ? { ...blocked, draining: false } : { ...blocked, holdId };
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
    const call: DrainCall = async (action, extra) => {
      actions.push(action);
      if (action === 'cancel') return { ...blocked, draining: false };
      // The begin call outlasts the whole wait, then reports drained.
      await beginHeld;
      return { ...blocked, holdId: extra?.holdId, drained: true, blocking: [] };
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

test('a failed restart surfaces its own error even when the drain cancel fails too', async () => {
  const actions: DrainAction[] = [];
  const call: DrainCall = async (action) => {
    actions.push(action);
    // The gateway was stopped, so nothing answers the cancel.
    throw new Error('connect ECONNREFUSED 127.0.0.1:7801');
  };
  const startFailure = new Error('launchd could not start com.farmslot.gateway');
  await assert.rejects(
    runDrained(call, '2026-12-15T00:15:00.000Z', () => Promise.reject(startFailure), 'mine'),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^launchd could not start com\.farmslot\.gateway; /);
      assert.match(error.message, /drain cancel FAILED \(connect ECONNREFUSED/);
      assert.match(error.message, /expires on its own at 2026-12-15T00:15:00.000Z/);
      assert.equal(error.cause, startFailure);
      return true;
    },
  );
  assert.deepEqual(actions, ['cancel']);
});

test('a timed-out drain whose cancel is pending never claims admissions reopened', async () => {
  const call: DrainCall = async (action) =>
    action === 'cancel'
      ? {
          ...blocked,
          machine: 'mini',
          node: null,
          cancelPending: true,
          daemonUnavailable: 'node mini daemon is not connected',
        }
      : { ...blocked, holdId: 'mine' };
  await assert.rejects(waitForDrain(call, 'node mini', 0.05, undefined, 'mine'), (error) => {
    assert.ok(error instanceof DrainFailedError);
    assert.match(error.message, /drain cancel PENDING \(node mini daemon is not connected\)/);
    assert.doesNotMatch(error.message, /admissions reopened/);
    return true;
  });
});

test('a failure cleanup cancels only its own hold and reports another one as left alone', async () => {
  const cancels: unknown[] = [];
  const call: DrainCall = async (action, extra) => {
    if (action === 'cancel') cancels.push(extra);
    return { draining: true, holdId: 'theirs', drained: true, blocking: [] };
  };
  await assert.rejects(
    runDrained(call, undefined, () => Promise.reject(new Error('stop failed')), 'mine'),
    /^Error: stop failed; another drain hold is active; left untouched$/,
  );
  assert.deepEqual(cancels, [{ holdId: 'mine' }]);
});

test('a refused begin cancels only the hold id it sent, never another hold', async () => {
  const sent: unknown[] = [];
  const call: DrainCall = async (action, extra) => {
    sent.push({ action, ...extra });
    if (action === 'begin') throw new Error('ttlSec must be in (0, 21600]');
    return { draining: true, holdId: 'theirs', drained: false, blocking: [] };
  };
  await assert.rejects(waitForDrain(call, 'gateway', 21_600, 'deploy', 'mine'), (error) => {
    assert.match(
      String(error),
      /ttlSec must be in .*; another drain hold is active; left untouched/,
    );
    return true;
  });
  assert.deepEqual(sent, [
    { action: 'begin', reason: 'deploy', ttlSec: 22_200, holdId: 'mine' },
    { action: 'cancel', holdId: 'mine' },
  ]);
});
