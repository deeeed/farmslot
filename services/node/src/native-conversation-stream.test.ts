import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo, connect } from 'node:net';
import test, { type TestContext } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import type {
  NativeConversationCursor,
  NativeConversationInitial,
  NativeConversationUpdate,
  NativeSessionEvent,
  NativeSessionReadResult,
} from '@farmslot/protocol';

import {
  CONVERSATION_QUEUE_BYTES,
  streamNativeConversation,
} from './native-conversation-stream.js';

const cursor: NativeConversationCursor = {
  hostGeneration: 'host',
  generation: 'generation',
  sessionId: 'session',
  executionNodeId: 'node',
  sequence: 1,
};

/** One committed message of `bytes`, as the native host reports it. */
function page(bytes: number): NativeSessionReadResult {
  const event: NativeSessionEvent = {
    sessionId: 'session',
    generation: 'generation',
    sequence: 1,
    at: '2026-12-12T00:00:00Z',
    type: 'text.delta',
    text: 'x'.repeat(bytes),
  };
  return {
    session: {
      id: 'session',
      generation: 'generation',
      hostPid: 1,
      runner: 'claude',
      nativeSessionId: 'conversation',
      ownerPrincipalId: 'owner',
      executionNodeId: 'node',
      accountContextId: 'ambient',
      cwd: '/work',
      executable: '/bin/claude',
      version: '1',
      mode: 'default',
      accountMode: 'native',
      state: 'running',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [event],
    commands: [],
    pendingRequests: [],
    cursor: 1,
    hasMore: false,
  };
}
const reset = (bytes: number): NativeConversationInitial => ({
  kind: 'reset',
  cursor,
  snapshot: { ...page(bytes), historyBefore: 0, truncated: false },
});
const delta: NativeConversationUpdate = { kind: 'delta', cursor, page: page(1024) };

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
    respond: (value) => socket.send(JSON.stringify({ type: 'res', id, ok: true, payload: value })),
  });
  return { opened, state, deliver: (update: NativeConversationUpdate) => deliver(update) };
}

/** The first `count` frames the gateway reads, as `<chat> <what it got>`. */
function frames(gateway: WebSocket, count: number): Promise<string[]> {
  const received: string[] = [];
  return new Promise((resolve) =>
    gateway.on('message', (raw: Buffer) => {
      const { id, payload } = JSON.parse(raw.toString()) as {
        id?: string;
        payload?: { subscriptionId?: string; kind: string; reason?: string };
      };
      if (!payload) return;
      received.push([id ?? payload.subscriptionId, payload.reason ?? payload.kind].join(' '));
      if (received.length === count) resolve(received);
    }),
  );
}

// A frame that never arrives fails the test at this bound, which also tears the sockets down.
const bounded = { timeout: 4_000 };

// macwork, 2026-12-12: two open chats of about 700 KB each closed the link as fast as it came up.
test('opening several large chats at once keeps the shared node link up', bounded, async (t) => {
  const { tcp, socket, gateway, closed } = await link(t);
  const received = frames(gateway, 4);
  tcp.cork();
  const chats = ['a', 'b', 'c'].map((id) => open(socket, id, reset(800 * 1024)));
  await Promise.all(chats.map((chat) => chat.opened));
  assert.ok(socket.bufferedAmount > 1024 * 1024, 'the pages are queued together');
  chats[0].deliver(delta);
  tcp.uncork();
  assert.deepEqual(await received, ['a reset', 'b reset', 'c reset', 'a delta']);
  assert.deepEqual(closed, []);
  assert.ok(chats.every((chat) => chat.state.active && !chat.state.stopped));
});

test('a chat over its share of the link ends alone', bounded, async (t) => {
  const { tcp, socket, gateway, closed } = await link(t);
  const received = frames(gateway, 4);
  const [busy, sibling] = ['busy', 'sibling'].map((id) => open(socket, id, reset(1024)));
  await Promise.all([busy.opened, sibling.opened]);
  tcp.cork();
  const drained = new Promise<void>((resolve) =>
    socket.send(JSON.stringify({ pad: 'x'.repeat(CONVERSATION_QUEUE_BYTES) }), () => resolve()),
  );
  busy.deliver(delta);
  assert.equal(busy.state.stopped, true);
  const late = open(socket, 'late', reset(1024));
  await assert.rejects(late.opened, { code: 'NATIVE_SOURCE_UNAVAILABLE' });
  assert.equal(late.state.active, false);
  assert.equal(late.state.stopped, true);
  tcp.uncork();
  await drained;
  sibling.deliver(delta);
  assert.deepEqual(await received, [
    'busy reset',
    'sibling reset',
    'busy resync-required',
    'sibling delta',
  ]);
  assert.equal(sibling.state.stopped, false);
  assert.deepEqual(closed, []);
});
