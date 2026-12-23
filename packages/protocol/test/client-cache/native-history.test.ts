import assert from 'node:assert/strict';
import test from 'node:test';

import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import {
  createGatewayResourceCache,
  type ResourceReadMethod,
  type ResourceReadResult,
} from '../../src/client-cache/index.js';
import {
  findCoalesceSegmentIndex,
  isAutomaticApprovalResolution,
  isInterleavedBackgroundNativeEvent,
  isRoutineTurnCompletedStatus,
  isSettledNonDeniedApprovalResolution,
  nativeEventSubagentId,
  nativeHistoryParams,
  nativeHistoryQuery,
  nativeObservationDependencies,
  nativeSubagentIdFromToolCallId,
  nativeTimeline,
  nativeTimelineRows,
  nativeWork,
  resolveProjectionLastSequences,
  retainNativeMessages,
  sameNativeHistoryIdentity,
} from '../../src/client-cache/native-history.js';
import { readNativeHistory } from '../../src/client-cache/native-history-read.js';
import { parseInteractiveCards } from '../../src/interactive-cards.js';
import type { NativeSessionEvent, NativeSessionReadResult } from '../../src/rpc/native-session.js';
import { Methods } from '../../src/rpc/registry.js';

const session: NativeSessionReadResult['session'] = {
  id: 'session',
  executionNodeId: 'local',
  ownerPrincipalId: 'owner-a',
  profileId: 'profile',
  accountContextId: 'account',
  generation: 'generation',
  nativeSessionId: 'native',
  hostPid: 1,
  runner: 'sample',
  cwd: '/workspace',
  executable: '',
  version: 'sample',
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
};
const event = (sequence: number, text: string, commandId = 'command'): NativeSessionEvent => ({
  sequence,
  text,
  commandId,
  generation: session.generation,
  sessionId: session.id,
  at: '2026-10-23T00:00:00Z',
  type: 'text.delta',
});
const page = (
  events: NativeSessionEvent[],
  cursor = events.at(-1)?.sequence ?? 0,
): NativeSessionReadResult => ({
  session,
  events,
  cursor,
  hasMore: false,
  commands: [],
  pendingRequests: [],
});
const target = { sessionId: session.id, executionNodeId: 'local' };
const signal = () => new AbortController().signal;
const basicController = () => {
  const controller = new AbortController();
  Object.defineProperties(controller.signal, {
    throwIfAborted: { value: undefined },
    reason: { value: undefined },
  });
  return controller;
};

