import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNativeHistoryWindowSummary,
  createNativeConversationCache,
  inlineConversationEvents,
  MAX_PREPENDED_EVENTS,
  mergePrependedConversationEvents,
  nativeCanLoadEarlier,
  nativeConversationOmissionNotice,
  type NativeConversationSnapshot,
  type NativeConversationState,
  type NativeConversationTransport,
  nativeHistoryLimitText,
  nativeHistoryMissing,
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

  // Older pages load as the reader scrolls, so only a message cut in its middle needs a notice.
  assert.equal(nativeConversationOmissionNotice(latest), '');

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

/** A connected conversation over `total` journal events whose live tail starts after `before`. */
function openJournal(
  total: number,
  before: number,
  options: {
    live?: Partial<NativeConversationState['data']>;
    event?: (sequence: number) => NativeSessionEvent;
    read?: (
      page: NativeSessionReadResult,
    ) => NativeSessionReadResult | Promise<NativeSessionReadResult>;
  } = {},
) {
  const session = makeSession();
  const event = options.event ?? makeEvent;
  const reads: NativeSessionReadParams[] = [];
  let deliver: ((payload: NativeSessionDeltaPayload) => void) | undefined;
  const cursor = (sequence: number): NativeConversationCursor => ({
    sessionId: session.id,
    executionNodeId: 'local',
    hostGeneration: 'host-1',
    generation: session.generation,
    sequence,
  });
  const transport: NativeConversationTransport = {
    subscribe: async () => ({
      subscriptionId: 'sub-1',
      kind: 'reset',
      cursor: cursor(total),
      snapshot: {
        session,
        events: Array.from({ length: total - before }, (_, index) => event(before + index + 1)),
        cursor: total,
        hasMore: false,
        commands: [],
        pendingRequests: [],
        historyBefore: before,
        truncated: before > 0,
        ...options.live,
      },
    }),
    unsubscribe: async () => undefined,
    onDelta: (listener) => {
      deliver = listener;
      return () => undefined;
    },
    async readPage(params) {
      reads.push(params);
      const { after = 0, limit = 200 } = params;
      const through = Math.min(total, after + limit);
      const page: NativeSessionReadResult = {
        session,
        events: Array.from({ length: through - after }, (_, index) => event(after + index + 1)),
        cursor: through,
        hasMore: through < total,
        commands: [],
        pendingRequests: [],
      };
      return options.read?.(page) ?? page;
    },
  };
  const cache = createNativeConversationCache(transport, createMemoryStorage(), () => ({
    connected: true,
    foreground: true,
    capabilities: { conversationStreaming: 1 },
  }));
  const target = { sessionId: session.id, executionNodeId: 'local' };
  let stop = cache.api.observe(target, () => undefined);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return {
    /** The reader leaves the session and comes back. */
    reopen: async () => {
      stop();
      stop = cache.api.observe(target, () => undefined);
      await settle();
    },
    /** The live tail grows through `sequence`. */
    grow: async (from: number, through: number) => {
      const events = Array.from({ length: through - from + 1 }, (_, index) => event(from + index));
      deliver?.({
        subscriptionId: 'sub-1',
        kind: 'delta',
        cursor: cursor(through),
        page: { events, cursor: through },
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
    },
    api: cache.api,
    target,
    reads,
    state: () => cache.api.read(target),
    ready: settle,
    close: async () => {
      stop();
      await cache.dispose(false);
    },
  };
}

test('scrolling up stops at the inline cap, and a jump to the start names the gap it leaves', async () => {
  const total = MAX_PREPENDED_EVENTS + 1_500;
  const journal = openJournal(total, total - 100);
  await journal.ready();
  while (nativeCanLoadEarlier('ready', buildNativeHistoryWindowSummary(journal.state())))
    await journal.api.loadEarlier!(journal.target, 500);
  const full = buildNativeHistoryWindowSummary(journal.state())!;
  assert.equal(journal.state().prependedEvents?.length, MAX_PREPENDED_EVENTS);
  assert.equal(full.atCapacity, true);
  assert.equal(full.earliestLoadedSequence, total - 100 - MAX_PREPENDED_EVENTS + 1);
  assert.match(nativeHistoryLimitText(full), /^The last 20,100 events are loaded/);
  const reads = journal.reads.length;
  await journal.api.loadEarlier!(journal.target);
  assert.equal(journal.reads.length, reads, 'nothing more is read past the cap');

  await journal.api.loadFromStart!(journal.target);
  const start = buildNativeHistoryWindowSummary(journal.state())!;
  assert.equal(start.earliestLoadedSequence, 1);
  assert.equal(start.windowed, false);
  assert.deepEqual(start.gap, { after: MAX_PREPENDED_EVENTS, through: total - 100 });
  assert.match(nativeHistoryLimitText(start), /^1,400 events in the middle/);
  assert.equal(nativeHistoryMissing(start, MAX_PREPENDED_EVENTS), undefined);
  assert.equal(nativeHistoryMissing(start, MAX_PREPENDED_EVENTS + 1), 'gap');
  assert.equal(nativeHistoryMissing(start, total - 99), undefined);
  await journal.close();
});

const loadedSequences = (state: NativeConversationState) =>
  inlineConversationEvents(state, state.data!.events).map(({ sequence }) => sequence);
const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);

test('the start of a session longer than the cap names the gap on the first jump too', async () => {
  const total = MAX_PREPENDED_EVENTS + 10_000;
  const journal = openJournal(total, total - 300);
  await journal.ready();
  await journal.api.loadFromStart!(journal.target);
  assert.deepEqual(buildNativeHistoryWindowSummary(journal.state())?.gap, {
    after: MAX_PREPENDED_EVENTS,
    through: total - 300,
  });
  await journal.close();
});

test('pages the host cut short by size still load without a hole', async () => {
  const journal = openJournal(1_000, 900, {
    read: (page) => {
      const events = page.events.slice(0, 7);
      const cursor = events.at(-1)?.sequence ?? page.cursor;
      return { ...page, events, cursor, hasMore: cursor < 1_000 };
    },
  });
  await journal.ready();
  await journal.api.loadEarlier!(journal.target, 200);
  assert.deepEqual(loadedSequences(journal.state()), range(701, 1_000));
  await journal.api.loadFromStart!(journal.target);
  assert.deepEqual(loadedSequences(journal.state()), range(1, 1_000));
  assert.equal(journal.state().historyGap, undefined);
  await journal.close();
});

/** Holds the next page back until it is released. */
function heldRead() {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, read: (page: NativeSessionReadResult) => held.then(() => page) };
}

