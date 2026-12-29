import assert from 'node:assert/strict';
import test from 'node:test';

import { createGatewayResourceCache } from '../src/client-cache/cache.js';
import { ResourceCacheConformanceTransport } from '../src/client-cache/conformance.js';
import {
  createNativeConversationCache,
  MAX_TOOL_OUTPUT_DELTA_BYTES,
  type NativeConversationState,
  nativeConversationStorageId,
  reduceNativeConversation,
} from '../src/client-cache/native-conversation.js';
import {
  carryInlineHistoryState,
  mergePrependedConversationEvents,
} from '../src/client-cache/native-conversation-window.js';
import {
  nativeHistoryCanAct,
  nativeHistoryQuery,
  nativeHistoryStorageId,
} from '../src/client-cache/native-history.js';
import { createMemoryResourceStore } from '../src/client-cache/store.js';
import type { ResourceCacheConnection } from '../src/client-cache/types.js';
import { CopilotConversationAlertTracker } from '../src/copilot-notification-tracker.js';
import { type InteractiveCardReceipt, parseInteractiveCards } from '../src/interactive-cards.js';
import {
  NATIVE_CONVERSATION_LIMITS,
  type NativeConversationUpdate,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionReadResult,
  type NativeSessionSubscribeParams,
} from '../src/rpc/native-session.js';

const target = { sessionId: 'session', executionNodeId: 'mini' };
const cursor = { ...target, hostGeneration: 'host', generation: 'process', sequence: 0 };
const page: NativeSessionReadResult = {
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
};
const initial: NativeConversationUpdate = {
  kind: 'reset',
  cursor,
  snapshot: { ...page, historyBefore: 0, truncated: false },
};
function delta(
  sequence: number,
  text = 'text',
): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> {
  return {
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      cursor: sequence,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence,
          at: '2026-11-07T00:00:00Z',
          type: 'text.delta',
          text,
          commandId: 'command',
        },
      ],
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

test('shared reduction appends text, ignores duplicates and rejects gaps or generation/lease splices', () => {
  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(snapshot, delta(1, 'hello'));
  snapshot = reduceNativeConversation(snapshot, delta(2, ' world'));
  assert.equal(snapshot.events.length, 1);
  assert.equal(snapshot.events[0].text, 'hello world');
  assert.deepEqual(reduceNativeConversation(snapshot, delta(2, ' world')), snapshot);
  assert.throws(() => reduceNativeConversation(snapshot, delta(4)), /gap/);
  assert.throws(
    () =>
      reduceNativeConversation(snapshot, {
        ...delta(3),
        cursor: { ...cursor, sequence: 3, generation: 'successor' },
      }),
    /source changed/,
  );
  assert.throws(
    () =>
      reduceNativeConversation(snapshot, {
        ...delta(3),
        cursor: {
          ...cursor,
          sequence: 3,
          worker: {
            runId: 'run',
            contextId: 'review',
            generation: 'process',
            leaseId: 'new-lease',
          },
        },
      }),
    /source changed/,
  );
});

test('tool interleaving, request metadata and completion do not duplicate assistant text', () => {
  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(snapshot, delta(1, 'before'));
  const tool = {
    ...delta(2),
    page: {
      ...delta(2).page,
      events: [
        {
          ...delta(2).page.events[0],
          type: 'tool.started' as const,
          text: undefined,
          nativeId: 'tool',
        },
      ],
    },
  };
  snapshot = reduceNativeConversation(snapshot, tool);
  snapshot = reduceNativeConversation(snapshot, delta(3, 'after'));
  const completion = {
    ...delta(4),
    page: {
      cursor: 4,
      session: { ...page.session, state: 'idle' as const },
      commands: [
        {
          commandId: 'command',
          generation: 'process',
          submitted: true,
          accepted: true,
          state: 'completed' as const,
        },
      ],
      pendingRequests: [],
      events: [{ ...delta(4).page.events[0], type: 'turn.completed' as const, text: undefined }],
    },
  };
  snapshot = reduceNativeConversation(snapshot, completion);
  assert.equal(snapshot.session.state, 'idle');
  assert.deepEqual(
    snapshot.events.filter((event) => event.type === 'text.delta').map((event) => event.text),
    ['before', 'after'],
  );
  assert.equal(snapshot.commands[0].state, 'completed');
});

test('bounded active text retains the prefix and exposes its original journal continuation', () => {
  let snapshot = reduceNativeConversation(undefined, initial);
  for (let i = 1; i <= 30; i++)
    snapshot = reduceNativeConversation(snapshot, delta(i, `${i}:` + 'x'.repeat(60_000)));
  assert.ok(snapshot.events[0].text?.startsWith('1:'));
  assert.ok(snapshot.retainedBytes <= 832 * 1024);
  assert.ok(snapshot.omissions?.length);
  assert.equal(snapshot.omissions?.[0].through, 30);
  assert.ok(snapshot.streamCursor);
  const reset = {
    ...initial,
    kind: 'reset' as const,
    cursor: snapshot.streamCursor,
    snapshot: { ...snapshot, events: [{ ...snapshot.events[0], text: 'durable prefix' }] },
  };
  snapshot = reduceNativeConversation(snapshot, reset);
  assert.equal(snapshot.events[0].text, 'durable prefix');
  assert.equal(snapshot.cursor, 30);
});

test("a reconnect's reset keeps the events already shown as the same objects", () => {
  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(snapshot, delta(1, 'hello'));
  const shown = snapshot.events[0];
  const before = snapshot;
  const streamCursor = before.streamCursor;
  assert.ok(shown && streamCursor);
  const reset = (events: NativeSessionEvent[], hostGeneration = streamCursor.hostGeneration) => ({
    ...initial,
    kind: 'reset' as const,
    cursor: { ...streamCursor, hostGeneration },
    snapshot: { ...before, events },
  });

  const replayed = reduceNativeConversation(snapshot, reset([{ ...shown }]));
  assert.equal(replayed.events[0], shown);

  const changed = reduceNativeConversation(snapshot, reset([{ ...shown, text: 'hello again' }]));
  assert.notEqual(changed.events[0], shown);
  assert.equal(changed.events[0]?.text, 'hello again');

  // Another host's history is a new source: nothing carries over.
  const restarted = reduceNativeConversation(snapshot, reset([{ ...shown }], 'other-host'));
  assert.notEqual(restarted.events[0], shown);
});

test('streaming text and thinking deltas evict older history before recording mid-message omissions', () => {
  const maxBytes = NATIVE_CONVERSATION_LIMITS.projectionBytes;
  const turnEvent = (
    sequence: number,
    commandId: string,
    type: 'text.delta' | 'thinking.delta' | 'turn.completed',
    text?: string,
  ): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> => ({
    ...delta(sequence, text),
    page: {
      cursor: sequence,
      events: [{ ...delta(sequence, text).page.events[0], commandId, type, text }],
    },
  });

  let snapshot = reduceNativeConversation(undefined, initial);
  let seq = 0;
  for (let turn = 1; turn <= 8; turn++) {
    snapshot = reduceNativeConversation(
      snapshot,
      turnEvent(++seq, `turn-${turn}`, 'text.delta', 'h'.repeat(100_000)),
    );
  }
  assert.equal(snapshot.historyBefore, 0);
  assert.ok(snapshot.retainedBytes > maxBytes - 60_000);

  const thinkA = 't'.repeat(30_000);
  const thinkB = 'u'.repeat(40_000);
  const textA = 'a'.repeat(60_000);
  const textB = 'b'.repeat(60_000);
  const cardBlock = '\n```farmslot-card\n{"kind":"summary","status":"ok"}\n```';

  snapshot = reduceNativeConversation(
    snapshot,
    turnEvent(++seq, 'turn-new', 'thinking.delta', thinkA),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    turnEvent(++seq, 'turn-new', 'thinking.delta', thinkB),
  );
  snapshot = reduceNativeConversation(snapshot, turnEvent(++seq, 'turn-new', 'text.delta', textA));
  snapshot = reduceNativeConversation(snapshot, turnEvent(++seq, 'turn-new', 'text.delta', textB));
  snapshot = reduceNativeConversation(
    snapshot,
    turnEvent(++seq, 'turn-new', 'text.delta', cardBlock),
  );
  snapshot = reduceNativeConversation(snapshot, turnEvent(++seq, 'turn-new', 'turn.completed'));

  assert.ok(snapshot.historyBefore > 0);
  assert.equal(snapshot.omissions?.length ?? 0, 0);
  assert.ok(snapshot.retainedBytes <= maxBytes);
  const thinkingEvent = snapshot.events.find(
    (event) => event.commandId === 'turn-new' && event.type === 'thinking.delta',
  );
  const assistantEvent = snapshot.events.find(
    (event) => event.commandId === 'turn-new' && event.type === 'text.delta',
  );
  assert.equal(thinkingEvent?.text, thinkA + thinkB);
  assert.equal(assistantEvent?.text, textA + textB + cardBlock);
  assert.ok(assistantEvent?.text?.endsWith('\n```'));
});

