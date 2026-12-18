import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { WebSocket } from 'ws';

let subscribeShouldFail = true;
const streamStates: Array<{ slotId: string; resourceId: string; state: string; detail?: string }> =
  [];

const realResourceManager = await import('../fleet/resource-manager.js');
mock.module('../fleet/resource-manager.js', {
  namedExports: {
    ...realResourceManager,
    resolveSlotResources: async () => [],
    executeResourceHealth: async () => ({ ok: true }),
    setResourceStreamState: (
      slotId: string,
      resourceId: string,
      status: { state: string; detail?: string },
    ) => {
      streamStates.push({ slotId, resourceId, state: status.state, detail: status.detail });
    },
    clearResourceStreamState: () => {},
  },
});

const realScreenSession = await import('../runtime/screen-session.js');
mock.module('../runtime/screen-session.js', {
  namedExports: {
    ...realScreenSession,
    subscribeScreen: async () => {
      if (subscribeShouldFail) {
        throw new Error('spawn adb ENOENT');
      }
      return {
        handler: () => {},
        sessionKey: 'macpro-slot-ok:android-device',
        protocolVersion: 1,
        requestedTier: 'grid',
        effectiveTier: 'grid',
      };
    },
    unsubscribeScreen: () => {},
    hasScreenSession: () => false,
  },
});

const { resetClientResourceIndex, streamSubscribe, streamUnsubscribe } =
  await import('./stream-feed.js');

test('streamSubscribe releases client resource indices when subscribeScreen rejects', async (t) => {
  const ws = { readyState: 1, bufferedAmount: 0, send: () => {} } as unknown as WebSocket;
  t.after(() => {
    resetClientResourceIndex(ws);
    subscribeShouldFail = true;
    streamStates.length = 0;
  });

  subscribeShouldFail = true;
  // Exceed the 8-index per-client limit with failing subscriptions — none should leak indices.
  for (let i = 0; i < 10; i += 1) {
    await assert.rejects(
      streamSubscribe(
        { slotId: `macpro-slot-${i}`, resourceId: 'android-device' },
        ws,
        `macpro-slot-${i}`,
      ),
      /spawn adb ENOENT/,
    );
  }

  // After all 10 failed subscriptions released their index, the next healthy subscribe gets index 0.
  subscribeShouldFail = false;
  const sub = await streamSubscribe(
    { slotId: 'macpro-slot-ok', resourceId: 'android-device' },
    ws,
    'macpro-slot-ok',
  );
  assert.equal(sub.resourceIndex, 0);
  streamUnsubscribe(ws, sub.key, sub.handler, sub.resourceId);
});
