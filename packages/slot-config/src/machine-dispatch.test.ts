import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeRawMachineDispatch } from './config.js';

test('machine dispatch keys are optional and normalize to the protocol policy', () => {
  assert.equal(normalizeRawMachineDispatch({}, 'pool/mini.json'), undefined);
  assert.deepEqual(normalizeRawMachineDispatch({ dispatch_priority: -5 }, 'pool/mini.json'), {
    dispatchPriority: -5,
  });
  assert.deepEqual(
    normalizeRawMachineDispatch(
      { dispatch_priority: 10, max_concurrent_runs: 1 },
      'pool/macwork.json',
    ),
    { dispatchPriority: 10, maxConcurrentRuns: 1 },
  );
});

test('malformed machine dispatch values reject the pool instead of ranking by them', () => {
  for (const priority of [1.5, '1', null, Number.NaN])
    assert.throws(
      () => normalizeRawMachineDispatch({ dispatch_priority: priority }, 'pool/mini.json'),
      /pool\/mini\.json: dispatch_priority must be an integer/,
    );
  for (const cap of [0, -1, 2.5, '1'])
    assert.throws(
      () => normalizeRawMachineDispatch({ max_concurrent_runs: cap }, 'pool/mini.json'),
      /pool\/mini\.json: max_concurrent_runs must be a positive integer/,
    );
});
