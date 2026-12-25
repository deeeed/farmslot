import assert from 'node:assert/strict';
import test from 'node:test';

import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  mergeNativeSessionList,
  nativeObservationQuery,
  type ResourceReadResult,
} from '../../src/client-cache/index.js';
import type {
  NativeSessionListDelta,
  NativeSessionListReply,
  NativeSessionListResult,
} from '../../src/rpc/native-session-list.js';

const scope = {
  gatewayUrl: 'ws://sessions.invalid',
  principalId: 'reader',
  principalGeneration: 0,
};
const query = nativeObservationQuery<NativeSessionListResult>('native.session.list', {}, 'reader');
type Row = NativeSessionListResult['sessions'][number];
const row = (id: string, state: Row['state'] = 'closed'): Row => ({
  ...{ id, state, generation: 'one', hostPid: 1, runner: 'claude', nativeSessionId: id },
  ...{ ownerPrincipalId: 'reader', executionNodeId: 'local', accountContextId: 'account' },
  ...{ cwd: '/work', executable: 'claude', version: '1', mode: 'default', accountMode: 'native' },
  capabilities: {
    ...{ modes: ['default'], streaming: true, tools: true, approvals: true },
    ...{ questions: true, interrupt: true, resume: true },
  },
});

class Transport extends ResourceCacheConformanceTransport {
  params: unknown[] = [];
  override request<T>(
    ...args: Parameters<ResourceCacheConformanceTransport['request']>
  ): Promise<ResourceReadResult<T>> {
    this.params.push(args[1]);
    return super.request<T>(...args);
  }
}

/** A client that opens its cache on `store`, and the gateway's answers to its reads. */
function open(store = createMemoryResourceStore()) {
  const transport = new Transport(scope);
  const { capabilities } = transport.getConnection();
  transport.setConnection({
    connected: true,
    id: 1,
    capabilities: {
      ...capabilities!,
      resourceChanges: { ...capabilities!.resourceChanges!, observedReads: 1 },
    },
  });
  const cache = createGatewayResourceCache({ transport, store });
  const stop = cache.observe(query, () => {});
  const answer = async (since: string | null, reply: NativeSessionListReply) => {
    const read = await transport.nextRead();
    assert.deepEqual(transport.params.at(-1), { since });
    read.resolve(reply);
  };
  const close = async () => {
    stop();
    await cache.dispose();
  };
  return { store, cache, answer, close };
}

test('the cache asks for changes, merges them, stores the result and recovers from a misfit', async () => {
  const { store, cache, answer, close } = open();
  try {
    const first = cache.retry(query);
    await answer(null, { sessions: [row('a'), row('b')], revision: 'r1' });
    const held = (await first).data!;

    const unchanged = cache.retry(query);
    await answer('r1', {
      revision: 'r1',
      delta: { from: 'r1', rows: [], order: [[0, 2]] },
    });
    assert.equal((await unchanged).data, held);

    const changed = cache.retry(query);
    await answer('r1', {
      revision: 'r2',
      unavailableExecutionNodes: [{ executionNodeId: 'n', message: 'Offline' }],
      delta: { from: 'r1', rows: [row('c', 'running')], order: [1, [1, 1]] },
    });
    const merged = {
      revision: 'r2',
      unavailableExecutionNodes: [{ executionNodeId: 'n', message: 'Offline' }],
      sessions: [row('c', 'running'), row('b')],
    };
    const state = await changed;
    assert.deepEqual(state.data, merged);
    assert.equal(state.data!.sessions[1], held.sessions[1]);
    assert.deepEqual((await store.getQuery(query.id))?.data, merged);

    // A delta for a list this client does not hold: read the whole list at once.
    const misfit = cache.retry(query);
    await answer('r2', { revision: 'r9', delta: { from: 'r8', rows: [], order: [] } });
    await answer(null, { sessions: [row('z')], revision: 'r9' });
    assert.deepEqual((await misfit).data, { sessions: [row('z')], revision: 'r9' });

    // An older gateway ignores `since` and sends no revision.
    const older = cache.retry(query);
    await answer('r9', { sessions: [row('y')] });
    assert.deepEqual((await older).data, { sessions: [row('y')] });
    const next = cache.retry(query);
    await answer(null, { sessions: [row('y')] });
    await next;
  } finally {
    await close();
  }
});

test('a delta that does not fit the held rows is refused', () => {
  const held = { sessions: [row('a'), row('b')], revision: 'r1' };
  const merge = (order: NativeSessionListDelta['order'], revision = 'r2', rows: Row[] = []) =>
    mergeNativeSessionList(held, { revision, delta: { from: 'r1', rows, order } });
  assert.deepEqual(merge([[1, 1]])?.sessions, [row('b')]);
  assert.deepEqual(merge([])?.sessions, []);
  assert.equal(merge([[0, 2]], 'r1'), held);
  // The unchanged revision is no shortcut past a range that does not fit.
  for (const revision of ['r1', 'r2'])
    for (const step of [[1, 2], [-1, 1], [0, -1], [0.5, 1], [0, 1.5], 1, -1, 0.5] as const) {
      const order = [typeof step === 'number' ? step : ([...step] as [number, number])];
      assert.equal(merge(order, revision), undefined, `${revision} ${step}`);
    }
  assert.equal(merge([[0, 2]], 'r2', [row('c')]), undefined, 'a changed row is left over');
});

test('the first read after a list is restored from the store is whole', async () => {
  const whole = { sessions: [row('a'), row('b')], revision: 'r1' };
  for (const restored of [
    structuredClone(whole),
    { ...whole, sessions: [row('a'), { ...row('b'), cwd: '/like' }] },
    { ...whole, unavailableExecutionNodes: [{ executionNodeId: 'n', message: 'Offline' }] },
    { revision: 'r1' },
    { sessions: [null], revision: 1 },
  ]) {
    const store = createMemoryResourceStore();
    const before = open(store);
    const first = before.cache.retry(query);
    await before.answer(null, whole);
    await first;
    const saved = (await store.getQuery(query.id))!;
    await store.putQuery({ ...saved, data: restored, serializedData: JSON.stringify(restored) });
    const { cache, answer, close } = open(store);
    try {
      const read = cache.retry(query);
      await answer(null, structuredClone(whole));
      const { data } = await read;
      assert.deepEqual(data, whole);
      const next = cache.retry(query);
      await answer('r1', { revision: 'r1', delta: { from: 'r1', rows: [], order: [[0, 2]] } });
      assert.equal((await next).data, data);
    } finally {
      await close();
      await before.close();
    }
  }
});
