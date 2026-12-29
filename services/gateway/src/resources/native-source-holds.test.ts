import assert from 'node:assert/strict';
import test from 'node:test';

import { SourceHolds } from './native-source-holds.js';

test('holds are bounded: past the limit the oldest source is released', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const released: number[] = [];
  const holds = new SourceHolds<{ id: number }>(({ id }) => released.push(id));
  const sources = Array.from({ length: 18 }, (_, id) => ({ id }));
  for (const source of sources) holds.hold(source);
  assert.deepEqual(released, [0, 1]);
  holds.drop(sources[2]!);
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(released, [0, 1, ...sources.slice(3).map(({ id }) => id)]);
});
