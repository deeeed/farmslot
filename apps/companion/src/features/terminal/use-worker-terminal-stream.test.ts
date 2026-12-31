import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type TmuxWorkerRef } from '@farmslot/protocol';

import { mountHook } from '../../hooks/hook-harness.fixtures';

import type { WorkerTerminalStreamEvents } from './use-worker-terminal-stream';

const SUBSCRIBE = Methods.TERMINAL_WORKER_SUBSCRIBE;
const UNSUBSCRIBE = Methods.TERMINAL_WORKER_UNSUBSCRIBE;
const worker: TmuxWorkerRef = { nodeId: 'mini', session: 'mmt-3', target: 'mmt-3:1.1' };

function mountStream() {
  const sent: string[] = [];
  const replies: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const output: string[] = [];
  const errors: string[] = [];
  let emit: ((payload: unknown) => void) | null = null;
  const client = {
    subscribe(_event: string, callback: (payload: unknown) => void) {
      emit = callback;
      return () => {
        emit = null;
      };
    },
    request(method: string) {
      sent.push(method);
      if (method === UNSUBSCRIBE) return Promise.resolve();
      return new Promise<void>((resolve, reject) => replies.push({ resolve, reject }));
    },
  };
  const events: WorkerTerminalStreamEvents = {
    onData: (data) => output.push(data),
    onLive: () => undefined,
    onError: (error) => errors.push(String(error)),
  };
  const hook = mountHook<[typeof client, boolean, TmuxWorkerRef, WorkerTerminalStreamEvents]>(
    new URL('./use-worker-terminal-stream.ts', import.meta.url),
    'useWorkerTerminalStream',
    { '@farmslot/protocol': { Methods } },
  );
  const repaint = hook.render(client, true, worker, events) as () => void;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const data = (text: string) => emit?.({ worker, data: text });
  const reconnect = () => hook.render({ ...client }, true, worker, events);
  return { sent, replies, output, errors, hook, repaint, reconnect, flush, data };
}

test('an engine change subscribes again without unsubscribing, and keeps the output', async () => {
  const stream = mountStream();
  stream.replies[0].resolve();
  await stream.flush();
  stream.repaint();
  await stream.flush();
  assert.deepEqual(stream.sent, [SUBSCRIBE, SUBSCRIBE]);
  stream.data('still streaming');
  assert.deepEqual(stream.output, ['still streaming']);
  stream.hook.cleanup();
  assert.deepEqual(stream.sent, [SUBSCRIBE, SUBSCRIBE, UNSUBSCRIBE]);
});

test('an engine change during the first subscribe waits for its reply', async () => {
  const stream = mountStream();
  stream.repaint();
  await stream.flush();
  assert.deepEqual(stream.sent, [SUBSCRIBE]);
  stream.replies[0].reject(new Error('slow node'));
  await stream.flush();
  assert.deepEqual(stream.errors, ['Error: slow node']);
  assert.deepEqual(stream.sent, [SUBSCRIBE, SUBSCRIBE]);
  stream.hook.cleanup();
});

test('a screen that closed does not subscribe again', async () => {
  const stream = mountStream();
  stream.repaint();
  stream.hook.cleanup();
  stream.replies[0].resolve();
  await stream.flush();
  stream.repaint();
  await stream.flush();
  assert.deepEqual(stream.sent, [SUBSCRIBE, UNSUBSCRIBE]);
});

test('a late failure of a replaced subscription is not shown on the new one', async () => {
  const stream = mountStream();
  stream.reconnect();
  stream.replies[1].resolve();
  await stream.flush();
  stream.replies[0].reject(new Error('old connection'));
  await stream.flush();
  assert.deepEqual(stream.errors, []);
  stream.hook.cleanup();
});