test('two views share one logical subscription, initial-before-live, pause and reconnect never send commands', async () => {
  let connected: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let listener: ((payload: NativeSessionDeltaPayload) => void) | undefined;
  const subscriptions: NativeSessionSubscribeParams[] = [];
  const stopped: string[] = [];
  const saved: NativeConversationState['data'][] = [];
  const controller = createNativeConversationCache(
    {
      async subscribe(params) {
        subscriptions.push(params);
        listener?.(delta(1, 'arrived before the promise continuation'));
        return { ...initial, subscriptionId: 'subscription' };
      },
      async unsubscribe(id) {
        stopped.push(id);
      },
      onDelta(callback) {
        listener = callback;
        return () => {
          listener = undefined;
        };
      },
    },
    {
      load: async () => undefined,
      save: async (_target, snapshot) => {
        saved.push(snapshot);
      },
      forget: async () => undefined,
    },
    () => connected,
  );
  const states: NativeConversationState[] = [];
  const first = controller.api.observe(target, (state) => states.push(state));
  const second = controller.api.observe(target, () => undefined);
  await settle();
  assert.equal(subscriptions.length, 1);
  assert.equal(states.at(-1)?.data?.events[0].text, 'arrived before the promise continuation');
  first();
  assert.deepEqual(stopped, []);
  connected = { ...connected, connected: false };
  controller.connectionChanged(false);
  await settle();
  assert.deepEqual(stopped, [], 'a dropped connection took its subscription with it');
  assert.equal(controller.api.read(target).status, 'stale');
  assert.equal(controller.api.read(target).error, undefined);
  assert.equal(controller.api.read(target).data?.cursor, 1);
  connected = { ...connected, id: 2, connected: true };
  controller.connectionChanged(false);
  await settle();
  assert.equal(subscriptions.length, 2);
  assert.equal(subscriptions[1].after?.sequence, 1);
  second();
  await settle();
  assert.equal(stopped.length, 1);
  assert.ok(saved.length);
  controller.dispose(false);
});

test('access withdrawal evicts the held conversation; a late initial reply is unsubscribed', async () => {
  const connected: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let release!: (result: typeof initial & { subscriptionId: string }) => void;
  const result = new Promise<typeof initial & { subscriptionId: string }>((resolve) => {
    release = resolve;
  });
  let stops = 0;
  const controller = createNativeConversationCache(
    {
      subscribe: async () => result,
      unsubscribe: async () => {
        stops++;
      },
      onDelta: () => () => undefined,
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connected,
  );
  const stop = controller.api.observe(target, () => undefined);
  await settle();
  stop();
  release({ ...initial, subscriptionId: 'late' });
  await settle();
  assert.equal(stops, 1);
  controller.connectionChanged(true);
  assert.equal(controller.api.read(target).data, undefined);
  controller.dispose(true);
});

test('last detach withdraws action authority before an asynchronous reopen', async () => {
  const connected: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let opens = 0;
  let release!: (result: typeof initial & { subscriptionId: string }) => void;
  const pending = new Promise<typeof initial & { subscriptionId: string }>((resolve) => {
    release = resolve;
  });
  const controller = createNativeConversationCache(
    {
      subscribe: async () => (++opens === 1 ? { ...initial, subscriptionId: 'first' } : pending),
      unsubscribe: async () => undefined,
      onDelta: () => () => undefined,
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connected,
  );
  const stop = controller.api.observe(target, () => undefined);
  await settle();
  assert.equal(controller.api.read(target).status, 'ready');
  stop();
  assert.equal(controller.api.read(target).status, 'stale');
  assert.equal(controller.api.read(target).conversation, undefined);
  const second = controller.api.observe(target, () => undefined);
  assert.equal(controller.api.read(target).status, 'stale');
  await settle();
  release({ ...initial, subscriptionId: 'second' });
  await settle();
  assert.equal(controller.api.read(target).status, 'ready');
  second();
  await controller.dispose(false);
});

test('an old unsubscribe refusal cannot evict a replacement subscription', async () => {
  const connected: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let reject!: (error: Error) => void;
  const retired = new Promise<void>((_resolve, decline) => {
    reject = decline;
  });
  let opens = 0;
  const controller = createNativeConversationCache(
    {
      subscribe: async () => ({ ...initial, subscriptionId: `id-${++opens}` }),
      unsubscribe: async (id) => (id === 'id-1' ? retired : undefined),
      onDelta: () => () => undefined,
    },
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => {
        throw new Error('Replacement must not be evicted');
      },
    },
    () => connected,
  );
  const first = controller.api.observe(target, () => undefined);
  await settle();
  first();
  const second = controller.api.observe(target, () => undefined);
  await settle();
  reject(Object.assign(new Error('old credential refused'), { code: 'AUTH_FORBIDDEN' }));
  await settle();
  assert.equal(controller.api.read(target).status, 'ready');
  assert.ok(controller.api.read(target).data);
  second();
  await controller.dispose(false);
});

test('every in-flight open recovers after their shared early-frame inbox overflows', async () => {
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let receive!: (payload: NativeSessionDeltaPayload) => void;
  const held: Array<() => void> = [];
  let opens = 0;
  const controller = createNativeConversationCache(
    {
      async subscribe(params) {
        const index = ++opens;
        const result = {
          ...initial,
          subscriptionId: `s${index}`,
          cursor: { ...cursor, sessionId: params.sessionId },
          snapshot: { ...initial.snapshot, session: { ...page.session, id: params.sessionId } },
        };
        if (index <= 2)
          return new Promise<typeof result>((resolve) => {
            held.push(() => resolve(result));
          });
        return result;
      },
      unsubscribe: async () => undefined,
      onDelta(listener) {
        receive = listener;
        return () => undefined;
      },
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connection,
  );
  const other = { ...target, sessionId: 'other' };
  const a = controller.api.observe(target, () => undefined);
  const b = controller.api.observe(other, () => undefined);
  await settle();
  assert.equal(held.length, 2);
  receive({ ...delta(1, 'x'.repeat(600_000)), subscriptionId: 's1' });
  receive({ ...delta(1, 'y'.repeat(600_000)), subscriptionId: 's2' });
  held.forEach((release) => release());
  await settle();
  assert.equal(opens, 4, 'Both affected views require a fresh bounded reset');
  assert.equal(controller.api.read(target).status, 'ready');
  assert.equal(controller.api.read(other).status, 'ready');
  a();
  b();
  await controller.dispose(false);
});

test('cache disposal persists the final streamed text before closing storage', async () => {
  const base = new ResourceCacheConformanceTransport({
    gatewayUrl: 'ws://test',
    principalId: 'reader',
    principalGeneration: 0,
  });
  base.setConnection({
    id: 1,
    connected: true,
    capabilities: { ...base.connection.capabilities!, conversationStreaming: 1 },
  });
  let receive!: (payload: NativeSessionDeltaPayload) => void;
  const transport = Object.assign(base, {
    conversations: {
      subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
      unsubscribe: async () => undefined,
      onDelta(listener: (payload: NativeSessionDeltaPayload) => void) {
        receive = listener;
        return () => undefined;
      },
    },
  });
  const store = createMemoryResourceStore();
  const savedStore = createMemoryResourceStore();
  const close = store.close.bind(store);
  store.close = async () => {
    for (const row of await store.listQueries()) {
      const saved = await store.getQuery(row.id);
      if (saved) await savedStore.putQuery(saved);
    }
    await close();
  };
  const cache = createGatewayResourceCache({ transport, store });
  cache.conversations!.observe(target, () => undefined);
  await settle();
  receive(delta(1, 'last committed text'));
  await cache.dispose('network');
  const saved = await savedStore.getQuery<{ cursor: number; events: Array<{ text?: string }> }>(
    nativeConversationStorageId(target),
  );
  assert.equal(saved?.data.cursor, 1);
  assert.equal(saved?.data.events[0].text, 'last committed text');
});

test('an old native offline history stays visible but cannot invent live authority or a host cursor', async () => {
  const scope = { gatewayUrl: 'ws://test', principalId: 'reader', principalGeneration: 0 };
  const transport = new ResourceCacheConformanceTransport(scope);
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority: transport.connection.authority! });
  const saved = {
    ...page,
    cursor: 1,
    events: delta(1, 'saved before the upgrade').page.events,
    historyRead: { projection: 5, pageReadCount: 1, pageAfters: [0] },
  };
  await store.putQuery({
    id: nativeHistoryStorageId(nativeHistoryQuery(target, 'reader')),
    data: saved,
    bytes: JSON.stringify(saved).length,
    observedAt: Date.now(),
  });
  const cache = createGatewayResourceCache({ transport, store });
  const stop = cache.conversations!.observe(target, () => undefined);
  await settle();
  const state = cache.conversations!.read(target);
  assert.equal(state.data?.events[0].text, 'saved before the upgrade');
  assert.equal(state.data?.streamCursor, undefined);
  assert.equal(state.status, 'stale');
  assert.equal(nativeHistoryCanAct(state, state.data, false), false);
  assert.equal(transport.requestCount, 0);
  stop();
  await cache.dispose('network');
});

