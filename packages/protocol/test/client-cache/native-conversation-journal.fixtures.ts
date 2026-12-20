import {
  createNativeConversationCache,
  inlineConversationEvents,
  type NativeConversationSnapshot,
  type NativeConversationState,
  type NativeConversationTransport,
} from '../../src/client-cache/index.js';
import type {
  NativeConversationCursor,
  NativeSessionDeltaPayload,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionReadParams,
  NativeSessionReadResult,
} from '../../src/rpc/native-session.js';

export function makeSession(): NativeSessionInfo {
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

export function makeEvent(
  sequence: number,
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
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

export function createMemoryStorage() {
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

/** A connected conversation over `total` journal events whose live tail starts after `before`. */
export function openJournal(
  total: number,
  before: number,
  options: {
    live?: Partial<NativeConversationState['data']>;
    event?: (sequence: number) => NativeSessionEvent;
    onState?: (state: NativeConversationState) => void;
    read?: (
      page: NativeSessionReadResult,
    ) => NativeSessionReadResult | Promise<NativeSessionReadResult>;
  } = {},
) {
  let tail = { total, before };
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
      cursor: cursor(tail.total),
      snapshot: {
        session,
        events: range(tail.before + 1, tail.total).map(event),
        cursor: tail.total,
        hasMore: false,
        commands: [],
        pendingRequests: [],
        historyBefore: tail.before,
        truncated: tail.before > 0,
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
      const through = Math.min(tail.total, after + limit);
      const page: NativeSessionReadResult = {
        session,
        events: Array.from({ length: through - after }, (_, index) => event(after + index + 1)),
        cursor: through,
        hasMore: through < tail.total,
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
  const observe = () => cache.api.observe(target, options.onState ?? (() => undefined));
  let stop = observe();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return {
    /** The reader leaves the session and comes back, to a longer journal when one is given. */
    reopen: async (next = tail) => {
      stop();
      tail = next;
      stop = observe();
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

export const loadedSequences = (state: NativeConversationState) =>
  inlineConversationEvents(state, state.data!.events).map(({ sequence }) => sequence);
export const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);

/** Holds the next page back until it is released. */
export function heldRead() {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, read: (page: NativeSessionReadResult) => held.then(() => page) };
}
