import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type SlotAgentTargetParams, type TmuxWorkerRef } from '@farmslot/protocol';

import {
  createTerminalRemoteScrollQueue,
  isUnsupportedTerminalScrollError,
  sendTerminalScrollRequest,
  type TerminalRemoteScrollEvent,
  touchDeltaToRemoteScroll,
} from './terminal-scroll';

test('touchDeltaToRemoteScroll matches natural iOS/Android swipe direction', () => {
  // Dragging finger DOWN (clientY increases: prev=300, next=342 => deltaY = -42) reveals older lines ABOVE => 'up'
  const dragDown = touchDeltaToRemoteScroll(300 - 342, 14, 0);
  assert.deepEqual(dragDown.event, { direction: 'up', lines: 4 });

  // Dragging finger UP (clientY decreases: prev=342, next=300 => deltaY = +42) moves toward newer lines BELOW => 'down'
  const dragUp = touchDeltaToRemoteScroll(342 - 300, 14, 0);
  assert.deepEqual(dragUp.event, { direction: 'down', lines: 4 });

  // Fractional sub-row drags accumulate remainder cleanly
  const small1 = touchDeltaToRemoteScroll(-5, 14, 0);
  assert.equal(small1.event, null);
  const small2 = touchDeltaToRemoteScroll(-8, 14, small1.remainderRows);
  assert.deepEqual(small2.event, { direction: 'up', lines: 1 });

  // Huge single-frame fling is clamped at 25 lines in WebView
  const huge = touchDeltaToRemoteScroll(-5000, 14, 0);
  assert.deepEqual(huge.event, { direction: 'up', lines: 25 });
});

test('createTerminalRemoteScrollQueue keeps one request in flight and coalesces pending deltas', async () => {
  const sent: TerminalRemoteScrollEvent[] = [];
  const resolvers: Array<() => void> = [];
  const queue = createTerminalRemoteScrollQueue((event) => {
    sent.push(event);
    return new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
  });

  queue.enqueue({ direction: 'up', lines: 3 });
  // First request fires immediately.
  assert.deepEqual(sent, [{ direction: 'up', lines: 3 }]);

  // Rapid swipes arriving while in-flight coalesce into one next batch.
  queue.enqueue({ direction: 'up', lines: 4 });
  queue.enqueue({ direction: 'up', lines: 6 });
  queue.enqueue({ direction: 'down', lines: 2 });
  assert.equal(sent.length, 1);

  resolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(sent, [
    { direction: 'up', lines: 3 },
    { direction: 'up', lines: 8 },
  ]);

  // Opposite deltas that cancel to 0 send nothing further.
  queue.enqueue({ direction: 'up', lines: 3 });
  queue.enqueue({ direction: 'down', lines: 3 });
  resolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 2);

  // Bounded at 50 lines max even on huge bursts.
  queue.enqueue({ direction: 'up', lines: 2 });
  queue.enqueue({ direction: 'up', lines: 40 });
  queue.enqueue({ direction: 'up', lines: 40 });
  resolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent.at(-1), { direction: 'up', lines: 50 });
  resolvers.shift()!();
  queue.dispose();
});

test('createTerminalRemoteScrollQueue silently ignores UNKNOWN_METHOD and UNSUPPORTED_OPERATION', async () => {
  const errors: unknown[] = [];
  let attempts = 0;
  const queue = createTerminalRemoteScrollQueue(
    async () => {
      attempts++;
      const err = new Error('Unknown method: terminal.worker.scroll') as Error & { code?: string };
      err.code = 'UNKNOWN_METHOD';
      throw err;
    },
    { onError: (error) => errors.push(error) },
  );

  queue.enqueue({ direction: 'up', lines: 3 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  queue.enqueue({ direction: 'up', lines: 5 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(attempts, 1);
  assert.equal(errors.length, 0);
  assert.equal(isUnsupportedTerminalScrollError({ code: 'UNSUPPORTED_OPERATION' }), true);
  assert.equal(
    isUnsupportedTerminalScrollError(new Error('Unknown method: terminal.scroll')),
    true,
  );
  assert.equal(isUnsupportedTerminalScrollError(new Error('network timeout')), false);
});

test('createTerminalRemoteScrollQueue ignores late rejections after dispose()', async () => {
  const errors: unknown[] = [];
  let rejectInFlight!: (error: Error) => void;
  const queue = createTerminalRemoteScrollQueue(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectInFlight = reject;
      }),
    { onError: (error) => errors.push(error) },
  );

  queue.enqueue({ direction: 'up', lines: 3 });
  queue.dispose();
  rejectInFlight(new Error('late rejection from retired pane'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(errors.length, 0);
});

test('sendTerminalScrollRequest dispatches TERMINAL_WORKER_SCROLL and TERMINAL_SCROLL', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = {
    async request<T = unknown>(
      method: typeof Methods.TERMINAL_WORKER_SCROLL | typeof Methods.TERMINAL_SCROLL,
      params: Record<string, unknown>,
    ): Promise<T> {
      calls.push({ method, params });
      return { scrolled: true } as T;
    },
  };

  const worker: TmuxWorkerRef = { nodeId: 'macwork', session: 'ff-1', target: '%42' };
  await sendTerminalScrollRequest(client, { worker }, { direction: 'up', lines: 6 });

  const slotTarget: SlotAgentTargetParams = { slotId: 'slot-1', role: 'dev', runId: 'run-1' };
  await sendTerminalScrollRequest(client, { slotTarget }, { direction: 'down', lines: 4 });

  assert.deepEqual(calls, [
    {
      method: Methods.TERMINAL_WORKER_SCROLL,
      params: { worker, direction: 'up', lines: 6 },
    },
    {
      method: Methods.TERMINAL_SCROLL,
      params: { slotId: 'slot-1', role: 'dev', runId: 'run-1', direction: 'down', lines: 4 },
    },
  ]);
});
