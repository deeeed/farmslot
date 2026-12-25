import assert from 'node:assert/strict';
import test from 'node:test';

import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  mergeNativeSessionList,
  nativeObservationQuery,
  readNativeSessionList,
  type ResourceReadResult,
} from '../../src/client-cache/index.js';
import {
  type NativeSessionListDelta,
  type NativeSessionListReply,
  type NativeSessionListResult,
  sessionListCheck,
  sessionRowMark,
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

/** A revision as the gateway names one: something of its own, then the check of the rows. */
const named = (name: string, sessions: Row[]) =>
  `${name}.${sessionListCheck(sessions.map((session) => sessionRowMark(session)))}`;

class Transport extends ResourceCacheConformanceTransport {
  params: unknown[] = [];
  override request<T>(
    ...args: Parameters<ResourceCacheConformanceTransport['request']>
  ): Promise<ResourceReadResult<T>> {
    this.params.push(args[1]);
    return super.request<T>(...args);
  }
}

test('the cache asks for changes, merges them, stores the result and recovers from a misfit', async () => {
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
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const stop = cache.observe(query, () => {});
  const answer = async (since: string | null, reply: NativeSessionListReply) => {
    const read = await transport.nextRead();
    assert.deepEqual(transport.params.at(-1), { since });
    read.resolve(reply);
  };
  const r1 = named('r1', [row('a'), row('b')]);
  const r2 = named('r2', [row('c', 'running'), row('b')]);
  const r9 = named('r9', [row('z')]);
  try {
    const first = cache.retry(query);
    await answer(null, { sessions: [row('a'), row('b')], revision: r1 });
    const held = (await first).data!;

    const unchanged = cache.retry(query);
    await answer(r1, {
      revision: r1,
      delta: { from: r1, rows: [], order: [[0, 2]] },
    });
    assert.equal((await unchanged).data, held);

    const changed = cache.retry(query);
    await answer(r1, {
      revision: r2,
      unavailableExecutionNodes: [{ executionNodeId: 'n', message: 'Offline' }],
      delta: { from: r1, rows: [row('c', 'running')], order: [1, [1, 1]] },
    });
    const merged = {
      revision: r2,
      unavailableExecutionNodes: [{ executionNodeId: 'n', message: 'Offline' }],
      sessions: [row('c', 'running'), row('b')],
    };
    const state = await changed;
    assert.deepEqual(state.data, merged);
    assert.equal(state.data!.sessions[1], held.sessions[1]);
    assert.deepEqual((await store.getQuery(query.id))?.data, merged);

    // A delta for a list this client does not hold: read the whole list at once.
    const misfit = cache.retry(query);
    await answer(r2, { revision: r9, delta: { from: 'r8.0-0', rows: [], order: [] } });
    await answer(null, { sessions: [row('z')], revision: r9 });
    assert.deepEqual((await misfit).data, { sessions: [row('z')], revision: r9 });

    // An older gateway ignores `since` and sends no revision.
    const older = cache.retry(query);
    await answer(r9, { sessions: [row('y')] });
    assert.deepEqual((await older).data, { sessions: [row('y')] });
    const next = cache.retry(query);
    await answer(null, { sessions: [row('y')] });
    await next;
  } finally {
    stop();
    await cache.dispose();
  }
});

test('a delta that does not fit the held rows is refused', () => {
  const rows = [row('a'), row('b')];
  const held = { sessions: rows, revision: named('r1', rows) };
  const merge = (order: NativeSessionListDelta['order'], result: Row[], added: Row[] = []) =>
    mergeNativeSessionList(held, {
      revision: named('r2', result),
      delta: { from: held.revision, rows: added, order },
    });
  assert.deepEqual(merge([[1, 1]], [row('b')])?.sessions, [row('b')]);
  assert.deepEqual(merge([], [])?.sessions, []);
  for (const step of [[1, 2], [-1, 1], [0, -1], [0.5, 1], [0, 1.5], 1, -1, 0.5] as const)
    assert.equal(merge([typeof step === 'number' ? step : [...step]], []), undefined, `${step}`);
  assert.equal(merge([[0, 2]], rows, [row('c')]), undefined, 'a changed row is left over');
  assert.equal(merge([[1, 1]], rows), undefined, 'the result is not the list the revision names');
  // The unchanged revision is no shortcut past any of that.
  const unchanged = (order: NativeSessionListDelta['order'], from = held) =>
    mergeNativeSessionList(from, {
      revision: held.revision,
      delta: { from: held.revision, rows: [], order },
    });
  assert.equal(unchanged([[0, 2]]), held);
  assert.equal(unchanged([[0, 3]]), undefined);
  assert.equal(unchanged([[0, 1]]), undefined);
  assert.equal(unchanged([[0, 2]], { ...held, sessions: [row('a')] }), undefined);
});

test('a restored list its revision does not name is read again whole', async () => {
  const rows = [row('a'), row('b'), row('c')];
  const revision = named('r1', rows);
  const asked = async (sessions: Row[]) => {
    const params: unknown[] = [];
    const whole = { sessions: rows, revision };
    const read = await readNativeSessionList({}, { sessions, revision }, (sent) => {
      params.push(sent.since);
      return Promise.resolve({ data: whole, resourceState: undefined });
    });
    assert.equal(read.data, whole);
    return params;
  };
  assert.deepEqual(await asked(rows.map((held) => ({ ...held }))), [revision]);
  for (const wrong of [
    rows.slice(0, 2),
    rows.toReversed(),
    [rows[0], rows[1], row('c', 'running')],
  ])
    assert.deepEqual(await asked(wrong), [null]);
});