test('a host transport loss resumes reads once, then a metadata recovery rearms a failed source', async () => {
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let receive!: (payload: NativeSessionDeltaPayload) => void;
  let opens = 0;
  let available = true;
  const controller = createNativeConversationCache(
    {
      subscribe: async () => {
        opens++;
        if (!available) throw new Error('Host unavailable');
        return { ...initial, subscriptionId: `source-${opens}` };
      },
      unsubscribe: async () => undefined,
      onDelta(listener) {
        receive = listener;
        return () => undefined;
      },
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connection,
  );
  const stop = controller.api.observe(target, () => undefined);
  await settle();
  available = false;
  receive({ kind: 'terminal', reason: 'source-unavailable', subscriptionId: 'source-1' });
  await settle();
  assert.equal(opens, 2, 'A live transport loss gets one immediate passive recovery attempt');
  assert.equal(controller.api.read(target).status, 'stale');
  available = true;
  controller.resourcesChanged({
    version: 1,
    epoch: 'scope',
    changes: [
      {
        key: { family: 'native-session', nodeId: 'mini', ownerId: 'reader', sessionId: 'session' },
        kind: 'updated',
        revision: 1,
      },
    ],
  });
  await settle();
  assert.equal(opens, 3);
  assert.equal(controller.api.read(target).status, 'ready');
  stop();
  await controller.dispose(false);
});

test('stream paint metrics measure committed text and cancel work when the last viewer leaves', async () => {
  const { PerformanceRecorder } = await import('../src/performance/recorder.js');
  let clock = 0;
  const metrics = new PerformanceRecorder('command-center', { clock: () => clock });
  const paints = new Set<() => void>();
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://paint-test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let receive!: (payload: NativeSessionDeltaPayload) => void;
  const controller = createNativeConversationCache(
    {
      subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
      unsubscribe: async () => undefined,
      onDelta(listener) {
        receive = listener;
        return () => undefined;
      },
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connection,
    {
      performance: metrics,
      deltaNotifyCoalesceMs: 0,
      afterPaint(paint) {
        paints.add(paint);
        return () => {
          paints.delete(paint);
        };
      },
    },
  );
  const stop = controller.api.observe(target, () => undefined);
  await settle();
  clock = 0.016;
  for (const paint of [...paints]) {
    paints.delete(paint);
    paint();
  }
  receive({ ...delta(1, 'first committed text'), subscriptionId: 'subscription' });
  clock = 0.032;
  for (const paint of [...paints]) {
    paints.delete(paint);
    paint();
  }
  const text = metrics
    .snapshot()
    .histograms.find((row) => row.name === 'farmslot_native_text_render_seconds');
  assert.equal(text?.count, 1);
  assert.equal(text?.max, 0.016);
  receive({ ...delta(2, 'next text'), subscriptionId: 'subscription' });
  assert.equal(paints.size, 1);
  stop();
  assert.equal(paints.size, 0, 'No scheduled stream paint survives its final viewer');
  await controller.dispose(false);
});

test('a delayed disk hydration cannot restore content after a live access refusal', async () => {
  let resolveLoad!: (value: ReturnType<typeof reduceNativeConversation>) => void;
  let forgets = 0;
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://denied-test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  const controller = createNativeConversationCache(
    {
      subscribe: async () => {
        throw Object.assign(new Error('Access withdrawn'), { code: 'AUTH_FORBIDDEN' });
      },
      unsubscribe: async () => undefined,
      onDelta: () => () => undefined,
    },
    {
      load: () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      save: async () => undefined,
      forget: async () => {
        forgets++;
      },
    },
    () => connection,
  );
  const stop = controller.api.observe(target, () => undefined);
  controller.resourcesChanged({
    version: 1,
    epoch: 'scope',
    changes: [
      {
        key: { family: 'native-session', scope: 'owner', ownerId: 'reader' },
        kind: 'updated',
        revision: 1,
      },
    ],
  });
  await settle();
  assert.equal(controller.api.read(target).error?.code, 'AUTH_FORBIDDEN');
  resolveLoad(reduceNativeConversation(undefined, initial));
  await settle();
  assert.equal(controller.api.read(target).data, undefined);
  assert.equal(controller.api.read(target).status, 'error');
  assert.equal(forgets, 1);
  stop();
  await controller.dispose(false);
});

test('a definitive journal-page denial evicts the conversation and withdraws live authority', async () => {
  let forgets = 0,
    stops = 0;
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://page-denied-test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  const controller = createNativeConversationCache(
    {
      subscribe: async () => ({
        kind: 'reset',
        cursor,
        subscriptionId: 'subscription',
        snapshot: { ...page, events: [], historyBefore: 200, truncated: true },
      }),
      unsubscribe: async () => {
        stops++;
      },
      onDelta: () => () => undefined,
      readPage: async () => {
        throw Object.assign(new Error('Access withdrawn'), { code: 'AUTH_FORBIDDEN' });
      },
    },
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => {
        forgets++;
      },
    },
    () => connection,
  );
  const stop = controller.api.observe(target, () => undefined);
  await settle();
  assert.equal(controller.api.read(target).status, 'ready');
  await controller.api.loadEarlier!(target);
  assert.equal(controller.api.read(target).data, undefined);
  assert.equal(controller.api.read(target).conversation, undefined);
  assert.equal(controller.api.read(target).error?.code, 'AUTH_FORBIDDEN');
  assert.equal(forgets, 1);
  assert.equal(stops, 1);
  stop();
  await controller.dispose(false);
});

test('pre-upgrade chat history remains readable offline through the immutable archive', async () => {
  const { resourceQuery } = await import('../src/client-cache/registry.js');
  const { Methods } = await import('../src/rpc/registry.js');
  const { canonicalResourceJson } = await import('../src/client-cache/keys.js');
  const scope = { gatewayUrl: 'ws://archive-test', principalId: 'reader', principalGeneration: 0 };
  const transport = new ResourceCacheConformanceTransport(scope);
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority: transport.connection.authority! });
  const query = resourceQuery(Methods.CHAT_ARCHIVE, { sessionId: 'saved-session' });
  const data = {
    messages: [
      {
        id: 'saved-message',
        role: 'assistant',
        content: 'pre-upgrade saved response',
        timestamp: '2026-11-05T00:00:00Z',
      },
    ],
  };
  await store.putQuery({
    id: `chat.history:${canonicalResourceJson(query.params)}`,
    data,
    bytes: JSON.stringify(data).length,
    observedAt: 123,
  });
  const cache = createGatewayResourceCache({ transport, store });
  const stop = cache.observe(query, () => undefined);
  await settle();
  assert.deepEqual(cache.read(query).data, data);
  assert.equal(transport.requestCount, 0);
  stop();
  await cache.dispose('network');
});

