import assert from 'node:assert/strict';
import test from 'node:test';

import { slotProbesDidNotRun, slotProbesRan } from './probe-failure-log.js';

test('a slot logs an unchanged probe failure once, and again after a change or a run', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const unmounted = new Error(
    'Node support activation failed: repo volume not mounted: /Volumes/x',
  );
  slotProbesDidNotRun('node-a-1', unmounted);
  slotProbesDidNotRun('node-a-1', unmounted);
  slotProbesDidNotRun('node-a-2', unmounted);
  assert.equal(warn.mock.callCount(), 2, 'each slot logs it once');
  slotProbesDidNotRun('node-a-1', new Error('ssh: connect timed out'));
  assert.equal(warn.mock.callCount(), 3, 'a different reason is logged');
  slotProbesRan('node-a-1');
  slotProbesDidNotRun('node-a-1', new Error('ssh: connect timed out'));
  assert.equal(warn.mock.callCount(), 4, 'a failure after a run is logged');
  assert.deepEqual(warn.mock.calls[0].arguments, [
    '[fleet.refresh] node-a-1: slot probes did not run',
    'Node support activation failed: repo volume not mounted: /Volumes/x',
  ]);
});
