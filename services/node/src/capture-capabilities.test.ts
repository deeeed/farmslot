import assert from 'node:assert/strict';
import test from 'node:test';

import { shareDiscovery } from './capture-capabilities.js';

test('overlapping discoveries share one run, and a later one starts afresh', async () => {
  const runs: Array<() => void> = [];
  const discover = shareDiscovery(
    () => new Promise<number>((resolve) => runs.push(() => resolve(runs.length))),
  );

  const first = discover();
  assert.equal(discover(), first);
  assert.equal(runs.length, 1);
  runs[0]!();
  assert.equal(await first, 1);

  const next = discover();
  assert.notEqual(next, first);
  assert.equal(runs.length, 2);
  runs[1]!();
  assert.equal(await next, 2);
});
