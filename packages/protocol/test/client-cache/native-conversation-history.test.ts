import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNativeHistoryWindowSummary,
  createNativeConversationCache,
  mergePrependedConversationEvents,
  nativeConversationOmissionNotice,
  type NativeConversationSnapshot,
  type NativeConversationState,
  type NativeConversationTransport,
  nativeTimeline,
} from '../../src/client-cache/index.js';
import type {
  NativeConversationCursor,
  NativeSessionDeltaPayload,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionReadParams,
  NativeSessionReadResult,
} from '../../src/rpc/native-session.js';

function makeSession(): NativeSessionInfo {
  return {
    id: 'sess-hist',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/repo',
    executable: 'codex',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
}

function makeEvent(sequence: number, extra: Partial<NativeSessionEvent> = {}): NativeSessionEvent {
  return {
    sessionId: 'sess-hist',
    generation: 'gen-1',
    sequence,
    at: `2026-12-08T00:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
    type: 'text.delta',
    commandId: `cmd-${Math.ceil(sequence / 2)}`,
    text: `event-${sequence}`,
    ...extra,
  };
}

function createMemoryStorage() {
  const map = new Map<string, NativeConversationSnapshot>();
  return {
    async load(target: { sessionId: string }) {
      return map.get(target.sessionId);
    },
    async save(target: { sessionId: string }, snapshot: NativeConversationSnapshot) {
      map.set(target.sessionId, snapshot);
    },
    async forget(target: { sessionId: string }) {
      map.delete(target.sessionId);
    },
  };
}

test('loadEarlier and loadFromStart reuse native.session.read, deduplicate sequences, and update earliestLoadedSequence', async () => {
  const session = makeSession();
  const allEvents = Array.from({ length: 450 }, (_, index) => makeEvent(index + 1));
  const readCalls: NativeSessionReadParams[] = [];
  let deltaListener: ((payload: NativeSessionDeltaPayload) => void) | undefined;

  const cursor: NativeConversationCursor = {
    sessionId: session.id,
    executionNodeId: 'local',
    hostGeneration: 'host-1',
    generation: session.generation,
    sequence: 450,
  };

  const transport: NativeConversationTransport = {
    async subscribe() {
      return {
        subscriptionId: 'sub-1',
        kind: 'reset',
        cursor,
        snapshot: {
          session,
          events: allEvents.slice(400), // sequences 401..450
          cursor: 450,
          hasMore: false,
          commands: [],
          pendingRequests: [],
          historyBefore: 400,
          truncated: true,
        },
      };
    },
    async unsubscribe() {},
    onDelta(listener) {
      deltaListener = listener;
      return () => {
        deltaListener = undefined;
      };
    },
    async readPage(params): Promise<NativeSessionReadResult> {
      readCalls.push(params);
      const after = params.after ?? 0;
      const limit = params.limit ?? 200;
      const slice = allEvents.slice(after, after + limit);
      return {
        session,
        events: slice,
        cursor: after + slice.length,
        hasMore: after + slice.length < allEvents.length,
        commands: [],
        pendingRequests: [],
      };
    },
  };

  const cache = createNativeConversationCache(transport, createMemoryStorage(), () => ({
    connected: true,
    foreground: true,
    capabilities: { conversationStreaming: 1 },
  }));

  const target = { sessionId: session.id, executionNodeId: 'local' };
  let latest: NativeConversationState = { status: 'loading' };
  const stop = cache.api.observe(target, (state) => {
    latest = state;
  });

  // Wait for initial reset subscription.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(latest.status, 'ready');
  assert.equal(latest.earliestLoadedSequence, 401);
  assert.equal(latest.prependedEvents, undefined);

  // Ordinary windowing (no mid-message omissions) keeps inline banner and suppresses "Read saved output" dialog.
  assert.equal(nativeConversationOmissionNotice(latest.data, { inlineHistorySupported: true }), '');
  assert.equal(
    nativeConversationOmissionNotice(
      { ...latest.data, omissions: [{ anchorSequence: 410, after: 411, through: 415 }] },
      { inlineHistorySupported: true },
    ),
    'Additional output is available in the saved journal.',
  );

  // First `loadEarlier` pulls sequences 201..400 (`after: 200, limit: 200`).
  await cache.api.loadEarlier!(target, 200);
  assert.deepEqual(readCalls[0], { ...target, after: 200, limit: 200 });
  assert.equal(latest.earliestLoadedSequence, 201);
  assert.equal(latest.loadingEarlier, false);
  assert.equal(latest.prependedEvents?.length, 200);
  assert.equal(latest.data?.events.length, 50); // bounded live tail stays untouched!

  const merged1 = mergePrependedConversationEvents(latest.prependedEvents, latest.data!.events);
  assert.equal(merged1.length, 250);
  assert.equal(merged1[0]?.sequence, 201);
  assert.equal(merged1.at(-1)?.sequence, 450);

  // `loadFromStart` pulls remaining sequences 1..200 (`after: 0, limit: 200`).
  await cache.api.loadFromStart!(target);
  assert.deepEqual(readCalls[1], { ...target, after: 0, limit: 200 });
  assert.equal(latest.earliestLoadedSequence, 1);
  assert.equal(latest.prependedEvents?.length, 400);

  const mergedAll = mergePrependedConversationEvents(latest.prependedEvents, latest.data!.events);
  assert.equal(mergedAll.length, 450);
  assert.equal(mergedAll[0]?.sequence, 1);
  assert.equal(mergedAll.at(-1)?.sequence, 450);

  const windowSummary = buildNativeHistoryWindowSummary(latest);
  assert.equal(windowSummary?.windowed, false);
  assert.equal(windowSummary?.earliestLoadedSequence, 1);
  assert.equal(windowSummary?.totalEvents, 450);

  // Live delta continues cleanly without duplicating sequences.
  const nextEvent = makeEvent(451, { text: 'live-451' });
  deltaListener?.({
    subscriptionId: 'sub-1',
    kind: 'delta',
    cursor: { ...cursor, sequence: 451 },
    page: { events: [nextEvent], cursor: 451 },
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(latest.data?.cursor, 451);
  assert.equal(latest.earliestLoadedSequence, 1);

  stop();
  await cache.dispose(false);
});

test('nativeTimeline projects context.compacted as a compaction entry with formatted divider text', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(1, { type: 'command.submitted', commandId: 'c1', text: 'Work' }),
    makeEvent(2, {
      type: 'context.compacted',
      compaction: { trigger: 'auto', boundaryId: 'b-1', preTokens: 148_000, postTokens: 32_000 },
    }),
    makeEvent(3, { type: 'context.compacted' }),
  ];

  const entries = nativeTimeline(events);
  const compactions = entries.filter((entry) => entry.kind === 'compaction');
  assert.equal(compactions.length, 2);
  assert.equal(compactions[0]?.text, 'Context compacted (auto) · 148k → 32k tokens');
  assert.equal(compactions[1]?.text, 'Context compacted');
});
