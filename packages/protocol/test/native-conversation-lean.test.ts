import assert from 'node:assert/strict';
import test from 'node:test';

import { createNativeConversationCache } from '../src/client-cache/native-conversation.js';
import type { ResourceCacheConnection } from '../src/client-cache/types.js';
import type { NativeCommandReceipt } from '../src/rpc/native-command-receipt.js';
import {
  type NativeConversationDeltaPage,
  type NativeConversationLeanDelta,
  NativeConversationLeanReader,
  NativeConversationLeanWriter,
  type NativeConversationUpdate,
  type NativeConversationWirePayload,
  type NativeSessionEvent,
  type NativeSessionReadResult,
  type NativeSessionSubscribeParams,
  type NativeSessionSubscribeResult,
} from '../src/rpc/native-session.js';

const cursor = {
  sessionId: 'session',
  executionNodeId: 'mini',
  hostGeneration: 'host',
  generation: 'process',
  sequence: 0,
};
const event = (sequence: number, extra: Partial<NativeSessionEvent> = {}): NativeSessionEvent => ({
  sessionId: 'session',
  generation: 'process',
  sequence,
  at: '2026-12-29T00:00:00Z',
  type: 'text.delta',
  commandId: 'command',
  turnId: 'turn',
  text: `t${sequence}`,
  ...extra,
});
const receipt = (
  commandId: string,
  state: NativeCommandReceipt['state'] = 'completed',
): NativeCommandReceipt => ({
  generation: 'process',
  commandId,
  state,
  submitted: true,
  accepted: true,
});
const delta = (
  sequence: number,
  page: Partial<NativeConversationDeltaPage> = {},
): NativeConversationUpdate => ({
  kind: 'delta',
  cursor: { ...cursor, sequence },
  page: { cursor: sequence, events: [event(sequence)], ...page },
});
const page = {
  session: {
    id: 'session',
    generation: 'process',
    hostPid: 1,
    runner: 'pi',
    nativeSessionId: 'conversation',
    ownerPrincipalId: 'farm',
    executionNodeId: 'mini',
    accountContextId: 'ambient',
    cwd: '/work',
    executable: '/bin/pi',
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
  events: [],
  commands: [],
  pendingRequests: [],
  cursor: 0,
  hasMore: false,
} satisfies NativeSessionReadResult;
/** One subscription over a real JSON wire, opened by a replay that holds `commands`. */
function link(commands: NativeCommandReceipt[] = []) {
  const [writer, reader] = [new NativeConversationLeanWriter(), new NativeConversationLeanReader()];
  const send = (update: NativeConversationUpdate) => {
    const frame = JSON.parse(JSON.stringify(writer.write(update)));
    assert.deepEqual(reader.read(frame), JSON.parse(JSON.stringify(update)));
    return frame as NativeConversationLeanDelta;
  };
  send({
    kind: 'replay',
    cursor,
    page: { ...page, commands },
  });
  return send;
}

test('ids shared by the events of a delta are sent once', () => {
  const frame = link()(delta(3, { events: [event(1), event(2), event(3)] }));
  assert.deepEqual([frame.kind, frame.commandId, frame.turnId], ['lean-delta', 'command', 'turn']);
  assert.deepEqual(Object.keys(frame.page.events[0]!), ['sequence', 'at', 'type', 'text']);
});

test('an event with other ids, or with none, keeps what it had', () => {
  const none = { commandId: undefined, turnId: undefined };
  link()(
    delta(5, {
      events: [
        event(1, none),
        event(2),
        event(3, { commandId: 'other', turnId: undefined }),
        event(4, { generation: 'earlier' }),
        event(5, none),
      ],
    }),
  );
  link()(delta(1, { events: [event(1, none)] }));
  link()(delta(1, { events: [] }));
});

test('only the receipts that changed are sent', () => {
  const held = ['a', 'b', 'c'].map((id) => receipt(id));
  const send = link(held);
  const added = [...held, receipt('d', 'pending')];
  assert.deepEqual(send(delta(1, { commands: added })).page.receipts, { changed: [added[3]] });
  assert.equal(send(delta(2)).page.receipts, undefined);

  const settled = [...held.slice(1), receipt('d')];
  const { page } = send(delta(3, { commands: settled }));
  assert.deepEqual(page.receipts, { changed: [settled[2]], removed: ['a'] });
  assert.equal(page.commands, undefined);
  assert.deepEqual(send(delta(4, { commands: [] })).page.commands, [], 'smaller than removals');
});

test('receipts that changes cannot rebuild are sent whole', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => receipt(id)) as [
    NativeCommandReceipt,
    NativeCommandReceipt,
    NativeCommandReceipt,
  ];
  for (const next of [
    [b, a, c],
    [a, receipt('new'), b, c],
    [a, b, c, { ...a, generation: 'earlier' }],
  ])
    assert.deepEqual(link([a, b, c])(delta(1, { commands: next })).page.commands, next);
});

test('the shared cache asks a capable gateway for lean deltas, and only that one', async () => {
  const reply = {
    kind: 'reset',
    cursor: { ...cursor },
    subscriptionId: 'live',
    snapshot: {
      ...page,
      commands: [receipt('command', 'accepted'), receipt('earlier')],
      historyBefore: 0,
      truncated: false,
    },
  } satisfies NativeSessionSubscribeResult;
  for (const leanConversationDeltas of [1, undefined] as const) {
    const asked: NativeSessionSubscribeParams[] = [];
    let deliver: (frame: NativeConversationWirePayload) => void = () => undefined;
    const connection: ResourceCacheConnection = {
      id: 1,
      connected: true,
      authMode: 'token',
      scope: { gatewayUrl: 'ws://test' },
      capabilities: {
        conversationStreaming: 1,
        ...(leanConversationDeltas ? { leanConversationDeltas } : {}),
        httpBearerAuth: true,
        voiceInstructionFormatting: true,
      },
    };
    const cache = createNativeConversationCache(
      {
        subscribe: async (params) => {
          asked.push(params);
          return reply;
        },
        unsubscribe: async () => undefined,
        onDelta: (listener) => {
          deliver = listener;
          return () => undefined;
        },
      },
      { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
      () => connection,
    );
    const target = { sessionId: 'session', executionNodeId: 'mini' };
    const stop = cache.api.observe(target, () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(asked, [
      { ...target, ...(leanConversationDeltas ? { leanDeltas: true } : {}) },
    ]);
    if (leanConversationDeltas) {
      const writer = new NativeConversationLeanWriter();
      writer.write(reply);
      const settled = [receipt('command'), receipt('earlier')];
      deliver({ ...writer.write(delta(1, { commands: settled })), subscriptionId: 'live' });
      const { data } = cache.api.read(target);
      assert.deepEqual([data?.events, data?.commands], [[event(1)], settled]);
    }
    stop();
    await cache.dispose(false);
  }
});
