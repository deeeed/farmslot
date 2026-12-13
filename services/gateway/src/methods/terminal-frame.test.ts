import assert from 'node:assert/strict';
import test from 'node:test';

import { WebSocket } from 'ws';

import { type EventEmitter, eventFrameText } from '../server/event-frame.js';

import {
  TERMINAL_BUFFER_LIMIT,
  TERMINAL_RESYNC_CLOSE,
  terminalDataPayload,
  withTerminalBackpressure,
} from './terminal-frame.js';

function socket(bufferedAmount: number): WebSocket {
  // ws exposes its accepted-server constructor at runtime but omits it from ClientOptions.
  const ws: WebSocket = Reflect.construct(WebSocket, [null, undefined, {}]);
  Object.defineProperty(ws, 'readyState', { value: WebSocket.OPEN });
  Object.defineProperty(ws, 'bufferedAmount', { value: bufferedAmount });
  return ws;
}

test('terminal data frames match per-viewer serialization and escape each chunk once', (t) => {
  const chunk = 'line "1"\r\n\u001b[32mgreen\u001b[0m\t\\ done';
  const identities = [
    {},
    { slotId: 'slot-1', runId: 'run "a"', role: 'worker' },
    { worker: { nodeId: 'node', session: 's', target: 's:1.0' } },
  ];
  const payloads = identities.map((identity) => terminalDataPayload(identity));
  const stringify = JSON.stringify;
  let chunkSerializations = 0;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof JSON.stringify>) => {
    if (args[0] === chunk) chunkSerializations++;
    return stringify(...args);
  });
  const frames = payloads.map((payload, index) =>
    eventFrameText('terminal.data', payload(chunk, 1_000 + index), index + 1),
  );
  t.mock.restoreAll();
  assert.equal(chunkSerializations, 1, 'one escape of the chunk for every viewer');
  assert.deepEqual(
    frames,
    identities.map((identity, index) =>
      JSON.stringify({
        type: 'event',
        event: 'terminal.data',
        payload: { ...identity, data: chunk, timestamp: 1_000 + index },
        seq: index + 1,
      }),
    ),
  );
});

test('a terminal viewer with too much output unsent is closed for a resync instead of losing output', (t) => {
  const emitted: string[] = [];
  const delivered: Array<() => void> = [];
  const emit: EventEmitter = (event, _payload, sent) => {
    emitted.push(event);
    if (sent) delivered.push(sent);
  };
  const ws = socket(0);
  const close = t.mock.method(ws, 'close', () => undefined);
  const guarded = withTerminalBackpressure(ws, emit);
  const output = { data: 'x'.repeat(TERMINAL_BUFFER_LIMIT) };
  guarded('terminal.data', output);
  delivered.pop()?.();
  guarded('terminal.data', output);
  assert.equal(close.mock.callCount(), 0, 'delivered output frees its share');
  guarded('terminal.data', { data: 'lost?' });
  assert.deepEqual(emitted, ['terminal.data', 'terminal.data'], 'nothing queues past the limit');
  assert.deepEqual(close.mock.calls[0]?.arguments, [
    TERMINAL_RESYNC_CLOSE.code,
    TERMINAL_RESYNC_CLOSE.reason,
  ]);
  guarded('terminal.mode', {});
  assert.equal(emitted.at(-1), 'terminal.mode', 'only output is held back');
});

test('other replies queued on the socket do not close a terminal', (t) => {
  const emitted: string[] = [];
  const busy = socket(TERMINAL_BUFFER_LIMIT * 4);
  t.mock.method(busy, 'close', () => assert.fail('the terminal itself has nothing unsent'));
  withTerminalBackpressure(busy, (event) => emitted.push(event))('terminal.data', { data: 'ok' });
  assert.deepEqual(emitted, ['terminal.data']);
});
