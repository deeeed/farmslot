import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cancelledHoldLimitMs, idleRefreshIntervalMs } from '@farmslot/protocol';

import { dueRefreshProjects } from './idle-main-refresh.js';

const MINUTE = 60_000;

// The refresh itself runs in idle-main-refresh.live.ts (yarn test:slot-upkeep-live).
test('the refresh is off by default and keeps a minimum interval', () => {
  for (const config of [undefined, {}, { enabled: true }, { refresh: {} }])
    assert.equal(idleRefreshIntervalMs(config), null, JSON.stringify(config));
  assert.equal(idleRefreshIntervalMs({ refresh: { enabled: true } }), 60 * MINUTE);
  assert.equal(idleRefreshIntervalMs({ refresh: { enabled: true, interval_min: 1 } }), 5 * MINUTE);
  assert.equal(cancelledHoldLimitMs(undefined), 24 * 60 * MINUTE);
  assert.equal(cancelledHoldLimitMs({ cancelled_hold_hours: 0 }), null);
  const last = new Map<string, number>();
  const on = [{ name: 'proof', auto_recycle: { refresh: { enabled: true } } }];
  assert.deepEqual(dueRefreshProjects(on, last, 0), [], 'first due one interval after opting in');
  assert.deepEqual(dueRefreshProjects(on, last, 60 * MINUTE), ['proof']);
  assert.deepEqual(dueRefreshProjects([{ name: 'proof' }], last, 60 * MINUTE), []);
  assert.equal(last.size, 0, 'opting out forgets the schedule');
});