for (const delayedLock of [false, true])
  test(
    `a refusal survives immediate profile close${delayedLock ? ' with another tab holding the write lock' : ''}`,
    { timeout: 2000 },
    async (t) => {
      const scope = {
        gatewayUrl: 'ws://refusal-close',
        principalId: 'reader',
        principalGeneration: 0,
      };
      const base = new ResourceCacheConformanceTransport(scope);
      base.setConnection({
        id: 1,
        connected: true,
        capabilities: { ...base.connection.capabilities!, conversationStreaming: 1 },
      });
      let receive!: (payload: NativeSessionDeltaPayload) => void;
      const transport = Object.assign(base, {
        conversations: {
          subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
          unsubscribe: async () => undefined,
          onDelta(listener: (payload: NativeSessionDeltaPayload) => void) {
            receive = listener;
            return () => undefined;
          },
        },
      });
      const store = createMemoryResourceStore();
      const reopened = createMemoryResourceStore();
      await store.setMetadata({ scope, authority: base.connection.authority! });
      const legacyId = nativeHistoryStorageId(nativeHistoryQuery(target, 'reader'));
      const snapshot = reduceNativeConversation(undefined, initial);
      for (const [id, data] of [
        [nativeConversationStorageId(target), snapshot],
        [legacyId, { ...page, historyRead: { projection: 5, pageReadCount: 0, pageAfters: [] } }],
      ] as const)
        await store.putQuery({
          id,
          data,
          bytes: JSON.stringify(data).length,
          observedAt: Date.now(),
        });
      const close = store.close.bind(store);
      store.close = async () => {
        await reopened.setMetadata({ scope, authority: base.connection.authority! });
        for (const row of await store.listQueries()) {
          const saved = await store.getQuery(row.id);
          if (saved) await reopened.putQuery(saved);
        }
        await close();
      };
      let release!: () => void;
      const lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      t.after(release);
      let locks = 0;
      const cache = createGatewayResourceCache({ transport, store });
      let retirement: Promise<void> | undefined;
      let retiring = false;
      const stop = cache.conversations!.observe(target, (state) => {
        if (state.error?.code === 'AUTH_FORBIDDEN' && !retiring) {
          retiring = true;
          retirement = cache.dispose('profile-change');
        }
      });
      await settle();
      if (delayedLock)
        store.withWriteLock = async (write) => {
          locks++;
          await lock;
          return write();
        };
      receive({ kind: 'terminal', reason: 'access-denied', subscriptionId: 'subscription' });
      assert(retirement);
      await retirement;
      assert.equal(locks, 0);
      const offline = new ResourceCacheConformanceTransport(scope);
      const next = createGatewayResourceCache({ transport: offline, store: reopened });
      const unobserve = next.conversations!.observe(target, () => undefined);
      await settle();
      assert.equal(next.conversations!.read(target).data, undefined);
      assert.equal(await reopened.getQuery(nativeConversationStorageId(target)), undefined);
      assert.equal(await reopened.getQuery(legacyId), undefined);
      stop();
      unobserve();
      await next.dispose('network');
    },
  );

test(
  'pre-refusal saves waiting behind a write cannot restore the deleted history',
  { timeout: 2000 },
  async (t) => {
    const base = new ResourceCacheConformanceTransport({
      gatewayUrl: 'ws://late-save',
      principalId: 'reader',
      principalGeneration: 0,
    });
    base.setConnection({
      id: 1,
      connected: true,
      capabilities: { ...base.connection.capabilities!, conversationStreaming: 1 },
    });
    let receive!: (frame: NativeSessionDeltaPayload) => void;
    const transport = Object.assign(base, {
      conversations: {
        subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
        unsubscribe: async () => undefined,
        onDelta(listener: (frame: NativeSessionDeltaPayload) => void) {
          receive = listener;
          return () => undefined;
        },
      },
    });
    const store = createMemoryResourceStore();
    const cache = createGatewayResourceCache({ transport, store });
    const stop = cache.conversations!.observe(target, () => undefined);
    await settle();
    let release!: () => void, entered!: () => void;
    const lock = new Promise<void>((r) => {
      release = r;
    });
    const blocked = new Promise<void>((r) => {
      entered = r;
    });
    t.after(release);
    store.withWriteLock = async (write) => {
      entered();
      await lock;
      return write();
    };
    const reset = { ...initial, subscriptionId: 'subscription' };
    receive(reset);
    await blocked;
    receive(reset);
    receive({ kind: 'terminal', reason: 'access-denied', subscriptionId: 'subscription' });
    release();
    await settle();
    assert.equal(cache.conversations!.read(target).data, undefined);
    assert.equal(await store.getQuery(nativeConversationStorageId(target)), undefined);
    assert.equal(
      await store.getQuery(nativeHistoryStorageId(nativeHistoryQuery(target, 'reader'))),
      undefined,
    );
    stop();
    await cache.dispose('network');
  },
);

test(
  'offline hydration preserves stored observedAt for current and legacy native conversation records',
  { timeout: 2000 },
  async () => {
    const scope = {
      gatewayUrl: 'ws://offline-observed-at',
      principalId: 'reader',
      principalGeneration: 0,
    };
    const storedAt = 1_795_834_645_039;
    const snapshot = reduceNativeConversation(undefined, initial);

    for (const kind of ['current', 'legacy'] as const) {
      const offline = new ResourceCacheConformanceTransport(scope);
      const store = createMemoryResourceStore();
      await store.setMetadata({
        scope,
        authority: offline.connection.authority!,
      });
      const id =
        kind === 'current'
          ? nativeConversationStorageId(target)
          : nativeHistoryStorageId(nativeHistoryQuery(target, 'reader'));
      const data =
        kind === 'current'
          ? snapshot
          : { ...page, historyRead: { projection: 5, pageReadCount: 0, pageAfters: [] } };
      await store.putQuery({
        id,
        data,
        bytes: JSON.stringify(data).length,
        observedAt: storedAt,
      });

      const cache = createGatewayResourceCache({ transport: offline, store });
      const stop = cache.conversations!.observe(target, () => undefined);
      await settle();
      const hydrated = cache.conversations!.read(target);
      assert.equal(hydrated.status, 'stale', `${kind} record hydrates as stale`);
      assert.equal(hydrated.observedAt, storedAt, `${kind} record preserves stored observedAt`);
      assert.equal(hydrated.data?.cursor, snapshot.cursor, `${kind} record restores conversation`);
      stop();
      await cache.dispose('network');
    }
  },
);

test(
  'bare snapshot storage adapters still hydrate even when an extra snapshot property is undefined',
  { timeout: 2000 },
  async () => {
    const snapshot = reduceNativeConversation(undefined, initial);
    const bareWithExtraKey = Object.assign({ snapshot: undefined }, snapshot);
    const controller = createNativeConversationCache(
      undefined,
      {
        load: async () => bareWithExtraKey,
        save: async () => undefined,
        forget: async () => undefined,
      },
      () => ({
        id: 'offline',
        connected: false,
        foreground: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://bare-snapshot' },
      }),
    );
    const stop = controller.api.observe(target, () => undefined);
    await settle();
    const hydrated = controller.api.read(target);
    assert.equal(hydrated.status, 'stale');
    assert.equal(hydrated.observedAt, undefined);
    assert.equal(hydrated.data?.cursor, snapshot.cursor);
    stop();
    await controller.dispose();
  },
);

test(
  'live conversation persistence stores the exact observedAt recorded on the in-memory state',
  { timeout: 2000 },
  async (t) => {
    const scope = {
      gatewayUrl: 'ws://save-observed-at',
      principalId: 'reader',
      principalGeneration: 0,
    };
    const base = new ResourceCacheConformanceTransport(scope);
    base.setConnection({
      id: 1,
      connected: true,
      capabilities: { ...base.connection.capabilities!, conversationStreaming: 1 },
    });
    const transport = Object.assign(base, {
      conversations: {
        subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
        unsubscribe: async () => undefined,
        onDelta: () => () => undefined,
      },
    });
    const realDateNow = Date.now;
    let fakeNow = 1_795_835_000_000;
    Date.now = () => fakeNow;
    t.after(() => {
      Date.now = realDateNow;
    });
    const store = createMemoryResourceStore();
    const originalPutQuery = store.putQuery.bind(store);
    store.putQuery = async (entry) => {
      fakeNow += 5_000;
      return originalPutQuery(entry);
    };
    const originalWithWriteLock = store.withWriteLock?.bind(store);
    store.withWriteLock = async (write) => {
      fakeNow += 5_000;
      return originalWithWriteLock ? originalWithWriteLock(write) : write();
    };
    const cache = createGatewayResourceCache({ transport, store });
    const stop = cache.conversations!.observe(target, () => undefined);
    await settle();
    const live = cache.conversations!.read(target);
    assert.equal(live.status, 'ready');
    assert.equal(live.observedAt, 1_795_835_000_000);
    const persisted = await store.getQuery(nativeConversationStorageId(target));
    assert(persisted, 'conversation snapshot persisted to store');
    assert.equal(persisted.observedAt, live.observedAt);
    assert.notEqual(persisted.observedAt, fakeNow);
    stop();
    await cache.dispose('network');
  },
);

