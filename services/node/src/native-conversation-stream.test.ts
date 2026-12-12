import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo, connect } from 'node:net';
import test, { type TestContext } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import {
  type NativeConversationCursor,
  type NativeConversationInitial,
  type NativeConversationUpdate,
  NODE_LINK_LIMITS,
} from '@farmslot/protocol';

import { streamNativeConversation } from './native-conversation-stream.js';

const cursor: NativeConversationCursor = {
  hostGeneration: 'host',
  generation: 'generation',
  sessionId: 'session',
  executionNodeId: 'node',
  sequence: 1,
};

/** A terminal update padded to `bytes`: the stream forwards updates without reading them. */
const page = (bytes: number): NativeConversationInitial => ({
  kind: 'terminal',
  reason: 'source-unavailable',
  ...{ cursor, pad: 'x'.repeat(bytes) },
});

/**
 * The node's end of one real gateway link, and what the gateway receives on it. Corking `tcp`
 * stands in for a slow network: loopback would take megabytes at once, so nothing would queue.
 */
async function link(t: TestContext) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const accepted = once(server, 'connection');
  const tcp = connect(port, '127.0.0.1');
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { createConnection: () => tcp });
  t.after(() => socket.terminate());
  const [gateway] = (await accepted) as [WebSocket];
  if (socket.readyState !== WebSocket.OPEN) await once(socket, 'open');
  const closed: number[] = [];
  socket.on('close', (code) => closed.push(code));
  return { tcp, socket, gateway, closed };
}

function open(socket: WebSocket, id: string, initial: NativeConversationInitial) {
  let deliver!: (update: NativeConversationUpdate) => void;
  const state = { active: false, stopped: false };
  const opened = streamNativeConversation({
    id,
    socket,
    current: () => true,
    source: {
      subscribe: async (next) => {
        deliver = next;
        return { initial, activate: () => (state.active = true) };
      },
      unsubscribe: () => (state.stopped = true),
    },
    respond: (value) => socket.send(JSON.stringify({ type: 'res', id, payload: value })),
  });
  return { opened, state, deliver: (update: NativeConversationUpdate) => deliver(update) };
}

// macwork, 2026-12-12: two open chats of about 700 KB each closed the link as fast as it came up.
test('opening several large chats at once keeps the shared node link up', async (t) => {
  const { tcp, socket, gateway, closed } = await link(t);
  const received: string[] = [];
  const all = new Promise<void>((resolve) =>
    gateway.on('message', (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as { id?: string; event?: string };
      received.push(frame.id ?? frame.event ?? '');
      if (received.length === 4) resolve();
    }),
  );
  tcp.cork();
  const chats = ['a', 'b', 'c'].map((id) => open(socket, id, page(900 * 1024)));
  await Promise.all(chats.map((chat) => chat.opened));
  assert.ok(socket.bufferedAmount > 1024 * 1024, 'the pages are queued together');
  chats[0].deliver(page(1024));
  tcp.uncork();
  await Promise.race([all, once(socket, 'close')]);
  assert.deepEqual(closed, []);
  assert.deepEqual(received, ['a', 'b', 'c', 'node.native.conversation']);
  assert.ok(chats.every((chat) => chat.state.active && !chat.state.stopped));
});

test('a stream over the link budget ends alone', async (t) => {
  const { tcp, socket, gateway, closed } = await link(t);
  const reasons: string[] = [];
  gateway.on('message', (raw: Buffer) => {
    const frame = JSON.parse(raw.toString()) as {
      event?: string;
      payload?: { subscriptionId: string; reason: string };
    };
    if (frame.event) reasons.push(`${frame.payload?.subscriptionId} ${frame.payload?.reason}`);
  });
  const chat = open(socket, 'chat', page(1024));
  await chat.opened;
  tcp.cork();
  socket.send('"' + 'x'.repeat(NODE_LINK_LIMITS.queuedBytes) + '"');
  chat.deliver(page(1024));
  assert.equal(chat.state.stopped, true);
  const late = open(socket, 'late', page(1024));
  await assert.rejects(late.opened, { code: 'NATIVE_SOURCE_UNAVAILABLE' });
  assert.equal(late.state.active, false);
  tcp.uncork();
  const flushed = once(gateway, 'pong');
  gateway.ping();
  await flushed;
  assert.deepEqual(reasons, ['chat resync-required']);
  assert.deepEqual(closed, []);
});