test('a superseded native history page retains loaded messages and retries without a change notice', async () => {
  const query = nativeHistoryQuery(target, 'owner-a');
  class NativeTransport extends ResourceCacheConformanceTransport {
    override async request<T>(
      method: ResourceReadMethod,
      params: unknown,
      signal: AbortSignal,
    ): Promise<ResourceReadResult<T>> {
      const result = await super.request<T>(method, params, signal);
      return {
        ...result,
        resourceState: {
          epoch: 'conformance-epoch',
          dependencies: query.dependencies.map((key) => ({ key, revision: 0 })),
        },
      };
    }
  }
  const transport = new NativeTransport({
    gatewayUrl: 'ws://native-history.test',
    principalId: 'owner-a',
    principalGeneration: 0,
  });
  const capabilities = transport.connection.capabilities;
  assert(capabilities?.resourceChanges);
  transport.setConnection({
    connected: true,
    id: 1,
    capabilities: {
      ...capabilities,
      resourceChanges: { ...capabilities.resourceChanges, observedReads: 1 },
    },
  });
  const cache = createGatewayResourceCache({ transport });
  const stop = cache.observe(query, () => {});
  try {
    const warm = cache.retry(query);
    const saved = { ...page([event(1, 'loaded')]), value: 'saved' };
    (await transport.nextRead()).resolve(saved);
    assert.equal((await warm).status, 'ready');
    const superseded = cache.retry(query);
    (await transport.nextRead()).reject('RESOURCE_OBSERVATION_CHANGED');
    await superseded;
    assert.equal(cache.read(query).status, 'stale');
    assert.equal(cache.read(query).error?.code, 'RESOURCE_OBSERVATION_CHANGED');
    assert.equal(cache.read(query).data?.cursor, 1);
    assert.equal(cache.read(query).data?.events[0].text, 'loaded');
    const followup = await transport.nextRead();
    assert.equal(transport.requestCount, 3);
    followup.resolve({ ...page([event(2, ' fresh')]), value: 'fresh' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(cache.read(query).status, 'ready');
    assert.equal(cache.read(query).data?.cursor, 2);
    assert.equal(nativeTimeline(cache.read(query).data!.events)[0].text, 'loaded fresh');
  } finally {
    stop();
    await cache.dispose();
  }
});

test('200 logical messages retain every fragment of the newest message', () => {
  const events = Array.from({ length: 205 }, (_, i) =>
    event(i + 1, `message-${i}`, `command-${i}`),
  );
  events.push(...Array.from({ length: 500 }, (_, i) => event(206 + i, `${i},`, 'command-204')));
  const saved = retainNativeMessages(events);
  assert.equal(nativeTimeline(saved).length, 200);
  assert.equal(saved[0].commandId, 'command-5');
  assert.equal(
    nativeTimeline(saved).at(-1)?.text,
    'message-204' + Array.from({ length: 500 }, (_, i) => `${i},`).join(''),
  );
  assert.deepEqual(retainNativeMessages(saved), saved);
});

test('a running turn keeps its start through the cache, so its working time can be shown', async () => {
  const at = (
    sequence: number,
    type: NativeSessionEvent['type'],
    extra: Partial<NativeSessionEvent> = {},
  ) => ({
    ...event(sequence, ''),
    type,
    text: undefined,
    at: `2026-10-23T00:00:0${sequence}Z`,
    ...extra,
  });
  const bash = { nativeId: 'tool-1', tool: { name: 'Bash' } };
  const running = [
    at(1, 'command.submitted', { text: 'Run the tests.' }),
    at(2, 'command.accepted'),
    at(3, 'turn.started'),
    at(4, 'tool.started', bash),
  ];
  const result = await readNativeHistory(
    target,
    undefined,
    async () => ({ data: page(running) }),
    signal(),
  );
  assert.deepEqual(nativeWork(result.data.events), {
    since: Date.parse('2026-10-23T00:00:03Z'),
    tool: 'Bash',
  });
  assert.deepEqual(retainNativeMessages(result.data.events), result.data.events);
  const done = retainNativeMessages([
    ...running,
    at(5, 'tool.completed', bash),
    at(6, 'text.delta', { text: 'Done.' }),
    at(7, 'turn.completed'),
  ]);
  assert.equal(nativeWork(done), undefined);
  assert(!done.some((item) => item.type === 'turn.started'), 'a finished turn keeps no start');
  // A host restarted mid-turn cannot continue it.
  assert.equal(nativeWork([...running, at(5, 'session.started')]), undefined);
});

test('keeping the running turn start never reorders tool cards that finished out of order', () => {
  const at = (
    sequence: number,
    type: NativeSessionEvent['type'],
    extra: Partial<NativeSessionEvent> = {},
  ) => ({
    ...event(sequence, ''),
    type,
    text: undefined,
    ...extra,
  });
  const tool = (id: string, name: string) => ({ nativeId: id, tool: { name } });
  // A Task whose nested Bash ends first, then parallel reads that finish in reverse order.
  const events = [
    at(1, 'command.submitted', { text: 'Investigate.' }),
    at(2, 'turn.started'),
    at(3, 'tool.started', tool('task', 'Task')),
    at(4, 'tool.started', tool('bash', 'Bash')),
    at(5, 'tool.completed', tool('bash', 'Bash')),
    at(6, 'tool.completed', tool('task', 'Task')),
    at(7, 'tool.started', tool('a', 'Read')),
    at(8, 'tool.started', tool('b', 'Grep')),
    at(9, 'tool.completed', tool('b', 'Grep')),
    at(10, 'tool.completed', tool('a', 'Read')),
  ];
  const order = (items: NativeSessionEvent[]) => nativeTimeline(items).map((entry) => entry.text);
  const saved = retainNativeMessages(events);
  assert.deepEqual(order(saved), order(events));
  assert.deepEqual(order(saved), ['Investigate.', 'Task', 'Bash', 'Read', 'Grep']);
  assert.deepEqual(retainNativeMessages(saved), saved);
  assert.equal(nativeWork(saved)?.since, Date.parse(events[1].at));
});

test('a snapshot saved by the previous reader is read again from its start, once', async () => {
  const at = (sequence: number, type: NativeSessionEvent['type']) => ({
    ...event(sequence, ''),
    type,
    text: sequence === 1 ? 'Run the tests.' : undefined,
  });
  const history = [at(1, 'command.submitted'), at(2, 'turn.started'), at(3, 'text.delta')];
  // The previous reader dropped turn.started but kept the cursor.
  const saved = {
    ...page([history[0], history[2]], 3),
    historyRead: { pageReadCount: 1, pageAfters: [0] },
  };
  const afters: Array<number | undefined> = [];
  const read = (previous: NativeSessionReadResult) =>
    readNativeHistory(
      target,
      previous,
      async (params) => {
        afters.push(params.after);
        const after = params.after ?? 0;
        return {
          data: page(
            history.filter((item) => item.sequence > after),
            3,
          ),
        };
      },
      signal(),
    );
  const replayed = await read(saved);
  assert.deepEqual(afters, [undefined]);
  assert.equal(nativeWork(replayed.data.events)?.since, Date.parse(history[1].at));
  assert.equal(nativeTimeline(replayed.data.events).length, 2, 'no message twice');
  await read(replayed.data);
  assert.deepEqual(afters, [undefined, 3], 'the replayed snapshot resumes from its cursor');
});

test('a resolved request stays through the cache; a snapshot that dropped it is read again', async () => {
  const at = (
    sequence: number,
    type: NativeSessionEvent['type'],
    extra: Partial<NativeSessionEvent> = {},
  ) => ({
    ...event(sequence, ''),
    type,
    text: undefined,
    ...extra,
  });
  const request = { id: 'request', title: 'Allow runner action?', detail: 'rm -r build' };
  const history = [
    at(1, 'command.submitted', { text: 'Clean up.' }),
    at(2, 'approval.requested', { nativeId: 'native-request', request }),
    at(3, 'approval.resolved', {
      nativeId: 'native-request',
      request,
      response: { decision: 'approve' },
    }),
    at(4, 'turn.completed', { status: 'completed' }),
  ];
  assert.deepEqual(
    retainNativeMessages(history).map((item) => item.sequence),
    [1, 3, 4],
  );
  // The previous reader kept no resolutions, but kept the cursor.
  const saved = {
    ...page([history[0], history[3]], 4),
    historyRead: { pageReadCount: 1, pageAfters: [0], projection: 2 },
  };
  const afters: Array<number | undefined> = [];
  const replayed = await readNativeHistory(
    target,
    saved,
    async (params) => {
      afters.push(params.after);
      const after = params.after ?? 0;
      return {
        data: page(
          history.filter((item) => item.sequence > after),
          4,
        ),
      };
    },
    signal(),
  );
  assert.deepEqual(afters, [undefined]);
  assert.deepEqual(
    nativeTimeline(replayed.data.events).map(({ kind, text }) => [kind, text]),
    [
      ['user', 'Clean up.'],
      ['resolution', 'Approved: rm -r build'],
      ['status', 'Turn completed'],
    ],
  );
});

test('a finished tool keeps its key through the cache, so a card the reader opened stays open', () => {
  const at = (
    sequence: number,
    type: NativeSessionEvent['type'],
    extra: Partial<NativeSessionEvent> = {},
  ) => ({
    ...event(sequence, ''),
    type,
    text: undefined,
    ...extra,
  });
  const bash = { nativeId: 'tool-1', tool: { name: 'Bash' } };
  const running = [at(1, 'command.submitted', { text: 'Run it.' }), at(2, 'tool.started', bash)];
  const keyOf = (events: NativeSessionEvent[]) =>
    nativeTimeline(events).find((e) => e.kind === 'tool')?.key;
  assert.equal(keyOf(retainNativeMessages(running)), 2);
  const finished = retainNativeMessages([
    ...running,
    at(3, 'text.delta', { text: 'ok' }),
    at(4, 'tool.completed', bash),
  ]);
  assert.equal(keyOf(finished), 2);
  assert.equal(
    nativeTimeline(finished).find((e) => e.kind === 'tool')?.event.type,
    'tool.completed',
  );
  assert.deepEqual(retainNativeMessages(finished), finished);
});

test('cursor pages merge into one complete observation and keep the conservative stamp', async () => {
  const calls: number[] = [];
  const result = await readNativeHistory(
    target,
    undefined,
    async (params) => {
      const after = params.after ?? 0;
      calls.push(after);
      return {
        data: { ...page([event(after + 1, after ? 'second' : 'first')]), hasMore: !after },
        resourceState: {
          epoch: 'epoch',
          dependencies: [
            {
              key: {
                family: 'native-session',
                nodeId: 'local',
                ownerId: 'owner-a',
                sessionId: 'session',
              },
              revision: after ? 9 : 3,
            },
          ],
        },
      };
    },
    signal(),
  );
  assert.deepEqual(calls, [0, 1]);
  assert.equal(result.data.cursor, 2);
  assert.equal(result.data.hasMore, false);
  assert.equal(nativeTimeline(result.data.events)[0].text, 'firstsecond');
  assert.equal(result.resourceState?.dependencies[0].revision, 3);
});

test('saved absolute cursor resumes without replaying old fragments or commands', async () => {
  const previous = page([event(1, 'old')], 100);
  let calls = 0;
  const result = await readNativeHistory(
    target,
    previous,
    async (params) => {
      calls++;
      assert.equal(params.after, 100);
      return { data: page([event(101, 'new')]) };
    },
    signal(),
  );
  assert.equal(calls, 1);
  assert.equal(result.data.cursor, 101);
  assert.equal(nativeTimeline(result.data.events)[0].text, 'oldnew');
});

test('session, owner, account/profile, generation and lease replacement never inherit saved history', async () => {
  const previous = page([event(1, 'private')]);
  for (const field of [
    'id',
    'executionNodeId',
    'ownerPrincipalId',
    'profileId',
    'accountContextId',
    'nativeSessionId',
    'generation',
    'workerLeaseId',
  ] as const) {
    const next = { ...page([]), session: { ...session, [field]: 'replacement' } };
    assert.equal(sameNativeHistoryIdentity(previous, next), false);
    await assert.rejects(
      readNativeHistory(target, previous, async () => ({ data: next }), signal()),
      (error: unknown) => (error as { code: string }).code === 'NOT_FOUND',
    );
  }
});

test('missing/deleted sessions preserve the refusal for the shared cache eviction path', async () => {
  await assert.rejects(
    readNativeHistory(
      target,
      page([event(1, 'private')]),
      async () => {
        throw Object.assign(new Error('Removed by authorized lookup'), { code: 'NOT_FOUND' });
      },
      signal(),
    ),
    (error: unknown) => (error as { code: string }).code === 'NOT_FOUND',
  );
});

test('held late page is ignored after cancellation and cannot start another page', async () => {
  const controller = new AbortController();
  let release!: (value: { data: NativeSessionReadResult }) => void;
  let calls = 0;
  const result = readNativeHistory(
    target,
    undefined,
    () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    controller.signal,
  );
  controller.abort();
  release({ data: { ...page([event(1, 'late private text')]), hasMore: true } });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('basic AbortSignal drains pages without throwIfAborted or reason', async () => {
  const controller = basicController();
  const calls: number[] = [];
  const result = await readNativeHistory(
    target,
    undefined,
    async (params) => {
      const after = params.after ?? 0;
      calls.push(after);
      return { data: { ...page([event(after + 1, 'text')]), hasMore: !after } };
    },
    controller.signal,
  );
  assert.deepEqual(calls, [0, 1]);
  assert.equal(result.data.cursor, 2);
});

test('a basic signal aborted before reading refuses without a request', async () => {
  const controller = basicController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    readNativeHistory(
      target,
      undefined,
      async () => {
        calls++;
        return { data: page([]) };
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(calls, 0);
});

test('a basic signal aborted during I/O drops the reply and cannot drain another page', async () => {
  const controller = basicController();
  let calls = 0;
  await assert.rejects(
    readNativeHistory(
      target,
      undefined,
      async () => {
        calls++;
        controller.abort();
        return { data: { ...page([event(1, 'late private text')]), hasMore: true } };
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(calls, 1);
});

test('a modern signal preserves its explicit cancellation reason', async () => {
  const controller = new AbortController();
  const reason = new Error('The owner changed');
  controller.abort(reason);
  await assert.rejects(
    readNativeHistory(target, undefined, async () => ({ data: page([]) }), controller.signal),
    (error: unknown) => error === reason,
  );
});

test('cursor variants cannot consume the ten-session retention policy', () => {
  for (const variant of [{ after: 1 }, { limit: 200 }, { cursor: 2 }])
    assert.throws(() => nativeHistoryParams({ ...target, ...variant }), /cursors/);
  assert.deepEqual(nativeHistoryParams({ sessionId: 'session' }), target);
  const query = nativeHistoryQuery(target, 'owner-a');
  assert.equal(query.persisted, true);
  assert.equal(query.retention?.maxEntries, 10);
  assert.equal(query.id.includes('after'), false);
});

test('two readers and admin use distinct authorized native/profile key scopes', () => {
  for (const method of [
    Methods.NATIVE_SESSION_READ,
    Methods.NATIVE_SESSION_LIST,
    Methods.NATIVE_PROFILE_LIST,
  ]) {
    const owners = ['owner-a', 'owner-b', 'admin'].map((owner) =>
      nativeObservationDependencies(method, target, owner),
    );
    assert.notDeepEqual(owners[0], owners[1]);
    assert.notDeepEqual(owners[0], owners[2]);
    assert.throws(() => nativeObservationDependencies(method, target, ''), /authenticated owner/);
  }
});

test('released worker boundaries cannot grow or silently transfer to a successor', async () => {
  const worker = {
    runId: 'run',
    contextId: 'context',
    leaseId: 'lease',
    generation: session.generation,
  };
  const previous = {
    ...page([event(1, 'task history')]),
    session: { ...session, workerLeaseId: 'lease' },
    scope: { leaseId: 'lease', startAfter: 0, endAt: 1, released: true },
  };
  await assert.rejects(
    readNativeHistory(
      { ...target, worker },
      previous,
      async () => ({
        data: { ...previous, scope: { ...previous.scope, endAt: 2, released: false } },
      }),
      signal(),
    ),
    /boundaries/,
  );
});

// These integration cases require the parent-owned cache/registry delta. They exercise the
// existing store and lifecycle boundary rather than a second transcript storage implementation.
import { createGatewayResourceCache } from '../../src/client-cache/cache.js';
import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import type { ResourceReadMethod } from '../../src/client-cache/registry.js';
import {
  createMemoryResourceStore,
  type ResourceStoreScope,
} from '../../src/client-cache/store.js';
import type { ResourceReadResult } from '../../src/client-cache/types.js';

interface HeldNativeRead {
  params: unknown;
  signal: AbortSignal;
  resolve(value: NativeSessionReadResult, revision?: number): void;
  reject(code: string): void;
}
class NativeTransport extends ResourceCacheConformanceTransport {
  constructor(scope: ResourceStoreScope) {
    super(scope);
    const capabilities = this.connection.capabilities!;
    this.connection.capabilities = {
      ...capabilities,
      resourceChanges: {
        ...capabilities.resourceChanges!,
        observedReads: 1,
      },
    };
  }
  private queue: HeldNativeRead[] = [];
  private waiting?: (read: HeldNativeRead) => void;
  override request<T>(
    _method: ResourceReadMethod,
    params: unknown,
    signal: AbortSignal,
  ): Promise<ResourceReadResult<T>> {
    this.requestCount++;
    return new Promise((resolve, reject) => {
      const read: HeldNativeRead = {
        params,
        signal,
        resolve: (data, revision = 0) =>
          resolve({
            data: data as T,
            resourceState: {
              epoch: 'conformance-epoch',
              dependencies: nativeObservationDependencies(
                Methods.NATIVE_SESSION_READ,
                params,
                this.connection.scope.principalId!,
              ).map((key) => ({ key, revision })),
            },
          }),
        reject: (code) => reject(Object.assign(new Error(code), { code })),
      };
      if (this.waiting) {
        const receive = this.waiting;
        this.waiting = undefined;
        receive(read);
      } else this.queue.push(read);
    });
  }
  nextNative(): Promise<HeldNativeRead> {
    const read = this.queue.shift();
    if (read) return Promise.resolve(read);
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }
}
const storeScope = {
  gatewayUrl: 'ws://native-history.invalid/',
  profileId: 'profile',
  principalId: 'owner-a',
  principalGeneration: 0,
};

test('several observers share the history read and reconnect performs no command replay', async () => {
  const transport = new NativeTransport(storeScope);
  transport.setConnection({ connected: true, id: 1 });
  const cache = createGatewayResourceCache({ transport });
  const query = nativeHistoryQuery(target, 'owner-a');
  const stops = [cache.observe(query, () => {}), cache.observe(query, () => {})];
  try {
    const read = await transport.nextNative();
    const ready = cache.retry(query);
    read.resolve(page([event(1, 'private')]));
    assert.equal((await ready).status, 'ready');
    assert.equal(transport.requestCount, 1);
    transport.setConnection({ connected: false }, 'network');
    assert.equal(cache.read(query).status, 'stale');
    assert.equal(cache.read(query).data?.events[0].text, 'private');
    transport.setConnection({ connected: true, id: 2 });
    const next = await transport.nextNative();
    assert.equal((next.params as { after: number }).after, 1);
    const settled = cache.retry(query);
    next.resolve(page([], 1));
    assert.equal((await settled).status, 'ready');
    assert.equal(transport.requestCount, 2);
  } finally {
    stops.forEach((stop) => stop());
    await cache.dispose();
  }
});

test('history stays actionable while a change rereads it; failed and offline history waits', async () => {
  const transport = new NativeTransport(storeScope);
  transport.setConnection({ connected: true, id: 1 });
  const cache = createGatewayResourceCache({ transport });
  const query = nativeHistoryQuery(target, 'owner-a');
  const stop = cache.observe(query, () => {});
  const change = (revision: number) =>
    transport.publish({
      version: 1,
      epoch: 'conformance-epoch',
      changes: [{ key: query.dependencies[0], revision, kind: 'updated' }],
    });
  const canAct = () => {
    const state = cache.read(query);
    return nativeHistoryCanAct(state, state.data, transport.connection.connected);
  };
  const reread = async (settle: (read: HeldNativeRead) => void) => {
    const read = await transport.nextNative();
    const settled = cache.retry(query);
    settle(read);
    await settled;
  };
  try {
    await reread((read) => read.resolve(page([event(1, 'first')])));
    assert(canAct());

    change(1);
    assert.equal(cache.read(query).status, 'stale');
    assert(canAct(), 'a change notice keeps current history actionable');
    await reread((read) => {
      change(2);
      read.resolve(page([event(2, 'second')]), 1);
    });
    assert.equal(cache.read(query).status, 'stale');
    assert(canAct(), 'a reply that trails a write made during its read stays actionable');
    await reread((read) => read.resolve(page([event(3, 'third')]), 2));
    assert.equal(cache.read(query).status, 'ready');

    change(3);
    await reread((read) => read.reject('RESOURCE_OBSERVATION_CHANGED'));
    assert(canAct(), 'a read superseded by a newer write still trails only that write');

    change(4);
    await reread((read) => read.reject('NATIVE_SOURCE_UNAVAILABLE'));
    assert.equal(cache.read(query).status, 'stale');
    assert(!canAct(), 'a failed reread waits for a current read');

    const recovered = cache.retry(query);
    (await transport.nextNative()).resolve(page([event(4, 'fourth')]), 4);
    assert.equal((await recovered).status, 'ready');
    transport.setConnection({ connected: false }, 'network');
    assert.equal(cache.read(query).status, 'stale');
    assert(!canAct(), 'offline history waits for a current read');
    transport.setConnection({ connected: true, id: 2 });
    assert(canAct(), 'after reconnecting, the due reread does not lock input, as for held lists');
  } finally {
    stop();
    await cache.dispose();
  }
});

test('eleven opened sessions persist ten canonical histories; cold data keeps original age', async () => {
  const transport = new NativeTransport(storeScope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const savedStore = createMemoryResourceStore();
  let lastQuery = nativeHistoryQuery(target, 'owner-a');
  try {
    for (let i = 0; i < 11; i++) {
      lastQuery = nativeHistoryQuery({ ...target, sessionId: `session-${i}` }, 'owner-a');
      const ready = cache.retry(lastQuery);
      const read = await transport.nextNative();
      read.resolve({ ...page([]), session: { ...session, id: `session-${i}` } });
      assert.equal((await ready).status, 'ready');
    }
    const entries = await store.listQueries();
    assert.equal(entries.length, 10);
    assert(
      !entries.some(
        (entry) =>
          entry.id === nativeHistoryQuery({ ...target, sessionId: 'session-0' }, 'owner-a').id,
      ),
    );
    await savedStore.setMetadata((await store.getMetadata())!);
    for (const entry of entries) await savedStore.putQuery((await store.getQuery(entry.id))!);
    const original = (await store.getQuery(lastQuery.id))!;
    await cache.dispose();
    const offline = new NativeTransport(storeScope);
    const cold = createGatewayResourceCache({ transport: offline, store: savedStore });
    try {
      const restored = await cold.retry(lastQuery);
      assert.equal(restored.status, 'stale');
      assert(
        !nativeHistoryCanAct(restored, restored.data, true),
        'saved history waits for a live read',
      );
      assert.equal(restored.observedAt, original.observedAt);
      assert.deepEqual(restored.data, original.data);
      assert.equal(offline.requestCount, 0);
    } finally {
      await cold.dispose();
    }
  } finally {
    await cache.dispose();
  }
});

test('authority retirement fences a held reply and authorized not-found evicts saved history', async () => {
  const transport = new NativeTransport(storeScope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const query = nativeHistoryQuery(target, 'owner-a');
  try {
    const first = cache.retry(query);
    (await transport.nextNative()).resolve(page([event(1, 'private')]));
    await first;
    const removed = cache.retry(query);
    (await transport.nextNative()).reject('NOT_FOUND');
    assert.equal((await removed).data, undefined);
    assert.equal(await store.getQuery(query.id), undefined);
    const pending = cache.retry(query);
    const held = await transport.nextNative();
    transport.setConnection({ connected: false }, 'sign-out');
    held.resolve(page([event(1, 'late private')]));
    await pending;
    assert.equal(cache.read(query).data, undefined);
    assert.equal(held.signal.aborted, true);
  } finally {
    await cache.dispose();
  }
});

import {
  nativeHistoryStorageId,
  storedNativeHistoryMatches,
} from '../../src/client-cache/native-history.js';
test('lease variants share one durable session entry but cannot hydrate each other', () => {
  const worker = {
    runId: 'run',
    contextId: 'context',
    generation: session.generation,
    leaseId: 'first',
  };
  const first = nativeHistoryQuery({ ...target, worker }, 'owner-a');
  const second = nativeHistoryQuery(
    { ...target, worker: { ...worker, leaseId: 'second' } },
    'owner-a',
  );
  assert.notEqual(first.id, second.id);
  assert.equal(nativeHistoryStorageId(first), nativeHistoryStorageId(second));
  const saved = {
    ...page([]),
    session: { ...session, workerManaged: true, workerLeaseId: 'first' },
    scope: { leaseId: 'first', startAfter: 0, endAt: 0, released: true },
  };
  assert(storedNativeHistoryMatches({ ...target, worker }, saved));
  assert(
    !storedNativeHistoryMatches(target, saved),
    'Managed history cannot hydrate a standalone target',
  );
  assert(
    !storedNativeHistoryMatches({ ...target, worker }, page([])),
    'Standalone history cannot hydrate a managed target',
  );
  assert(
    !storedNativeHistoryMatches({ ...target, worker: { ...worker, leaseId: 'second' } }, saved),
  );
});

import {
  nativeHistoryCanAct,
  nativeHistoryCanSend,
} from '../../src/client-cache/native-history.js';
test('cold, saved, unsupported and replaced rendered snapshots disable real command eligibility', () => {
  const saved = page([event(1, 'saved')]);
  const now = Date.parse('2026-10-30T00:00:00Z');
  const resourceState = { epoch: 'epoch', dependencies: [] };
  for (const status of ['loading', 'error', 'unsupported'] as const)
    assert(!nativeHistoryCanAct({ status, data: saved, resourceState }, saved, true, now));
  const ready = { status: 'ready' as const, data: saved, resourceState };
  assert(!nativeHistoryCanAct(ready, saved, false, now));
  assert(!nativeHistoryCanAct({ ...ready, data: { ...saved } }, saved, true, now));
  assert(nativeHistoryCanAct(ready, saved, true, now));
  // A reread that is only due keeps input usable; saved data does not.
  const due = { status: 'stale' as const, data: saved, resourceState, observedAt: now };
  assert(nativeHistoryCanAct(due, saved, true, now));
  assert(!nativeHistoryCanAct(due, saved, false, now));
  assert(!nativeHistoryCanAct({ status: 'stale', data: saved }, saved, true, now), 'restored');
  const failed = { code: 'NATIVE_SOURCE_UNAVAILABLE', message: 'unavailable' };
  assert(!nativeHistoryCanAct({ ...due, error: failed }, saved, true, now));
  const superseded = {
    ...due,
    error: { code: 'RESOURCE_OBSERVATION_CHANGED', message: 'changed' },
  };
  assert(nativeHistoryCanAct(superseded, saved, true, now + 59_999));
  assert(!nativeHistoryCanAct(superseded, saved, true, now + 60_000));
});

test('turn status records do not consume the 200 logical message allowance', () => {
  const events: NativeSessionEvent[] = [];
  for (let i = 0; i < 205; i++) {
    events.push(event(i * 2 + 1, `answer-${i}`, `command-${i}`));
    events.push({
      ...event(i * 2 + 2, '', `command-${i}`),
      type: 'turn.completed',
      status: 'completed',
    });
  }
  const saved = nativeTimeline(retainNativeMessages(events));
  assert.equal(saved.filter((entry) => entry.kind === 'assistant').length, 200);
  assert.equal(saved.find((entry) => entry.kind === 'assistant')?.text, 'answer-5');
});

test('tool events do not consume the 200 conversation message allowance', () => {
  const events: NativeSessionEvent[] = [];
  for (let i = 0; i < 205; i++) {
    const command = `command-${i}`;
    events.push(event(events.length + 1, `message-${i}`, command));
    events.push({
      ...event(events.length + 1, '', command),
      type: 'tool.started',
      nativeId: `tool-${i}`,
      tool: { name: 'read_file' },
    });
    events.push({
      ...event(events.length + 1, '', command),
      type: 'tool.completed',
      nativeId: `tool-${i}`,
      tool: { name: 'read_file' },
    });
  }
  const retained = nativeTimeline(retainNativeMessages(events));
  assert.equal(retained.filter((entry) => entry.kind === 'assistant').length, 200);
  assert.equal(retained[0].event.commandId, 'command-5');
});

test('a newer read while a turn streams refuses an answer on the old snapshot, not a message', () => {
  const now = Date.parse('2026-10-30T00:00:00Z');
  const resourceState = { epoch: 'epoch', dependencies: [] };
  const rendered = page([event(1, 'counting')]);
  const read = (data: NativeSessionReadResult) => ({
    status: 'ready' as const,
    data,
    resourceState,
  });
  // The worker kept streaming: the cache holds a newer read than the one on screen.
  const newer = read(page([event(1, 'counting'), event(2, ' on')]));
  assert(!nativeHistoryCanAct(newer, rendered, true, now));
  assert(nativeHistoryCanSend(newer, rendered, true, now));
  // Another conversation by now: resumed, another worker lease, or the task released.
  const resumed = read({
    ...newer.data,
    session: { ...newer.data.session, generation: 'resumed' },
  });
  assert(!nativeHistoryCanSend(resumed, rendered, true, now), 'resumed generation');
  const leased = read({ ...newer.data, session: { ...newer.data.session, workerLeaseId: 'next' } });
  assert(!nativeHistoryCanSend(leased, rendered, true, now), 'another lease');
  const scope = { leaseId: 'lease', startAfter: 0, endAt: 9, released: true };
  const released = read({ ...newer.data, scope });
  assert(
    !nativeHistoryCanSend(
      released,
      { ...rendered, scope: { ...scope, released: false } },
      true,
      now,
    ),
  );
  // Saved, offline or incomplete history still waits.
  assert(
    !nativeHistoryCanSend({ status: 'stale', data: rendered }, rendered, true, now),
    'restored',
  );
  assert(!nativeHistoryCanSend(newer, rendered, false, now));
  assert(!nativeHistoryCanSend(read({ ...newer.data, hasMore: true }), rendered, true, now));
});

test('automatic ACP permissions have a known audited resolution without a pending prompt', () => {
  const resolved: NativeSessionEvent = {
    ...event(1, ''),
    type: 'approval.resolved',
    nativeId: 'number:71',
    request: { id: 'request', title: 'Write note.txt' },
    data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
  };
  const rows = nativeTimeline([resolved]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'resolution');
  assert.equal(rows[0].text, 'Automatically approved (bypass): Write note.txt');
});

test('a journaled final tool correction updates the existing timeline card', () => {
  const started: NativeSessionEvent = {
    ...event(1, ''),
    type: 'tool.started',
    nativeId: 'edit',
    tool: {
      name: 'Edit',
      status: 'in_progress',
      diffs: [{ path: 'note.txt', oldText: 'before', newText: 'optimistic' }],
    },
  };
  const completed: NativeSessionEvent = {
    ...started,
    sequence: 2,
    type: 'tool.completed',
    tool: { ...started.tool!, status: 'completed' },
  };
  const corrected: NativeSessionEvent = {
    ...completed,
    sequence: 3,
    tool: {
      ...completed.tool!,
      diffs: [{ path: 'note.txt', oldText: 'whole before', newText: 'whole after' }],
    },
  };
  const rows = nativeTimeline([started, completed, corrected]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 1);
  assert.deepEqual(rows[0].event.tool?.diffs, corrected.tool?.diffs);
});

test('approval and status predicates distinguish automatic approvals, denials, questions, and terminal errors', () => {
  const autoApproved: NativeSessionEvent = {
    ...event(1, ''),
    type: 'approval.resolved',
    request: { id: 'req-auto', title: 'Run ls' },
    data: { automatic: true, decision: 'approve', approvalMode: 'bypass' },
  };
  const humanApproved: NativeSessionEvent = {
    ...event(2, ''),
    type: 'approval.resolved',
    request: { id: 'req-human', title: 'Run git status' },
    response: { decision: 'approve' },
  };
  const humanDenied: NativeSessionEvent = {
    ...event(3, ''),
    type: 'approval.resolved',
    request: { id: 'req-deny', title: 'Run rm -rf' },
    response: { decision: 'deny' },
  };
  const policyRejected: NativeSessionEvent = {
    ...event(4, ''),
    type: 'approval.resolved',
    request: { id: 'req-reject', title: 'Write /etc/hosts' },
    data: { automatic: true, decision: 'reject' },
  };
  const answeredQuestion: NativeSessionEvent = {
    ...event(5, ''),
    type: 'approval.resolved',
    request: {
      id: 'req-q',
      title: 'Pick target',
      questions: [{ id: 'q1', prompt: 'Which target?', options: [{ label: 'A' }] }],
    },
    response: { answers: { q1: ['A'] } },
  };
  const routineDone: NativeSessionEvent = {
    ...event(6, ''),
    type: 'turn.completed',
    status: 'completed',
  };
  const failedDone: NativeSessionEvent = {
    ...event(7, ''),
    type: 'turn.completed',
    status: 'failed',
  };
  const interruptedDone: NativeSessionEvent = {
    ...event(8, ''),
    type: 'turn.completed',
    status: 'interrupted',
  };
  const closedSession: NativeSessionEvent = {
    ...event(9, ''),
    type: 'session.closed',
    status: 'completed',
  };
  const runnerError: NativeSessionEvent = {
    ...event(10, 'Runner crashed'),
    type: 'error',
  };
  const escalatedResolution: NativeSessionEvent = {
    ...event(11, ''),
    type: 'approval.resolved',
    request: { id: 'req-esc', kind: 'approval', title: 'Escalated command' },
    data: { decision: 'escalate' },
  };

  const entries = nativeTimeline([
    autoApproved,
    humanApproved,
    humanDenied,
    policyRejected,
    answeredQuestion,
    routineDone,
    failedDone,
    interruptedDone,
    closedSession,
    runnerError,
    escalatedResolution,
  ]);

  assert.equal(isAutomaticApprovalResolution(entries[0]!), true);
  assert.equal(isAutomaticApprovalResolution(entries[1]!), false);
  assert.equal(isAutomaticApprovalResolution(entries[2]!), false);
  assert.equal(isAutomaticApprovalResolution(entries[3]!), false);
  assert.equal(isAutomaticApprovalResolution(entries[4]!), false);
  assert.equal(isAutomaticApprovalResolution(entries[10]!), false);

  assert.equal(isSettledNonDeniedApprovalResolution(entries[0]!), true);
  assert.equal(isSettledNonDeniedApprovalResolution(entries[1]!), true);
  assert.equal(isSettledNonDeniedApprovalResolution(entries[2]!), false);
  assert.equal(isSettledNonDeniedApprovalResolution(entries[3]!), false);
  assert.equal(isSettledNonDeniedApprovalResolution(entries[4]!), false);
  assert.equal(isSettledNonDeniedApprovalResolution(entries[10]!), false);

  assert.equal(isRoutineTurnCompletedStatus(entries[5]!), true);
  assert.equal(isRoutineTurnCompletedStatus(entries[6]!), false);
  assert.equal(isRoutineTurnCompletedStatus(entries[7]!), false);
  assert.equal(isRoutineTurnCompletedStatus(entries[8]!), false);
  assert.equal(isRoutineTurnCompletedStatus(entries[9]!), false);
});

test('nativeTimelineRows folds automatic bypass approvals inside the work fold without inflating tool counts', () => {
  const at = (sequence: number, extra: Partial<NativeSessionEvent>): NativeSessionEvent => ({
    ...event(sequence, ''),
    at: new Date(Date.UTC(2026, 10, 1, 10, 0, sequence * 2)).toISOString(),
    ...extra,
  });
  const events: NativeSessionEvent[] = [
    at(1, { type: 'command.submitted', text: 'Check fleet' }),
    at(2, {
      type: 'tool.started',
      nativeId: 't1',
      tool: { name: 'Read', kind: 'file-read', paths: ['a.ts'], status: 'in_progress' },
    }),
    at(3, {
      type: 'approval.resolved',
      request: { id: 'a1', title: 'Read a.ts' },
      data: { automatic: true, decision: 'approve', approvalMode: 'bypass' },
    }),
    at(4, {
      type: 'tool.completed',
      nativeId: 't1',
      tool: { name: 'Read', kind: 'file-read', paths: ['a.ts'], status: 'completed' },
    }),
    at(5, {
      type: 'approval.resolved',
      request: { id: 'h1', title: 'Run git status' },
      response: { decision: 'approve' },
    }),
    at(6, {
      type: 'approval.resolved',
      request: { id: 'd1', title: 'Run rm -rf' },
      response: { decision: 'deny' },
    }),
    at(7, { type: 'text.delta', text: 'Done.' }),
    at(8, { type: 'turn.completed', status: 'completed' }),
  ];

  const rows = nativeTimelineRows(nativeTimeline(events));
  const work = rows.find((row) => row.kind === 'work');
  assert.ok(work && work.kind === 'work');
  assert.equal(work.label, 'Worked for 14s · 1 tool');
  assert.deepEqual(work.tools, [2]);

  const autoRow = rows.find((row) => row.kind === 'entry' && row.key === 3);
  const humanRow = rows.find((row) => row.kind === 'entry' && row.key === 5);
  const deniedRow = rows.find((row) => row.kind === 'entry' && row.key === 6);
  assert.equal(autoRow?.kind === 'entry' && autoRow.fold, work.key);
  assert.equal(humanRow?.kind === 'entry' && humanRow.fold, undefined);
  assert.equal(deniedRow?.kind === 'entry' && deniedRow.fold, undefined);
});

test('subagent helpers distinguish foreign subagent UUID toolCallIds from parent calls', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const parentUuid = '1accf506-5169-4f48-a3a1-004afe4c6c3b';
  assert.equal(
    nativeSubagentIdFromToolCallId(`${subagentUuid}:call_11271362882505313930`),
    subagentUuid,
  );
  assert.equal(
    nativeSubagentIdFromToolCallId(`${parentUuid}:call_1`, parentUuid),
    undefined,
    'parent session UUID prefix must never be treated as a foreign subagent',
  );
  assert.equal(nativeSubagentIdFromToolCallId('call_12685962102560705921'), undefined);
  assert.equal(nativeSubagentIdFromToolCallId(undefined), undefined);

  const subTool: NativeSessionEvent = {
    ...event(1, ''),
    type: 'tool.started',
    nativeId: `${subagentUuid}:call_1`,
  };
  const parentTool: NativeSessionEvent = {
    ...event(2, ''),
    type: 'tool.started',
    nativeId: 'call_1',
  };
  const legacyAutoApproval: NativeSessionEvent = {
    ...event(3, ''),
    type: 'approval.resolved',
    request: { id: 'req-1', title: 'Run cmd' },
    data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
  };
  const explicitParentAutoApproval: NativeSessionEvent = {
    ...event(4, ''),
    type: 'approval.resolved',
    request: { id: 'req-2', title: 'Run parent cmd' },
    data: { decision: 'approve', automatic: true, approvalMode: 'bypass', toolCallId: 'call_1' },
  };
  const explicitSubagentApproval: NativeSessionEvent = {
    ...event(5, ''),
    type: 'approval.resolved',
    request: { id: 'req-3', title: 'Run subagent cmd' },
    data: {
      decision: 'approve',
      toolCallId: `${subagentUuid}:call_1`,
      subagentId: subagentUuid,
    },
  };
  const manualParentApproval: NativeSessionEvent = {
    ...event(6, ''),
    type: 'approval.resolved',
    request: { id: 'req-4', title: 'Manual approve' },
    response: { decision: 'approve' },
  };
  const workerLaunchAutoApproval: NativeSessionEvent = {
    ...event(7, ''),
    type: 'approval.resolved',
    request: { id: 'req-5', title: 'Worker policy approve' },
    data: { decision: 'approve', automatic: true, policy: 'worker-launch' },
  };
  const adapterProvenParentTool: NativeSessionEvent = {
    ...event(8, ''),
    sessionId: parentUuid,
    type: 'tool.started',
    // Distinct provider nativeSessionId prefix, already resolved as parent (`subagentId: null`) by adapter.
    nativeId: '11111111-2222-3333-4444-555555555555:call_parent',
    data: { subagentId: null },
  };

  assert.equal(nativeEventSubagentId(subTool), subagentUuid);
  assert.equal(nativeEventSubagentId(parentTool), undefined);
  assert.equal(nativeEventSubagentId(explicitSubagentApproval), subagentUuid);
  assert.equal(nativeEventSubagentId(adapterProvenParentTool), undefined);

  assert.equal(isInterleavedBackgroundNativeEvent(subTool), true);
  assert.equal(isInterleavedBackgroundNativeEvent(parentTool), false);
  assert.equal(isInterleavedBackgroundNativeEvent(legacyAutoApproval), true);
  assert.equal(isInterleavedBackgroundNativeEvent(explicitParentAutoApproval), false);
  assert.equal(isInterleavedBackgroundNativeEvent(explicitSubagentApproval), true);
  assert.equal(isInterleavedBackgroundNativeEvent(manualParentApproval), false);
  assert.equal(isInterleavedBackgroundNativeEvent(workerLaunchAutoApproval), false);
  assert.equal(isInterleavedBackgroundNativeEvent(adapterProvenParentTool), false);

  assert.deepEqual(
    resolveProjectionLastSequences(
      [
        event(1, 'hello world'),
        { ...subTool, sequence: 2 },
        { ...legacyAutoApproval, sequence: 3 },
        { ...parentTool, sequence: 5 },
      ],
      5,
      undefined,
      { 1: 4 },
    ),
    [4, 2, 4, 5],
  );

  assert.equal(
    findCoalesceSegmentIndex(
      [event(1, 'hello '), subTool, legacyAutoApproval],
      event(4, 'world'),
      (e) => e,
    ),
    0,
  );
  assert.equal(
    findCoalesceSegmentIndex([event(1, 'hello '), parentTool], event(3, 'world'), (e) => e),
    -1,
  );
});

test('nativeTimeline coalesces assistant text and visual farmslot-card across interleaved subagent tool events while splitting on parent tools', () => {
  const subagentA = 'de3404a2-6ce7-4c18-84ab-8f0c0a69a5eb';
  const subagentB = '6b2c6e0c-0d70-4410-9887-aa6fc2d85cf0';
  const at = (sequence: number, extra: Partial<NativeSessionEvent>): NativeSessionEvent => ({
    ...event(sequence, ''),
    at: new Date(Date.UTC(2026, 11, 4, 7, 6, sequence)).toISOString(),
    ...extra,
  });

  const events: NativeSessionEvent[] = [
    at(1, { type: 'command.submitted', text: 'Show golden bank visual card' }),
    at(2, { type: 'thinking.delta', text: 'Designing card ' }),
    at(3, {
      type: 'tool.started',
      nativeId: `${subagentA}:call_100`,
      tool: { name: 'rg -n foo', kind: 'command', status: 'pending' },
    }),
    at(4, {
      type: 'approval.resolved',
      nativeId: 'string:194',
      request: { id: 'r1', title: 'rg -n foo' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    }),
    at(5, {
      type: 'tool.completed',
      nativeId: `${subagentA}:call_100`,
      tool: { name: 'rg -n foo', kind: 'command', status: 'completed', output: 'ok' },
    }),
    at(6, { type: 'thinking.delta', text: 'with 15 tickets.' }),
    at(7, {
      type: 'text.delta',
      text: 'Here is the Golden Eval Bank:\n\n```farmslot-card\n{\n  "version": 1,\n  "kind": "visual",\n  "title": "Golden Eval Bank",\n  "html": "<div class=\\"hero\\">15 PRs',
    }),
    at(8, {
      type: 'tool.started',
      nativeId: `${subagentB}:call_6857`,
      tool: { name: 'ls packages/protocol', kind: 'command', status: 'pending' },
    }),
    at(9, {
      type: 'approval.resolved',
      nativeId: 'string:198',
      request: { id: 'r2', title: 'ls packages/protocol' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    }),
    at(10, {
      type: 'tool.completed',
      nativeId: `${subagentB}:call_6857`,
      tool: { name: 'ls packages/protocol', kind: 'command', status: 'completed', output: 'done' },
    }),
    at(11, {
      type: 'text.delta',
      text: ' across 3 teams</div>"\n}\n```\n\nLet me check one more thing.',
    }),
    // Real parent tool call MUST start a separate assistant entry afterwards.
    at(12, {
      type: 'tool.started',
      nativeId: 'call_999',
      tool: { name: 'read_file', kind: 'file-read', paths: ['README.md'], status: 'in_progress' },
    }),
    at(13, {
      type: 'tool.completed',
      nativeId: 'call_999',
      tool: { name: 'read_file', kind: 'file-read', paths: ['README.md'], status: 'completed' },
    }),
    at(14, { type: 'text.delta', text: 'Follow-up after parent tool.' }),
    at(15, { type: 'turn.completed', status: 'completed' }),
  ];

  // Incremental streaming maintains referential stability for unchanged entries while updating coalesced text.
  const firstHalf = nativeTimeline(events.slice(0, 10), { includeThinking: true });
  const full = nativeTimeline(events, firstHalf, { includeThinking: true });

  const thinkingEntries = full.filter((entry) => entry.kind === 'thinking');
  assert.equal(thinkingEntries.length, 1);
  assert.equal(thinkingEntries[0]!.text, 'Designing card with 15 tickets.');

  const assistantEntries = full.filter((entry) => entry.kind === 'assistant');
  assert.equal(assistantEntries.length, 2);
  assert.equal(assistantEntries[1]!.text, 'Follow-up after parent tool.');

  const segments = parseInteractiveCards(assistantEntries[0]!.text);
  const visualSegment = segments.find((segment) => segment.type === 'card');
  assert.ok(visualSegment && visualSegment.type === 'card');
  assert.equal(visualSegment.card.kind, 'visual');
  assert.equal(visualSegment.card.title, 'Golden Eval Bank');
  assert.equal(visualSegment.card.html, '<div class="hero">15 PRs across 3 teams</div>');

  // Unchanged user entry and completed subagent tool entry keep object identity across incremental updates.
  assert.equal(full[0], firstHalf[0]);
  assert.equal(
    full.find((entry) => entry.key === 3),
    firstHalf.find((entry) => entry.key === 3),
  );

  // retainNativeMessages preserves the coalesced visual card intact as well.
  const retained = retainNativeMessages(events);
  const retainedAssistants = nativeTimeline(retained, { includeThinking: true }).filter(
    (entry) => entry.kind === 'assistant',
  );
  assert.equal(retainedAssistants.length, 2);
  const retainedCard = parseInteractiveCards(retainedAssistants[0]!.text).find(
    (segment) => segment.type === 'card',
  );
  assert.ok(retainedCard && retainedCard.type === 'card' && retainedCard.card.kind === 'visual');
});

test('nativeTimeline splits assistant text on in-place parent tool.completed and excludes legacy session.started nativeId prefix', () => {
  const farmslotSessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const parentNativeSessionId = '11111111-2222-4333-8444-555555555555';
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const at = (sequence: number, extra: Partial<NativeSessionEvent>): NativeSessionEvent => ({
    ...event(sequence, ''),
    sessionId: farmslotSessionId,
    at: new Date(Date.UTC(2026, 11, 4, 8, 10, sequence)).toISOString(),
    ...extra,
  });

  // (b) parent tool.started -> text -> subagent tool -> parent tool.completed -> text splits into 2 assistant entries.
  // (d) legacy session.started nativeId excludes <parentNativeSessionId>:call_1 even when event.sessionId differs.
  const events: NativeSessionEvent[] = [
    at(1, { type: 'session.started', nativeId: parentNativeSessionId }),
    at(2, {
      type: 'tool.started',
      nativeId: `${parentNativeSessionId}:call_1`,
      tool: { name: 'read_file', kind: 'file-read', status: 'in_progress' },
    }),
    at(3, { type: 'text.delta', text: 'first ' }),
    at(4, {
      type: 'tool.started',
      nativeId: `${subagentUuid}:call_sub`,
      tool: { name: 'ls', kind: 'command', status: 'pending' },
    }),
    at(5, {
      type: 'tool.completed',
      nativeId: `${subagentUuid}:call_sub`,
      tool: { name: 'ls', kind: 'command', status: 'completed', output: 'ok' },
    }),
    at(6, { type: 'text.delta', text: 'still-first' }),
    at(7, {
      type: 'tool.completed',
      nativeId: `${parentNativeSessionId}:call_1`,
      tool: { name: 'read_file', kind: 'file-read', status: 'completed', output: 'done' },
    }),
    at(8, { type: 'text.delta', text: 'second' }),
  ];

  assert.equal(nativeEventSubagentId(events[1]!, parentNativeSessionId), undefined);
  assert.equal(isInterleavedBackgroundNativeEvent(events[1]!, parentNativeSessionId), false);
  assert.equal(nativeEventSubagentId(events[3]!, parentNativeSessionId), subagentUuid);

  const assistants = nativeTimeline(events, { includeThinking: true }).filter(
    (entry) => entry.kind === 'assistant',
  );
  assert.deepEqual(
    assistants.map((entry) => entry.text),
    ['first still-first', 'second'],
  );
});

test('turns a runner starts itself each keep their own checklist, also in cached history', () => {
  const plan = (sequence: number, turnId: string, text: string): NativeSessionEvent => {
    const { commandId: _none, text: _text, ...base } = event(sequence, '');
    return {
      ...base,
      type: 'plan.updated',
      turnId,
      plan: { kind: 'checklist', steps: [{ text, status: 'pending' }] },
    };
  };
  const firings = [plan(1, 'one', 'a'), plan(2, 'one', 'b'), plan(3, 'two', 'c')];
  const steps = (events: NativeSessionEvent[]) =>
    nativeTimeline(events)
      .filter((entry) => entry.kind === 'plan')
      .map((entry) => [
        entry.key,
        entry.event.plan?.kind === 'checklist' && entry.event.plan.steps[0]?.text,
      ]);
  const expected = [
    [1, 'b'],
    [3, 'c'],
  ];
  assert.deepEqual(steps(firings), expected);
  assert.deepEqual(steps(retainNativeMessages(firings)), expected);
});

/** A host's `native.session.read` over a journal: cursor pages and the window of the last turns. */
function journalHost(events: NativeSessionEvent[], scope?: { startAfter: number; endAt: number }) {
  const reads: Array<{ after?: number; limit?: number; lastTurns?: number; count: number }> = [];
  const end = scope?.endAt ?? events.length;
  const turns = events.filter((item) => item.type === 'command.submitted');
  const request = async (params: { after?: number; limit?: number; lastTurns?: number }) => {
    const from =
      params.after ??
      (params.lastTurns ? turns.at(-params.lastTurns)!.sequence - 1 : (scope?.startAfter ?? 0));
    const slice = events.slice(from, Math.min(end, from + (params.limit ?? 500)));
    reads.push({ ...params, count: slice.length });
    const cursor = from + slice.length;
    return {
      data: {
        ...page(slice, cursor),
        hasMore: cursor < end,
        ...(scope
          ? {
              session: { ...session, workerLeaseId: 'lease' },
              scope: { leaseId: 'lease', released: false, ...scope },
            }
          : {}),
      },
    };
  };
  return { reads, request };
}

/** Turns of 20 events: a prompt, streamed text, tools and usage. The last one can stay open. */
function turnsJournal(turns: number, open: boolean, length = 20): NativeSessionEvent[] {
  const events: NativeSessionEvent[] = [];
  for (let turn = 0; turn < turns; turn++) {
    for (let step = 0; step < length; step++) {
      if (open && turn === turns - 1 && step === length - 1) break;
      const sequence = events.length + 1;
      const base = { ...event(sequence, ''), text: undefined, commandId: `command-${turn}` };
      const tool = { nativeId: `tool-${turn}-${Math.floor(step / 4)}`, tool: { name: 'Bash' } };
      if (step === 0) events.push({ ...base, type: 'command.submitted', text: `Prompt ${turn}` });
      else if (step === 1) events.push({ ...base, type: 'turn.started' });
      else if (step === length - 1)
        events.push({ ...base, type: 'turn.completed', status: 'completed' });
      else if (step % 4 === 0) events.push({ ...base, type: 'tool.started', ...tool });
      else if (step % 4 === 1) events.push({ ...base, type: 'tool.completed', ...tool });
      else if (step === length - 3)
        events.push({ ...base, type: 'turn.usage', usage: { inputTokens: 10, outputTokens: 1 } });
      else events.push({ ...base, type: 'text.delta', text: `${turn}.${step} ` });
    }
  }
  return events;
}

for (const [name, events, most] of [
  ['many finished turns', turnsJournal(500, false), 1_600],
  ['a running last turn', turnsJournal(500, true), 1_600],
  ['one turn longer than what is kept', turnsJournal(3, true, 2_001), 4_500],
  ['a short session', turnsJournal(3, false), 60],
] as const) {
  test(`a first read of ${name} starts at the last turn and keeps what a full read keeps`, async () => {
    const host = journalHost([...events]);
    const { data } = await readNativeHistory(target, undefined, host.request, signal());
    assert.deepEqual(data.events, retainNativeMessages([...events]));
    assert.equal(data.cursor, events.length);
    assert.equal(data.hasMore, false);
    assert.equal(host.reads[0]!.lastTurns, 1, 'recent turns come first');
    const count = host.reads.reduce((total, read) => total + read.count, 0);
    assert.ok(count <= most, `${count} of ${events.length} events read`);
    // Later reads continue from the cursor.
    await readNativeHistory(target, data, host.request, signal());
    assert.equal(host.reads.at(-1)!.after, events.length);
  });
}

test('a worker window is read from its end, never past where its lease began', async () => {
  const worker = { runId: 'run', contextId: 'c', leaseId: 'lease', generation: session.generation };
  const events = turnsJournal(500, true);
  const startAfter = 2_000;
  const scoped = events.slice(startAfter);
  const long = journalHost(events, { startAfter, endAt: events.length });
  const first = await readNativeHistory({ ...target, worker }, undefined, long.request, signal());
  assert.deepEqual(first.data.events, retainNativeMessages(scoped));
  assert.equal(long.reads[1]!.after, events.length - 200);
  const count = long.reads.reduce((total, read) => total + read.count, 0);
  assert.ok(count < 1_800, `${count} events read`);

  const late = events.length - 300;
  const short = journalHost(events, { startAfter: late, endAt: events.length });
  const all = await readNativeHistory({ ...target, worker }, undefined, short.request, signal());
  assert.deepEqual(all.data.events, retainNativeMessages(events.slice(late)));
  assert.ok(short.reads.every((read) => (read.after ?? late) >= late));
});

test('an older page that stops short is refused, not shown as whole history', async () => {
  const events = turnsJournal(500, false);
  const host = journalHost(events);
  await assert.rejects(
    readNativeHistory(
      target,
      undefined,
      async (params) =>
        params.after === undefined || params.after >= events.length - 20
          ? host.request(params)
          : { data: { ...page([], params.after), hasMore: false } },
      signal(),
    ),
    /gap/,
  );
});

/** Reads `events` as a full forward read, and from the end; both must show the same. */
async function readBothWays(events: NativeSessionEvent[]) {
  const host = journalHost(events);
  const { data } = await readNativeHistory(target, undefined, host.request, signal());
  const count = host.reads.reduce((total, read) => total + read.count, 0);
  return { tail: data.events, whole: retainNativeMessages(events), count, reads: host.reads };
}

test('what began before the first page read keeps its place and its usage', async () => {
  const background = { nativeId: 'background', tool: { name: 'Task' } };
  const cases: Array<[string, (events: NativeSessionEvent[]) => void]> = [
    // A background tool finishes many turns after its start, without a card of its own there.
    [
      'late tool',
      (events) => {
        events[4_002] = { ...events[4_002]!, type: 'tool.started', ...background };
        events[9_902] = {
          ...events[9_902]!,
          ...background,
          type: 'tool.completed',
          text: undefined,
          commandId: events[4_002]!.commandId,
        };
      },
    ],
    // An earlier turn's text and usage go on while later turns run.
    [
      'late text',
      (events) => {
        const { commandId } = events[4_002]!;
        events[4_002] = {
          ...events[4_002]!,
          type: 'turn.usage',
          text: undefined,
          usage: { inputTokens: 7 },
        };
        const end = events.findIndex((e, i) => i > 4_002 && e.type === 'turn.completed');
        events[end] = { ...events[end]!, type: 'error', text: 'Interrupted' };
        events[9_902] = { ...events[9_902]!, commandId, text: 'late' };
      },
    ],
  ];
  for (const [name, change] of cases) {
    const events = turnsJournal(500, false);
    change(events);
    const { tail, whole, count } = await readBothWays(events);
    assert.deepEqual(nativeTimeline(tail), nativeTimeline(whole), name);
    assert.ok(count > 5_900, `${name}: ${count} events read`);
  }
});

test('a tool that ends right after a fold does not come back as a new card', async () => {
  const background = { nativeId: 'background', tool: { name: 'Task' } };
  const events = Array.from({ length: 1_600 }, (_, index) =>
    event(index + 1, `message ${index}`, `command-${index}`),
  );
  events[741] = { ...events[741]!, ...background, type: 'tool.started', text: undefined };
  for (let end = 1_190; end < 1_410; end += 10) {
    const journal = [...events];
    const { commandId } = events[741]!;
    journal[end] = { ...events[741]!, sequence: end + 1, commandId, type: 'tool.completed' };
    // From the start, as a host without `lastTurns` answers.
    const host = journalHost(journal);
    const { data } = await readNativeHistory(
      target,
      undefined,
      ({ lastTurns: _ignored, ...params }) => host.request({ limit: 200, ...params }),
      signal(),
    );
    assert.deepEqual(data.events, retainNativeMessages(journal), `completed at ${end + 1}`);
  }
});

test('a worker released while older pages are read is returned released, with its last events', async () => {
  const worker = { runId: 'run', contextId: 'c', leaseId: 'lease', generation: session.generation };
  const events = turnsJournal(200, false);
  const end = events.length - 20;
  const open = journalHost(events, { startAfter: 0, endAt: end });
  const closed = journalHost(events, { startAfter: 0, endAt: events.length });
  let reads = 0;
  const { data } = await readNativeHistory(
    { ...target, worker },
    undefined,
    async (params) => {
      if (++reads <= 2) return open.request(params);
      const reply = await closed.request(params);
      return {
        data: {
          ...reply.data,
          scope: { leaseId: 'lease', released: true, startAfter: 0, endAt: events.length },
        },
      };
    },
    signal(),
  );
  assert.equal(data.scope?.released, true);
  assert.equal(data.cursor, events.length);
  assert.equal(data.hasMore, false);
  assert.deepEqual(data.events, retainNativeMessages(events));
});

test('few messages in many events are found in a few steps back, not one projection per page', async () => {
  const deltas = Array.from({ length: 30_000 }, (_, index) => event(index + 3, `${index} `));
  const start = (sequence: number, commandId: string): NativeSessionEvent => ({
    ...event(sequence, 'Prompt', commandId),
    type: 'command.submitted',
  });
  const events = [
    start(1, 'command'),
    { ...event(2, ''), type: 'turn.started' as const },
    ...deltas,
    { ...event(30_003, ''), type: 'turn.completed' as const },
    start(30_004, 'last'),
    event(30_005, 'Done.', 'last'),
  ];
  const { tail, whole, count, reads } = await readBothWays(events);
  assert.deepEqual(nativeTimeline(tail), nativeTimeline(whole));
  assert.ok(count < events.length * 2.1, `${count} events read`);
  // Each step back at least doubles what is held.
  const steps = reads.filter((read, index) => index && read.after! < reads[index - 1]!.after!);
  assert.ok(steps.length <= 7, `${steps.length} steps back`);
});

test('a last turn too long to hold is read from the start, folded, within the page limit', async () => {
  const plan = (sequence: number, done: boolean): NativeSessionEvent => ({
    ...event(sequence, ''),
    text: undefined,
    type: 'plan.updated',
    plan: { kind: 'checklist', steps: [{ text: 'Do it', status: done ? 'completed' : 'pending' }] },
  });
  // The checklist ages out behind 300 messages, then is updated: it is still no recent card.
  const turn: NativeSessionEvent[] = [
    { ...event(1, 'Prompt'), type: 'command.submitted' },
    { ...event(2, ''), type: 'turn.started' },
    plan(3, false),
  ];
  for (let index = 0; index < 300; index++) {
    const tool = { nativeId: `tool-${index}`, tool: { name: 'Bash' } };
    turn.push(event(0, `${index}`), { ...event(0, ''), type: 'tool.completed', ...tool });
  }
  turn.push(...Array.from({ length: 18_000 }, () => event(0, 'x')), plan(0, true));
  const earlier = Array.from({ length: 175_000 }, () => ({
    ...event(0, ''),
    commandId: 'earlier',
    type: 'thinking.delta' as const,
  }));
  const journal = [...earlier, ...turn].map((item, index) => ({ ...item, sequence: index + 1 }));
  const { tail, whole, reads } = await readBothWays(journal);
  assert.deepEqual(tail, whole);
  assert.ok(!tail.some((item) => item.type === 'plan.updated'));
  assert.ok(reads.length > 1_000 - 20, `${reads.length} reads`);
  const restart = reads.findIndex((read) => read.after === 0);
  const held = reads.slice(0, restart).reduce((total, read) => total + read.count, 0);
  assert.ok(restart > 0 && held <= 16_000, `${held} events before starting over`);
});