test('reduceNativeConversation coalesces thinking.delta, bounds tool.output.delta to 32 KB, and retains turn.usage', () => {
  const customDelta = (
    sequence: number,
    event: Partial<Extract<NativeSessionDeltaPayload, { kind: 'delta' }>['page']['events'][number]>,
  ): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> => ({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      cursor: sequence,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence,
          at: '2026-11-07T00:00:00Z',
          commandId: 'command',
          type: 'text.delta',
          ...event,
        },
      ],
    },
  });

  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(1, { type: 'thinking.delta', text: 'First ' }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(2, { type: 'thinking.delta', text: 'thought', durationMs: 1400 }),
  );
  assert.equal(snapshot.events.length, 1);
  assert.equal(snapshot.events[0].type, 'thinking.delta');
  assert.equal(snapshot.events[0].text, 'First thought');
  assert.equal(snapshot.events[0].durationMs, 1400);

  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(3, {
      type: 'tool.started',
      nativeId: 'tool-1',
      tool: { name: 'bash', kind: 'command', command: 'npm test', status: 'in_progress' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(4, {
      type: 'tool.output.delta',
      nativeId: 'tool-1',
      chunk: 'prefix-' + 'a'.repeat(MAX_TOOL_OUTPUT_DELTA_BYTES),
      stream: 'stdout',
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(5, {
      type: 'tool.output.delta',
      nativeId: 'tool-1',
      chunk: '😀tail-end',
      stream: 'stdout',
    }),
  );
  // tool.output.delta folds onto the in_progress tool.started entry without adding rows.
  assert.equal(snapshot.events.length, 2);
  const liveOutput = snapshot.events[1].tool?.output;
  assert.equal(typeof liveOutput, 'string');
  assert.ok((liveOutput as string).endsWith('😀tail-end'));
  assert.ok(!(liveOutput as string).includes('prefix-'));
  assert.ok(
    new TextEncoder().encode(liveOutput as string).byteLength <= MAX_TOOL_OUTPUT_DELTA_BYTES,
  );

  // Late tool.output.delta after tool.completed is ignored.
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(6, {
      type: 'tool.completed',
      nativeId: 'tool-1',
      tool: {
        name: 'bash',
        kind: 'command',
        command: 'npm test',
        output: 'done',
        status: 'completed',
      },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(7, {
      type: 'tool.output.delta',
      nativeId: 'tool-1',
      chunk: 'stale-late-chunk',
    }),
  );
  assert.equal(snapshot.events[2].tool?.output, 'done');

  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(8, {
      type: 'turn.usage',
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 400,
        costUsd: 0.0042,
        tokensPerSecond: 48.5,
        elapsedMs: 6185,
        local: true,
      },
    }),
  );
  const usageEvent = snapshot.events.find((e) => e.type === 'turn.usage');
  assert.deepEqual(usageEvent?.usage, {
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 400,
    costUsd: 0.0042,
    tokensPerSecond: 48.5,
    elapsedMs: 6185,
    local: true,
  });
});

test('reduceNativeConversation preserves structured initial tool output when tool.output.delta arrives', () => {
  const customDelta = (
    sequence: number,
    event: Partial<Extract<NativeSessionDeltaPayload, { kind: 'delta' }>['page']['events'][number]>,
  ): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> => ({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      cursor: sequence,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence,
          at: '2026-11-07T00:00:00Z',
          commandId: 'command',
          type: 'text.delta',
          ...event,
        },
      ],
    },
  });

  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(1, {
      type: 'tool.started',
      nativeId: 'acp-1',
      tool: {
        name: 'Run build',
        kind: 'command',
        command: 'yarn build',
        status: 'in_progress',
        output: { stdout: 'init\n', stderr: '' },
      },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(2, {
      type: 'tool.output.delta',
      nativeId: 'acp-1',
      chunk: 'step 2\n',
      stream: 'stdout',
    }),
  );
  assert.equal(snapshot.events[0].tool?.output, 'init\nstep 2\n');

  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(3, {
      type: 'tool.started',
      nativeId: 'acp-2',
      tool: {
        name: 'Run lint',
        kind: 'command',
        command: 'yarn lint',
        status: 'in_progress',
        output: [{ type: 'text', text: 'checking\n' }],
      },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(4, {
      type: 'tool.output.delta',
      nativeId: 'acp-2',
      chunk: 'done\n',
    }),
  );
  assert.equal(snapshot.events[1].tool?.output, 'checking\ndone\n');
});

test('createNativeConversationCache coalesces streaming delta notifications and flushes immediately on turn/terminal transitions', async (t) => {
  const { PerformanceRecorder } = await import('../src/performance/recorder.js');
  t.mock.timers.enable({ apis: ['setTimeout'], now: 1_000 });
  let clock = 0;
  const metrics = new PerformanceRecorder('companion', { clock: () => clock });
  const paints = new Set<() => void>();
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://coalesce-test' },
    capabilities: {
      conversationStreaming: 1,
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
    },
  };
  let receive!: (payload: NativeSessionDeltaPayload) => void;
  const controller = createNativeConversationCache(
    {
      subscribe: async () => ({ ...initial, subscriptionId: 'subscription' }),
      unsubscribe: async () => undefined,
      onDelta(listener) {
        receive = listener;
        return () => undefined;
      },
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => connection,
    {
      deltaNotifyCoalesceMs: 60,
      performance: metrics,
      afterPaint(paint) {
        paints.add(paint);
        return () => {
          paints.delete(paint);
        };
      },
    },
  );

  const notifications: NativeConversationState[] = [];
  const stop = controller.api.observe(target, (state) => notifications.push(state));
  await settle();
  notifications.length = 0;
  paints.clear();

  // Burst of text.delta frames reduces synchronously in state, but coalesces listener notifications
  // and defers arming the paint probe until the coalesced delivery actually reaches observers.
  clock = 0.01;
  receive(delta(1, 'Hel'));
  clock = 0.025;
  receive(delta(2, 'lo '));
  clock = 0.04;
  receive(delta(3, 'world'));
  assert.equal(notifications.length, 0, 'deltas within coalescing window defer listener notify');
  assert.equal(paints.size, 0, 'paint probe waits until coalesced notify delivers to observers');
  assert.equal(
    controller.api.read(target).data?.events[0]?.text,
    'Hello world',
    'read() reflects synchronous reduction immediately',
  );

  clock = 0.07;
  t.mock.timers.tick(60);
  assert.equal(notifications.length, 1, 'trailing timer delivers one coalesced notification');
  assert.equal(notifications[0]?.data?.events[0]?.text, 'Hello world');
  assert.equal(paints.size, 1, 'paint probe arms when coalesced delta is delivered');
  clock = 0.086;
  for (const paint of [...paints]) {
    paints.delete(paint);
    paint();
  }
  const renderMetric = metrics
    .snapshot()
    .histograms.find((row) => row.name === 'farmslot_native_text_render_seconds');
  assert.equal(renderMetric?.count, 1);
  assert.ok(
    Math.abs((renderMetric?.max ?? 0) - 0.076) < 1e-6,
    'render metric includes coalescing wait plus paint time from earliest unrendered delta',
  );

  // Non-delta event (turn.completed) flushes any pending delta immediately without waiting 60ms.
  receive(delta(4, '!'));
  assert.equal(notifications.length, 1);
  receive({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence: 5 },
    page: {
      cursor: 5,
      session: { ...page.session, state: 'idle' },
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 5,
          at: '2026-11-07T00:00:01Z',
          type: 'turn.completed',
          commandId: 'command',
          status: 'completed',
        },
      ],
    },
  });
  assert.equal(notifications.length, 2, 'status/turn completion flushes immediately');
  assert.equal(notifications[1]?.data?.events[0]?.text, 'Hello world!');
  assert.equal(notifications[1]?.data?.session.state, 'idle');

  // Advancing timer after immediate flush does not fire a duplicate notification.
  t.mock.timers.tick(120);
  assert.equal(notifications.length, 2);

  // Terminal frame cancels any pending delta timer and flushes immediately.
  receive({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence: 6 },
    page: {
      cursor: 6,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 6,
          at: '2026-11-07T00:00:02Z',
          type: 'thinking.delta',
          text: 'pondering',
          commandId: 'command',
        },
      ],
    },
  });
  assert.equal(notifications.length, 2);
  receive({ kind: 'terminal', reason: 'access-denied', subscriptionId: 'subscription' });
  assert.ok(notifications.length >= 3, 'terminal frame delivers immediately');
  assert.equal(notifications.at(-1)?.error?.code, 'AUTH_FORBIDDEN');

  const countAfterTerminal = notifications.length;
  t.mock.timers.tick(120);
  assert.equal(notifications.length, countAfterTerminal);

  stop();
  await controller.dispose(false);
});