test('events that arrive during the first older page push no row out of sight', async () => {
  const { release, read } = heldRead();
  // One message each, so the cache joins no two of them into one event.
  const event = (sequence: number) => makeEvent(sequence, { commandId: `cmd-${sequence}` });
  const journal = openJournal(1_000, 600, { read, event });
  await journal.ready();
  const loading = journal.api.loadEarlier!(journal.target, 200);
  await journal.grow(1_001, 1_050);
  release();
  await loading;
  assert.ok(journal.state().data!.events[0]!.sequence > 601, 'the live tail moved on');
  assert.deepEqual(loadedSequences(journal.state()), range(401, 1_050));
  await journal.close();
});

test('leaving a session while a page loads does not block paging on return', async () => {
  const { release, read } = heldRead();
  const journal = openJournal(1_000, 900, { read });
  await journal.ready();
  const loading = journal.api.loadEarlier!(journal.target, 200);
  await journal.reopen();
  assert.ok(!journal.state().loadingEarlier);
  release();
  await loading;
  await journal.api.loadEarlier!(journal.target, 200);
  assert.deepEqual(loadedSequences(journal.state()), range(701, 1_000));
  await journal.close();
});

test('a failed page leaves the reader a message and loads nothing until a retry', async () => {
  let fail = true;
  const journal = openJournal(300, 250, {
    read: (page) => {
      if (fail) throw new Error('node offline');
      return page;
    },
  });
  await journal.ready();
  await journal.api.loadEarlier!(journal.target);
  const failed = buildNativeHistoryWindowSummary(journal.state());
  assert.equal(failed?.earlierError, 'node offline');
  assert.equal(nativeCanLoadEarlier('ready', failed), false);
  fail = false;
  await journal.api.loadEarlier!(journal.target);
  assert.equal(journal.state().earlierError, undefined);
  assert.equal(journal.state().earliestLoadedSequence, 51);
  await journal.close();
});

test('loading omitted output completes a cut message and the request details that block input', async () => {
  // One message of 60 deltas, of which the live projection kept the first 5 and the last 5.
  const event = (sequence: number) =>
    makeEvent(sequence, { commandId: 'cmd', text: `${sequence} ` });
  const request = makeEvent(60, { type: 'approval.requested', request: { id: 'r', title: 'Run' } });
  const journal = openJournal(60, 0, {
    event,
    live: {
      events: [1, 2, 3, 4, 5, 56, 57, 58, 59, 60].map(event),
      omissions: [{ anchorSequence: 5, after: 5, through: 55 }],
      metadataOmitted: { pendingRequests: true, commands: false },
    },
    read: (page) => ({ ...page, pendingRequests: [request] }),
  });
  await journal.ready();
  const text = () =>
    nativeTimeline(inlineConversationEvents(journal.state(), journal.state().data!.events))
      .map((entry) => entry.text)
      .join('');
  assert.match(nativeConversationOmissionNotice(journal.state()), /Input waits/);
  assert.doesNotMatch(text(), /30 /);
  await journal.api.loadOmitted!(journal.target);
  assert.equal(nativeConversationOmissionNotice(journal.state()), '');
  assert.equal(text().trim(), Array.from({ length: 60 }, (_, index) => index + 1).join(' '));
  assert.deepEqual(journal.state().data?.pendingRequests, [request]);
  await journal.close();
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
