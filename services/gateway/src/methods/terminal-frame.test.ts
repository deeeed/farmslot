import assert from 'node:assert/strict';
import test from 'node:test';

import { type EventEmitter, eventFrameText, SerializedPayload } from '../server/event-frame.js';

import {
  TERMINAL_BUFFER_LIMIT,
  TERMINAL_RESYNC_MARK,
  terminalDataPayload,
  withTerminalBackpressure,
} from './terminal-frame.js';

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

/** One viewer's emitter, with the socket's sending under the test's control. */
function viewer(repaint: () => boolean) {
  const sent: Array<{ event: string; payload: { data?: string; slotId?: string } }> = [];
  const queued: Array<() => void> = [];
  const emit: EventEmitter = (event, payload, done) => {
    sent.push({
      event,
      payload: payload instanceof SerializedPayload ? JSON.parse(payload.json) : payload,
    });
    if (done) queued.push(done);
  };
  return { sent, queued, output: withTerminalBackpressure(emit, repaint) };
}

test('a terminal viewer that falls behind skips to a repaint once it has caught up', () => {
  let repaints = 0;
  const { sent, queued, output } = viewer(() => {
    repaints++;
    return true;
  });
  const part = 'x'.repeat(TERMINAL_BUFFER_LIMIT * 0.4);
  for (const data of [part, part, part]) output('terminal.data', { slotId: 's', data });
  output('terminal.data', { slotId: 's', data: 'skipped' });
  output('terminal.mode', {});
  assert.equal(sent.at(-1)?.event, 'terminal.mode', 'only output is held back');
  queued.shift()?.();
  output('terminal.data', { slotId: 's', data: 'skipped too' });
  queued.shift()?.();
  assert.equal(repaints, 0, 'two fifths of the limit are still unsent');
  queued.shift()?.();
  assert.equal(repaints, 1);
  assert.deepEqual(sent.at(-1)?.payload, { slotId: 's', data: TERMINAL_RESYNC_MARK });
  output('terminal.data', { slotId: 's', data: 'the repaint' });
  assert.equal(sent.at(-1)?.payload.data, 'the repaint');
  assert.ok(!sent.some(({ payload }) => payload.data?.startsWith('skipped')));
});

test('a polled terminal that falls behind gets the last whole screen', () => {
  const { sent, queued, output } = viewer(() => false);
  output('terminal.data', { data: 'x'.repeat(TERMINAL_BUFFER_LIMIT) });
  output('terminal.data', { data: 'screen 1' });
  output('terminal.data', { data: 'screen 2' });
  queued.shift()?.();
  assert.deepEqual(
    sent.slice(1).map(({ payload }) => payload.data),
    [TERMINAL_RESYNC_MARK, 'screen 2'],
  );
});