test('reduceNativeConversation captures and retains openingPrompt past 400-row projection eviction', () => {
  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(snapshot, {
    ...delta(1),
    page: {
      cursor: 1,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 1,
          at: '2026-11-07T00:00:00Z',
          type: 'session.started',
        },
      ],
    },
  });
  snapshot = reduceNativeConversation(snapshot, {
    ...delta(2),
    page: {
      cursor: 2,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 2,
          at: '2026-11-07T00:00:01Z',
          type: 'command.submitted',
          commandId: 'cmd-open',
          text: 'Pin this opening prompt across 400+ tool events',
        },
      ],
    },
  });
  assert.equal(snapshot.openingPrompt?.commandId, 'cmd-open');
  assert.equal(snapshot.openingPrompt?.text, 'Pin this opening prompt across 400+ tool events');

  for (let seq = 3; seq <= 425; seq++) {
    snapshot = reduceNativeConversation(snapshot, {
      ...delta(seq),
      page: {
        cursor: seq,
        events: [
          {
            sessionId: target.sessionId,
            generation: 'process',
            sequence: seq,
            at: '2026-11-07T00:00:02Z',
            type: 'tool.started',
            commandId: 'cmd-open',
            nativeId: `tool-${seq}`,
            tool: { name: 'Read', title: `Read file ${seq}` },
          },
        ],
      },
    });
  }
  assert.ok(snapshot.historyBefore >= 2, 'seq 2 must have been evicted by 400-row cap');
  assert.equal(
    snapshot.events.some((event) => event.sequence === 2),
    false,
  );
  assert.equal(snapshot.openingPrompt?.commandId, 'cmd-open');
  assert.equal(snapshot.openingPrompt?.sequence, 2);
  assert.equal(snapshot.openingPrompt?.text, 'Pin this opening prompt across 400+ tool events');
});

test('resolveOpeningPrompt fetches early page at most once per generation against older gateways and handles errors cleanly', async () => {
  const connected: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://test' },
    capabilities: { conversationStreaming: 1 },
  };
  const readCalls: Array<{ after?: number; limit?: number }> = [];
  const controller = createNativeConversationCache(
    {
      async readPage(params) {
        readCalls.push({ after: params.after, limit: params.limit });
        return {
          ...page,
          cursor: 3,
          hasMore: true,
          events: [
            {
              sessionId: target.sessionId,
              generation: 'process',
              sequence: 1,
              at: '2026-11-07T00:00:00Z',
              type: 'session.started',
            },
            {
              sessionId: target.sessionId,
              generation: 'process',
              sequence: 2,
              at: '2026-11-07T00:00:01Z',
              type: 'command.submitted',
              commandId: 'cmd-legacy',
              text: 'Legacy gateway opening prompt',
            },
          ],
        };
      },
      async subscribe() {
        return {
          subscriptionId: 'sub-legacy',
          kind: 'reset',
          cursor: { ...cursor, sequence: 450 },
          snapshot: {
            ...page,
            cursor: 450,
            historyBefore: 50,
            truncated: true,
            events: [
              {
                sessionId: target.sessionId,
                generation: 'process',
                sequence: 450,
                at: '2026-11-07T00:05:00Z',
                type: 'text.delta',
                commandId: 'cmd-legacy',
                text: 'Final response',
              },
            ],
          },
        };
      },
      async unsubscribe() {},
      onDelta() {
        return () => {};
      },
    },
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => undefined,
    },
    () => connected,
  );

  const states: NativeConversationState[] = [];
  const stop = controller.api.observe(target, (state) => states.push(state));
  await settle();
  assert.equal(states.at(-1)?.data?.openingPrompt, undefined);

  const first = await controller.api.resolveOpeningPrompt?.(target);
  const second = await controller.api.resolveOpeningPrompt?.(target);
  assert.equal(readCalls.length, 1);
  assert.deepEqual(readCalls[0], { after: 0, limit: 20 });
  assert.equal(first?.text, 'Legacy gateway opening prompt');
  assert.equal(second?.text, 'Legacy gateway opening prompt');
  assert.equal(states.at(-1)?.data?.openingPrompt?.commandId, 'cmd-legacy');

  // Reconnecting to a new hostGeneration resets openingPrompt on older gateways and permits one refetch.
  let hostGen = 'host-2';
  let reconnectReadCalls = 0;
  let subscribeCount = 0;
  const reconnectController = createNativeConversationCache(
    {
      async readPage() {
        reconnectReadCalls += 1;
        return {
          ...page,
          cursor: 2,
          hasMore: true,
          events: [
            {
              sessionId: target.sessionId,
              generation: 'process',
              sequence: 2,
              at: '2026-11-07T00:00:01Z',
              type: 'command.submitted',
              commandId: 'cmd-legacy',
              text: `Prompt from ${hostGen}`,
            },
          ],
        };
      },
      async subscribe() {
        subscribeCount += 1;
        hostGen = subscribeCount === 1 ? 'host-1' : 'host-2';
        return {
          subscriptionId: `sub-${subscribeCount}`,
          kind: 'reset',
          cursor: { ...cursor, hostGeneration: hostGen, sequence: 450 },
          snapshot: {
            ...page,
            cursor: 450,
            historyBefore: 50,
            truncated: true,
            events: [
              {
                sessionId: target.sessionId,
                generation: 'process',
                sequence: 450,
                at: '2026-11-07T00:05:00Z',
                type: 'text.delta',
                commandId: 'cmd-legacy',
                text: 'Final response',
              },
            ],
          },
        };
      },
      async unsubscribe() {},
      onDelta() {
        return () => {};
      },
    },
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => undefined,
    },
    () => connected,
  );
  const stopReconnect = reconnectController.api.observe(target, () => undefined);
  await settle();
  assert.equal(
    (await reconnectController.api.resolveOpeningPrompt?.(target))?.text,
    'Prompt from host-1',
  );
  reconnectController.api.retry(target);
  await settle();
  assert.equal(
    (await reconnectController.api.resolveOpeningPrompt?.(target))?.text,
    'Prompt from host-2',
  );
  assert.equal(reconnectReadCalls, 2);
  stopReconnect();
  await reconnectController.dispose(false);

  stop();
  await controller.dispose(false);

  // Error handling: a failing legacy read resolves to undefined and does not retry in the same generation.
  let failedCalls = 0;
  const failingController = createNativeConversationCache(
    {
      async readPage() {
        failedCalls += 1;
        throw new Error('legacy host unavailable');
      },
      async subscribe() {
        return {
          subscriptionId: 'sub-fail',
          kind: 'reset',
          cursor: { ...cursor, sequence: 450 },
          snapshot: {
            ...page,
            cursor: 450,
            historyBefore: 50,
            truncated: true,
            events: [
              {
                sessionId: target.sessionId,
                generation: 'process',
                sequence: 450,
                at: '2026-11-07T00:05:00Z',
                type: 'text.delta',
                commandId: 'cmd-legacy',
                text: 'Final response',
              },
            ],
          },
        };
      },
      async unsubscribe() {},
      onDelta() {
        return () => {};
      },
    },
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => undefined,
    },
    () => connected,
  );
  const stopFail = failingController.api.observe(target, () => undefined);
  await settle();
  assert.equal(await failingController.api.resolveOpeningPrompt?.(target), undefined);
  assert.equal(await failingController.api.resolveOpeningPrompt?.(target), undefined);
  assert.equal(failedCalls, 1);
  stopFail();
  await failingController.dispose(false);
});

