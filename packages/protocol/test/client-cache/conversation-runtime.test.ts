import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeConversationRuntimeSource } from '../../src/client-cache/cache/conversation-runtime.js';
import { nativeConversationRuntime } from '../../src/client-cache/cache/conversations.js';
import { createResourceCacheCore } from '../../src/client-cache/cache/core.js';
import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import { nativeHistoryQuery } from '../../src/client-cache/native-history.js';
import { createMemoryResourceStore } from '../../src/client-cache/store.js';
import type { NativeSessionReadResult } from '../../src/rpc/native-session.js';

const scope = { gatewayUrl: 'ws://test', principalId: 'reader', principalGeneration: 0 };
const target = { sessionId: 'session', executionNodeId: 'mini' };
const page: NativeSessionReadResult = {
  session: {
    id: 'session',
    generation: 'process',
    hostPid: 1,
    runner: 'pi',
    nativeSessionId: 'conversation',
    ownerPrincipalId: 'reader',
    executionNodeId: 'mini',
    accountContextId: 'ambient',
    cwd: '/work',
    executable: '/bin/pi',
    version: '1',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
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
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A cache whose runtime arrives when the test calls `install`, over a streaming transport. */
function lateRuntime() {
  let installed = false;
  let loads = 0;
  let subscribes = 0;
  const conversationRuntime: NativeConversationRuntimeSource = {
    current: () => (installed ? nativeConversationRuntime : undefined),
    async load() {
      loads++;
      installed = true;
      return nativeConversationRuntime;
    },
  };
  const base = new ResourceCacheConformanceTransport(scope);
  const connect = (id: number) =>
    base.setConnection({
      id,
      connected: true,
      capabilities: {
        ...base.connection.capabilities!,
        conversationStreaming: 1,
        // Admits native history reads.
        resourceChanges: { ...base.connection.capabilities!.resourceChanges!, observedReads: 1 },
      },
    });
  connect(1);
  const transport = Object.assign(base, {
    conversations: {
      async subscribe() {
        subscribes++;
        return {
          kind: 'reset' as const,
          cursor: { ...target, hostGeneration: 'host', generation: 'process', sequence: 0 },
          snapshot: { ...page, historyBefore: 0, truncated: false },
          subscriptionId: `subscription-${subscribes}`,
        };
      },
      unsubscribe: async () => undefined,
      onDelta: () => () => undefined,
    },
  });
  const store = createMemoryResourceStore();
  return {
    base,
    connect,
    store,
    cache: createResourceCacheCore({ transport, store, conversationRuntime }),
    install: () => {
      installed = true;
    },
    loads: () => loads,
    subscribes: () => subscribes,
  };
}

test('conversations are absent until the runtime is loaded, then stream on the open connection', async () => {
  const late = lateRuntime();
  await settle();
  assert.equal(late.cache.conversations, undefined);
  late.connect(2);
  await settle();
  late.install();
  const conversations = late.cache.conversations;
  assert.ok(conversations);
  assert.equal(late.cache.conversations, conversations, 'one controller for the cache');
  const stop = conversations.observe(target, () => undefined);
  await settle();
  assert.equal(conversations.read(target).status, 'ready');
  assert.equal(late.subscribes(), 1);
  assert.equal(late.loads(), 0, 'reading conversations loads nothing by itself');
  stop();
  await late.cache.dispose('network');
});

test('a runtime that arrives after the store was deleted opens nothing before the next connection', async () => {
  const late = lateRuntime();
  await settle();
  await late.store.deleteAll();
  late.install();
  const conversations = late.cache.conversations!;
  const stop = conversations.observe(target, () => undefined);
  await settle();
  assert.equal(late.subscribes(), 0);
  late.connect(2);
  await settle();
  assert.equal(late.subscribes(), 1);
  stop();
  await late.cache.dispose('network');
});

test('a runtime that arrives after disposal refuses observers', async () => {
  const late = lateRuntime();
  await late.cache.dispose('network');
  late.install();
  assert.throws(() => late.cache.conversations!.observe(target, () => undefined), /disposed/);
});

test('a history read loads the runtime it needs', async () => {
  const late = lateRuntime();
  const query = nativeHistoryQuery(target, 'reader');
  const stop = late.cache.observe(query, () => undefined);
  (await late.base.nextRead()).resolve(page);
  await settle();
  assert.equal(late.loads(), 1);
  assert.equal(late.cache.read(query).data?.session.id, 'session');
  stop();
  await late.cache.dispose('network');
});
