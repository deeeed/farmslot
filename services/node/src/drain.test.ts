import assert from 'node:assert/strict';
import test from 'node:test';

import { NODE_DRAINING, type RequestFrame } from '@farmslot/protocol';

import { NodeDrain } from './drain.js';

function harness(drain: NodeDrain) {
  const replies: { ok: boolean; code?: string }[] = [];
  const ran: string[] = [];
  const send = (_id: string, ok: boolean, _payload?: unknown, _error?: string, code?: string) =>
    replies.push({ ok, code });
  const handle = (method: string, params?: unknown) =>
    drain.handle(
      { type: 'req', id: method, method, params } satisfies RequestFrame,
      null,
      send,
      null,
      async (f) => {
        ran.push(f.method);
      },
    );
  return { replies, ran, handle };
}

test('only control-priority link commands and non-executions pass a draining node', async () => {
  const drain = new NodeDrain();
  const { replies, ran, handle } = harness(drain);
  await handle('node.drain', { reason: 'unit' });
  for (const method of ['exec', 'task.runtime']) await handle(method);
  await handle('node.link.command', { command: {}, priority: 'interactive' });
  await handle('node.link.command', { command: {}, priority: 'control' });
  await handle('native.session', {});
  await handle('node.link.ack', {});
  assert.deepEqual(ran, ['node.link.command', 'native.session', 'node.link.ack']);
  assert.deepEqual(
    replies.slice(1).map((reply) => reply.code),
    [NODE_DRAINING, NODE_DRAINING, NODE_DRAINING],
  );
  assert.equal(drain.status().drained, true);
});

test('a drain past its TTL admits executions again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const drain = new NodeDrain();
  const { ran, handle } = harness(drain);
  drain.begin({ ttlSec: 20 });
  await handle('exec');
  assert.deepEqual(ran, []);
  t.mock.timers.tick(19_999);
  assert.equal(drain.status().draining, true);
  t.mock.timers.tick(1);
  assert.equal(drain.status().draining, false);
  await handle('exec');
  assert.deepEqual(ran, ['exec']);
});