test('reduceNativeConversation preserves cumulative analytics across reset and incrementally folds deltas', () => {
  const resetWithAnalytics = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursor, sequence: 410 },
    snapshot: {
      ...page,
      cursor: 410,
      historyBefore: 400,
      truncated: true,
      analytics: {
        lastSequence: 410,
        turnsWithUsage: 2,
        inputTokens: 30_000,
        outputTokens: 3_000,
        cacheReadTokens: 120_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 153_000,
        reportedCostUsd: 0.32,
        reportedCostMode: 'summed',
        subagentCount: 1,
        subagents: [{ id: 'sa-1', label: 'Explore repo', status: 'completed', elapsedMs: 2500 }],
      },
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 410,
          at: '2026-11-07T00:05:00Z',
          type: 'text.delta',
          commandId: 'c1',
          text: 'Summary',
        },
      ],
    },
  });
  assert.equal(resetWithAnalytics.analytics?.totalTokens, 153_000);
  assert.equal(resetWithAnalytics.analytics?.subagentCount, 1);

  const afterDelta = reduceNativeConversation(resetWithAnalytics, {
    kind: 'delta',
    cursor: { ...cursor, sequence: 411 },
    page: {
      cursor: 411,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 411,
          at: '2026-11-07T00:05:05Z',
          type: 'turn.usage',
          commandId: 'c2',
          usage: {
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 40_000,
            costUsd: 0.1,
          },
        },
      ],
    },
  });
  assert.equal(afterDelta.analytics?.totalTokens, 204_000);
  assert.ok(Math.abs((afterDelta.analytics?.reportedCostUsd ?? 0) - 0.42) < 1e-9);
  assert.equal(afterDelta.analytics?.turnsWithUsage, 3);
});

test('reduceNativeConversation coalesces text.delta across interleaved subagent tools without merging across parent tools', () => {
  const customDelta = (
    sequence: number,
    event: Partial<Extract<NativeSessionDeltaPayload, { kind: 'delta' }>['page']['events'][number]>,
  ): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> => ({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      cursor: sequence,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence,
          at: '2026-12-04T07:06:00Z',
          commandId: 'command',
          type: 'text.delta',
          ...event,
        },
      ],
    },
  });
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  let snapshot = reduceNativeConversation(undefined, initial);
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(1, {
      type: 'text.delta',
      text: '```farmslot-card\n{"version":1,"kind":"visual","title":"Golden Bank","html":"<div>part1',
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(2, {
      type: 'tool.started',
      nativeId: `${subagentUuid}:call_1`,
      tool: { name: 'run_command', kind: 'command', status: 'pending' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(3, {
      type: 'approval.resolved',
      nativeId: 'string:195',
      request: { id: 'req-1', title: 'run_command' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(4, {
      type: 'tool.completed',
      nativeId: `${subagentUuid}:call_1`,
      tool: { name: 'run_command', kind: 'command', status: 'completed', output: 'ok' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(5, {
      type: 'text.delta',
      text: ' part2</div>"}\n```',
    }),
  );
  // Real parent tool call MUST split subsequent text.
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(6, {
      type: 'tool.started',
      nativeId: 'call_parent',
      tool: { name: 'read_file', kind: 'file-read', status: 'in_progress' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(7, {
      type: 'tool.completed',
      nativeId: 'call_parent',
      tool: { name: 'read_file', kind: 'file-read', status: 'completed' },
    }),
  );
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(8, {
      type: 'text.delta',
      text: 'Second parent bubble.',
    }),
  );

  const textEvents = snapshot.events.filter((e) => e.type === 'text.delta');
  assert.equal(textEvents.length, 2);
  assert.equal(textEvents[1]!.text, 'Second parent bubble.');

  const parsed = parseInteractiveCards(textEvents[0]!.text ?? '');
  const card = parsed.find((segment) => segment.type === 'card');
  assert.ok(card && card.type === 'card' && card.card.kind === 'visual');
  assert.equal(card.card.html, '<div>part1 part2</div>');
  assert.deepEqual(
    snapshot.events.map((e) => e.sequence),
    [1, 2, 3, 4, 6, 7, 8],
  );
});

test('reduceNativeConversation cascades eviction past absorbed non-tail sequences including after a wire reset', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  // Hydrate from a wire reset where seq 1 absorbed seq 5 across interleaved subagent rows seq 2..4.
  const resetEvents = [
    {
      sessionId: target.sessionId,
      generation: 'process',
      sequence: 1,
      at: '2026-12-04T07:06:00Z',
      commandId: 'command',
      type: 'text.delta' as const,
      text: 'part1 part2',
    },
    {
      sessionId: target.sessionId,
      generation: 'process',
      sequence: 2,
      at: '2026-12-04T07:06:01Z',
      commandId: 'command',
      type: 'tool.started' as const,
      nativeId: `${subagentUuid}:call_1`,
      tool: { name: 'ls', kind: 'command' as const, status: 'pending' },
    },
    {
      sessionId: target.sessionId,
      generation: 'process',
      sequence: 3,
      at: '2026-12-04T07:06:02Z',
      commandId: 'command',
      type: 'approval.resolved' as const,
      nativeId: 'string:1',
      request: { id: 'req-1', title: 'ls' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    },
    {
      sessionId: target.sessionId,
      generation: 'process',
      sequence: 4,
      at: '2026-12-04T07:06:03Z',
      commandId: 'command',
      type: 'tool.completed' as const,
      nativeId: `${subagentUuid}:call_1`,
      tool: { name: 'ls', kind: 'command' as const, status: 'completed', output: 'ok' },
    },
    {
      sessionId: target.sessionId,
      generation: 'process',
      sequence: 6,
      at: '2026-12-04T07:06:04Z',
      commandId: 'command',
      type: 'tool.started' as const,
      nativeId: 'call_parent_6',
      tool: { name: 'read_file', kind: 'file-read' as const, status: 'completed' },
    },
  ];
  let snapshot = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursor, sequence: 6 },
    snapshot: {
      ...page,
      events: resetEvents,
      cursor: 6,
      historyBefore: 0,
      truncated: false,
      coalescedThrough: { 1: 5 },
    },
  });
  for (let seq = 7; seq <= NATIVE_CONVERSATION_LIMITS.projectionRows + 2; seq += 1) {
    snapshot = reduceNativeConversation(snapshot, {
      subscriptionId: 'subscription',
      kind: 'delta',
      cursor: { ...cursor, sequence: seq },
      page: {
        cursor: seq,
        events: [
          {
            sessionId: target.sessionId,
            generation: 'process',
            sequence: seq,
            at: '2026-12-04T07:06:05Z',
            commandId: 'command',
            type: 'tool.started',
            nativeId: `call_parent_${seq}`,
            tool: { name: `tool-${seq}`, kind: 'command', status: 'completed' },
          },
        ],
      },
    });
  }
  assert.equal(snapshot.events[0]!.sequence, 6);
  assert.equal(snapshot.historyBefore, 5);
  assert.equal(snapshot.truncated, true);
});

test('reduceNativeConversation updates and clears activePrefixAfter across command switches and anchor eviction', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const customDelta = (
    sequence: number,
    event: Partial<Extract<NativeSessionDeltaPayload, { kind: 'delta' }>['page']['events'][number]>,
  ): Extract<NativeSessionDeltaPayload, { kind: 'delta' }> => ({
    subscriptionId: 'subscription',
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      cursor: sequence,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence,
          at: '2026-12-04T08:15:00Z',
          commandId: 'command-1',
          type: 'text.delta',
          ...event,
        },
      ],
    },
  });

  let snapshot = reduceNativeConversation(undefined, initial);
  // Overflow an active segment at index 0 so activePrefixAfter is set.
  for (let seq = 1; seq <= 16; seq += 1) {
    snapshot = reduceNativeConversation(snapshot, customDelta(seq, { text: 'a'.repeat(60_000) }));
  }
  assert.ok(snapshot.activePrefixAfter !== undefined);
  const expectedAfter = snapshot.activePrefixAfter;

  // Same-command subagent tool keeps activePrefixAfter intact.
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(17, {
      type: 'tool.started',
      text: undefined,
      nativeId: `${subagentUuid}:call_1`,
      tool: { name: 'ls', kind: 'command', status: 'pending' },
    }),
  );
  assert.equal(snapshot.activePrefixAfter, expectedAfter);

  // Switching to command-2 (even with a subagent tool) clears activePrefixAfter immediately.
  snapshot = reduceNativeConversation(
    snapshot,
    customDelta(18, {
      commandId: 'command-2',
      type: 'tool.started',
      text: undefined,
      nativeId: `${subagentUuid}:call_2`,
      tool: { name: 'ls', kind: 'command', status: 'pending' },
    }),
  );
  assert.equal(snapshot.activePrefixAfter, undefined);

  // Also test anchor eviction clearing activePrefixAfter cleanly when a reset seeded it.
  let seeded = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursor, sequence: 17 },
    snapshot: {
      ...page,
      events: [
        {
          sessionId: target.sessionId,
          generation: 'process',
          sequence: 1,
          at: '2026-12-04T08:15:00Z',
          commandId: 'command-1',
          type: 'text.delta',
          text: 'a'.repeat(500_000),
        },
      ],
      omissions: [{ anchorSequence: 1, after: 14, through: 17 }],
      activePrefixAfter: 14,
      cursor: 17,
      historyBefore: 0,
      truncated: true,
    },
  });
  assert.equal(seeded.activePrefixAfter, 14);
  for (let seq = 18; seq <= 28; seq += 1) {
    seeded = reduceNativeConversation(
      seeded,
      customDelta(seq, {
        commandId: 'command-1',
        type: 'tool.completed',
        text: undefined,
        nativeId: `call_parent_${seq}`,
        tool: { name: 'fill', kind: 'command', status: 'completed', output: 'y'.repeat(55_000) },
      }),
    );
  }
  assert.equal(seeded.activePrefixAfter, undefined);
  assert.deepEqual(seeded.omissions, []);
});

