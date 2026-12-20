import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeSessionViewState } from './native-session-view-state.js';

// The gateway client opens sockets.
mock.module('../../../gateway-client.js', { namedExports: { gateway: {} } });
const { jumpToSequence } = await import('./native-session-view-outline.js');

/** A 7,248-event session with its first page and its tail here, and 201 to 7,048 missing. */
function hostWithGap(calls: string[]): NativeSessionViewState {
  const load = (name: string) => async () => void calls.push(name);
  return Object.assign(Object.create(null), {
    historyTarget: { sessionId: 'lead', executionNodeId: 'local' },
    historyObservation: {
      status: 'ready',
      earliestLoadedSequence: 1,
      historyGap: { after: 200, through: 7_048 },
      data: { cursor: 7_248, events: [], historyBefore: 7_048 },
    },
    fixture: {
      conversations: {
        loadStartWindow: load('loadStartWindow'),
        loadFromStart: load('loadFromStart'),
      },
    },
    virtualRows: { scrollToStart: () => calls.push('scrollToStart') },
  });
}

test('a jump to a loaded place replaces the jump that still waits for its history', async () => {
  const calls: string[] = [];
  const host = hostWithGap(calls);
  jumpToSequence(host, 5_000);
  assert.deepEqual(host.jumpAfterLoad, { sessionId: 'lead', sequence: 5_000 });
  jumpToSequence(host, 0);
  assert.equal(host.jumpAfterLoad, undefined, 'the reader stays at the start when 5,000 arrives');
  await Promise.resolve();
  assert.deepEqual(calls, ['loadFromStart', 'scrollToStart']);
});
