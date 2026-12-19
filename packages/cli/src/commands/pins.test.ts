import assert from 'node:assert/strict';
import test from 'node:test';

import { formatPins } from './pins.js';

test('pins list names each target in sidebar order', () => {
  const createdAt = '2026-12-19T08:00:00.000Z';
  const owner = { principalId: 'ada', principalGeneration: 0 };
  const text = formatPins({
    ...owner,
    entries: [
      { kind: 'copilot', pinned: false, createdAt },
      { kind: 'run', runId: 'run-b', label: 'Fix login', createdAt },
      { kind: 'native', nativeSessionId: 's-1', executionNodeId: 'mini', createdAt },
    ],
  });
  assert.equal(
    text,
    'Pins of ada, in sidebar order:\ncopilot\thidden\t\nrun\trun-b\tFix login\nnative\ts-1 on mini\t\n',
  );
  assert.equal(formatPins({ ...owner, entries: [] }), 'ada has no pins.\n');
});