const CARD =
  '```farmslot-card\n{"version":1,"kind":"choice","title":"Pick","questions":[{"id":"q","prompt":"Which?","options":[{"label":"A"},{"label":"B"}]}]}\n';
const row = (sequence: number, type: NativeSessionEvent['type'], text?: string) => ({
  sessionId: target.sessionId,
  generation: 'process',
  sequence,
  at: '2026-11-07T00:00:00Z',
  type,
  commandId: 'command',
  ...(text === undefined ? {} : { text }),
});
const resetTo = (events: NativeSessionEvent[]) =>
  reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursor, sequence: events.length },
    snapshot: { ...page, events, cursor: events.length, historyBefore: 0, truncated: false },
  });

test('Co-Pilot attention opens when a card closing fence merges into its streamed row', () => {
  const tracker = new CopilotConversationAlertTracker();
  let snapshot = resetTo([row(1, 'turn.started'), row(2, 'text.delta', `Choose:\n${CARD}`)]);
  assert.equal(tracker.needsAttention(snapshot), false);
  assert.deepEqual(tracker.observe(snapshot, true), []);
  snapshot = reduceNativeConversation(snapshot, delta(3, '```'));
  assert.equal(snapshot.events.length, 2, 'the fence merged into the card row in place');
  assert.equal(tracker.needsAttention(snapshot), true, 'before turn.completed');
  assert.equal(tracker.observe(snapshot, true)[0]?.kind, 'card');
});

test('Co-Pilot attention opens when a closing fence arrives split as CR then LF', () => {
  const tracker = new CopilotConversationAlertTracker();
  let snapshot = resetTo([row(1, 'turn.started'), row(2, 'text.delta', `Choose:\n${CARD}`)]);
  assert.equal(tracker.needsAttention(snapshot), false);
  assert.deepEqual(tracker.observe(snapshot, true), []);
  snapshot = reduceNativeConversation(snapshot, delta(3, '```\r'));
  assert.equal(tracker.needsAttention(snapshot), false, 'a fence line ending in CR is still open');
  snapshot = reduceNativeConversation(snapshot, delta(4, '\n'));
  assert.equal(snapshot.events.length, 2, 'both chunks merged into the card row');
  assert.equal(tracker.needsAttention(snapshot), true);
  assert.equal(tracker.observe(snapshot, true)[0]?.kind, 'card');
});

test('Co-Pilot attention evaluates an earlier retained row edited into a complete card', () => {
  const tracker = new CopilotConversationAlertTracker();
  const open = row(2, 'text.delta', `Choose:\n${CARD}`);
  const thinking = row(3, 'thinking.delta', 'checking');
  const attention = (...events: NativeSessionEvent[]) =>
    tracker.needsAttention({ session: page.session, events });
  assert.equal(attention(open, thinking, row(4, 'text.delta', 'Going')), false);
  assert.equal(attention(open, thinking, row(4, 'text.delta', 'Going on')), false);
  const closed = { ...open, text: `${open.text}\`\`\`` };
  assert.equal(attention(closed, thinking, row(4, 'text.delta', 'Going on')), true);
});

test('Co-Pilot observe and needsAttention read no retained row for streamed chunks', () => {
  const tracker = new CopilotConversationAlertTracker();
  const receipts = new Map<string, InteractiveCardReceipt>();
  let reads = 0;
  let counting = false;
  // Accessors count index reads and keep the reducer's array, so its delta links still apply.
  const countReads = <T extends { events: NativeSessionEvent[] }>(snapshot: T) => {
    for (const [i, event] of snapshot.events.entries())
      Object.defineProperty(snapshot.events, i, { get: () => ((reads += +counting), event) });
    return snapshot;
  };
  const kinds: NativeSessionEvent['type'][] = ['turn.started', 'text.delta', 'turn.completed'];
  const rows = Array.from({ length: 300 }, (_, i) =>
    row(i + 1, kinds[i % 3]!, i % 3 !== 1 ? undefined : i === 1 ? `${CARD}\`\`\`` : 'Done.'),
  );
  rows.push(row(301, 'turn.started'), row(302, 'text.delta', 'Working'));
  let snapshot = countReads(resetTo(rows));
  counting = true;
  assert.equal(tracker.needsAttention(snapshot, receipts), true);
  assert.deepEqual(tracker.observe(snapshot, true), []);
  counting = false;
  assert.ok(reads > 302 * 2, `a full evaluation reads every row (${reads} reads)`);

  reads = 0;
  const started = performance.now();
  for (let sequence = 303; sequence < 503; sequence += 2) {
    // Each page carries two chunks, as a live delivery window batches them.
    const page = delta(sequence + 1, ' y');
    const events = [...delta(sequence, ' x').page.events, ...page.page.events];
    snapshot = countReads(
      reduceNativeConversation(snapshot, { ...page, page: { ...page.page, events } }),
    );
    counting = true;
    assert.deepEqual(tracker.observe(snapshot, true), []);
    assert.equal(tracker.needsAttention(snapshot, receipts), true);
    counting = false;
  }
  const elapsed = (performance.now() - started).toFixed(1);
  assert.equal(snapshot.events.length, 302, 'every chunk merged into the streamed row');
  assert.equal(reads, 0, `${reads} retained-row reads for 200 chunks in ${elapsed} ms`);
  const dismissed = new Map<string, InteractiveCardReceipt>([
    ['mini:session:2:0', { phase: 'dismissed' }],
  ]);
  assert.equal(tracker.needsAttention(snapshot, dismissed), false, 'a local receipt closes it');
});

test('a reset with a shorter tail keeps the older rows this client already loaded', () => {
  const events = Array.from(
    { length: 300 },
    (_, index): NativeSessionEvent => ({
      sessionId: page.session.id,
      generation: page.session.generation,
      sequence: index + 1,
      at: page.session.createdAt,
      type: 'tool.completed',
    }),
  );
  const shown = { ...page, events, cursor: 300, historyBefore: 0, truncated: false };
  const tail = { ...page, events: events.slice(220), cursor: 300, historyBefore: 220 };
  const reset = { ...tail, truncated: true };

  const kept = carryInlineHistoryState({ data: shown }, reset, true, true);
  assert.equal(kept.earliestLoadedSequence, 1);
  assert.deepEqual(
    mergePrependedConversationEvents(kept.prependedEvents, reset.events).map((e) => e.sequence),
    events.map((e) => e.sequence),
  );
  // A live update that evicts rows, another source, and a tail past what this client saw keep none.
  assert.equal(carryInlineHistoryState({ data: shown }, reset, true).prependedEvents, undefined);
  assert.equal(
    carryInlineHistoryState({ data: shown }, reset, false, true).prependedEvents,
    undefined,
  );
  const old = { ...shown, events: events.slice(0, 100), cursor: 100 };
  const missed = carryInlineHistoryState({ data: old }, reset, true, true);
  assert.equal(missed.prependedEvents, undefined);
  assert.equal(missed.earliestLoadedSequence, 221);
});
