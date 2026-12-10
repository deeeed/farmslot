import assert from 'node:assert/strict';
import test from 'node:test';

import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  type GatewayResourceCache,
  resourceQuery,
  type ResourceQueryRetention,
  type ResourceStore,
  RUN_DETAIL_STORE_BYTES,
} from '../../src/client-cache/index.js';

const scope = {
  gatewayUrl: 'ws://retention.invalid/',
  principalId: 'owner',
  principalGeneration: 0,
};

test('background reply admission obeys its remaining budget while an opened read can persist', async () => {
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const query = resourceQuery<{ value: string }>('sources.status');
  try {
    const limited = cache.retry(query, { origin: 'prefetch', maxStoredBytes: 1 });
    (await transport.nextRead()).resolve({ value: 'larger than the remaining budget' });
    assert.equal((await limited).data?.value, 'larger than the remaining budget');
    assert.equal(await store.getQuery(query.id), undefined);
    const opened = cache.retry(query);
    (await transport.nextRead()).resolve({ value: 'opened' });
    await opened;
    assert.deepEqual((await store.getQuery(query.id))?.data, { value: 'opened' });
  } finally {
    await cache.dispose();
  }
});

// Exercise the policy with the existing stamped conformance read before enabling run migration.
function detail(
  runId: string,
  retention: ResourceQueryRetention = { maxEntries: 50, maxBytes: 20 * 1024 * 1024 },
) {
  return { ...resourceQuery<{ value: string }>('sources.status', { runId }), retention };
}

async function read(
  cache: GatewayResourceCache,
  transport: ResourceCacheConformanceTransport,
  query: ReturnType<typeof detail>,
  value: string,
) {
  const done = cache.retry(query);
  (await transport.nextRead()).resolve({ value });
  return done;
}

test('run details are bounded by bytes, not count, so every listed run can be kept', () => {
  assert.deepEqual(resourceQuery('run.get', { runId: 'run' }).retention, {
    maxEntries: Number.MAX_SAFE_INTEGER,
    maxBytes: RUN_DETAIL_STORE_BYTES,
  });
});

test('migrated run collections and details admit stamped reads and bounded persistence', () => {
  for (const [method, maxBytes, retained] of [
    ['run.list', 20 * 1024 * 1024, 20 * 1024 * 1024],
    ['run.get', 20 * 1024 * 1024, RUN_DETAIL_STORE_BYTES],
    ['decision.list', 10 * 1024 * 1024, 10 * 1024 * 1024],
  ] as const) {
    const query = resourceQuery(method, method === 'run.get' ? { runId: 'retained' } : {});
    assert.equal(query.live, true, `${method} must receive a server read stamp`);
    assert.equal(query.persisted, true, `${method} must survive a cold start`);
    assert.equal(query.maxBytes, maxBytes);
    assert.equal(
      query.retention?.maxBytes,
      retained,
      `${method} must bound all parameter variants together`,
    );
  }
});

test('the 51st detail evicts the oldest persisted observation while keeping its memory value', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  try {
    for (let index = 0; index < 51; index++) {
      t.mock.timers.tick(1);
      assert.equal(
        (await read(cache, transport, detail(String(index)), String(index))).status,
        'ready',
      );
    }
    const saved = await store.listQueries();
    assert.equal(saved.length, 50);
    assert.equal(await store.getQuery(detail('0').id), undefined);
    assert.equal(cache.read(detail('0')).data?.value, '0');
    assert(await store.getQuery(detail('50').id));
  } finally {
    await cache.dispose();
  }
});

test('aggregate byte eviction keeps the newest details and leaves unrelated methods alone', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const unrelated = resourceQuery('fleet.status');
  await store.putQuery({ id: unrelated.id, data: { value: 'fleet' }, observedAt: 1, bytes: 17 });
  const cache = createGatewayResourceCache({ transport, store });
  const bytes = new TextEncoder().encode(JSON.stringify({ value: 'data' })).byteLength;
  const retention = { maxEntries: 50, maxBytes: bytes * 2 };
  try {
    for (const id of ['first', 'second', 'third']) {
      t.mock.timers.tick(1);
      await read(cache, transport, detail(id, retention), 'data');
    }
    const saved = (await store.listQueries()).filter((entry) =>
      entry.id.startsWith('sources.status:'),
    );
    assert.equal(saved.length, 2);
    assert(saved.reduce((total, entry) => total + entry.bytes, 0) <= retention.maxBytes);
    assert.equal(await store.getQuery(detail('first').id), undefined);
    assert(await store.getQuery(unrelated.id));
  } finally {
    await cache.dispose();
  }
});

test('an oversized replacement stays in memory and removes its old disk value without evicting siblings', async () => {
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const retention = { maxEntries: 2, maxBytes: 100 };
  const query = detail('replace', retention);
  try {
    await read(cache, transport, query, 'old');
    await read(cache, transport, detail('keep', retention), 'sibling');
    assert.equal((await read(cache, transport, query, 'x'.repeat(101))).status, 'ready');
    assert.equal(cache.read(query).data?.value, 'x'.repeat(101));
    assert.equal(await store.getQuery(query.id), undefined);
    assert(await store.getQuery(detail('keep').id));
  } finally {
    await cache.dispose();
  }
});

test('concurrent replies never exceed the group bound between committed writes', async () => {
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const memory = createMemoryResourceStore();
  const counts: number[] = [];
  const store: ResourceStore = {
    ...memory,
    get deleted() {
      return memory.deleted;
    },
    listQueries: async () => {
      const snapshot = await memory.listQueries();
      await new Promise<void>((resolve) => setImmediate(resolve));
      return snapshot;
    },
    putQuery: async (entry) => {
      await memory.putQuery(entry);
      counts.push((await memory.listQueries()).length);
    },
  };
  const cache = createGatewayResourceCache({ transport, store });
  const retention = { maxEntries: 1, maxBytes: 100 };
  try {
    const first = cache.retry(detail('first', retention));
    const second = cache.retry(detail('second', retention));
    const a = await transport.nextRead();
    const b = await transport.nextRead();
    a.resolve({ value: 'first' });
    b.resolve({ value: 'second' });
    await Promise.all([first, second]);
    assert.deepEqual(counts, [1, 1]);
    assert.equal(await memory.getQuery(detail('first').id), undefined);
    assert(await memory.getQuery(detail('second').id));
  } finally {
    await cache.dispose();
  }
});

for (const reason of ['principal-change', 'profile-change'] as const) {
  test(`a ${reason} cancels a paused retention job before closing its original store`, async () => {
    const transport = new ResourceCacheConformanceTransport(scope);
    transport.setConnection({ connected: true, id: 1 });
    const memory = createMemoryResourceStore();
    let release!: () => void;
    let entering!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Retention job did not start')), 1000);
      entering = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    let writes = 0;
    let closes = 0;
    let deletions = 0;
    const store: ResourceStore = {
      ...memory,
      get deleted() {
        return memory.deleted;
      },
      queryCohortStats: async (options) => {
        entering();
        await gate;
        return memory.queryCohortStats!(options);
      },
      listQueries: async () => {
        entering();
        await gate;
        return memory.listQueries();
      },
      putQuery: async (entry) => {
        writes++;
        await memory.putQuery(entry);
      },
      close: async () => {
        closes++;
        await memory.close();
      },
      deleteAll: async () => {
        deletions++;
        await memory.deleteAll();
      },
    };
    const cache = createGatewayResourceCache({ transport, store });
    const query = detail('run');
    try {
      const pending = cache.retry(query);
      (await transport.nextRead()).resolve({ value: 'former scope' });
      await entered;
      transport.setConnection(
        {
          id: 2,
          scope:
            reason === 'principal-change'
              ? { ...scope, principalId: 'other' }
              : { ...scope, profileId: 'other' },
        },
        reason,
      );
      assert.equal(cache.read(query).data, undefined);
      assert.equal(closes, 0, 'Scope cleanup must wait for the old operation to drain');
      release();
      await pending;
      if (reason === 'principal-change') {
        // Revocation needs a later authenticated connect before reads can resume.
        transport.setConnection({ connected: true, id: 3 });
      }
      const fresh = await read(cache, transport, query, 'current scope');
      assert.equal(fresh.status, 'ready');
      assert.equal(fresh.data?.value, 'current scope');
      assert.equal(writes, 0);
      assert.equal(closes, 1);
      assert.equal(deletions, reason === 'principal-change' ? 1 : 0);
    } finally {
      release();
      await cache.dispose();
    }
  });
}

test('an accepted not-found evicts the old profile before an error listener switches profiles', async () => {
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const memory = createMemoryResourceStore();
  const query = detail('deleted');
  await memory.putQuery({ id: query.id, data: { value: 'old' }, observedAt: 1, bytes: 15 });
  let persistedAtClose: string[] | undefined;
  const store: ResourceStore = {
    ...memory,
    get deleted() {
      return memory.deleted;
    },
    close: async () => {
      persistedAtClose = (await memory.listQueries()).map((entry) => entry.id);
      await memory.close();
    },
  };
  const cache = createGatewayResourceCache({ transport, store });
  let switched = false;
  const stop = cache.observe(query, (state) => {
    if (state.error?.code !== 'NOT_FOUND' || switched) return;
    switched = true;
    stop();
    transport.setConnection({ id: 2, scope: { ...scope, profileId: 'other' } }, 'profile-change');
  });
  try {
    const pending = cache.retry(query);
    (await transport.nextRead()).reject('NOT_FOUND');
    await pending;
    await cache.dispose();
    assert(switched);
    assert.deepEqual(persistedAtClose, []);
  } finally {
    stop();
    await cache.dispose();
  }
});

test('retention storage failure keeps current facts ready with a fallback notice', async () => {
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const memory = createMemoryResourceStore();
  const store: ResourceStore = {
    ...memory,
    get deleted() {
      return memory.deleted;
    },
    persistent: true,
    queryCohortStats: async () => {
      throw new Error('retention storage unavailable');
    },
    listQueries: async () => {
      throw new Error('retention storage unavailable');
    },
  };
  const cache = createGatewayResourceCache({ transport, store });
  try {
    const state = await read(cache, transport, detail('run'), 'live facts');
    assert.equal(state.status, 'ready');
    assert.equal(state.data?.value, 'live facts');
    assert.match(
      state.storageNotice ?? '',
      /will not survive a restart: retention storage unavailable/,
    );
  } finally {
    await cache.dispose();
  }
});

test('cohort and workspace retention skip full table scans when under budget and still evict over budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({
    connected: true,
    id: 1,
    capabilities: {
      ...transport.connection.capabilities!,
      resourceChanges: {
        version: 1,
        epoch: 'conformance-epoch',
        versionLists: false,
        observedReads: 1,
        workspaceReads: 1,
      },
    },
  });
  const memory = createMemoryResourceStore();
  let listQueriesCalls = 0;
  let listContentCalls = 0;
  let cohortStatsCalls = 0;
  const store: ResourceStore = {
    ...memory,
    get deleted() {
      return memory.deleted;
    },
    listQueries: async () => {
      listQueriesCalls++;
      return memory.listQueries();
    },
    listContent: async () => {
      listContentCalls++;
      return memory.listContent();
    },
    queryCohortStats: async (options) => {
      cohortStatsCalls++;
      return memory.queryCohortStats!(options);
    },
  };
  const cache = createGatewayResourceCache({ transport, store, contentBudgetBytes: 120 });
  const cohortRetention = { maxEntries: 2, maxBytes: 1000 };
  const workspaceQuery = (path: string) =>
    resourceQuery<{ value: string }>('fs.read', { slotId: 'slot-a', runId: 'run-a', path });
  try {
    // Cohort retention under maxEntries/maxBytes skips listQueries completely.
    t.mock.timers.tick(1);
    await read(cache, transport, detail('c1', cohortRetention), 'one');
    t.mock.timers.tick(1);
    await read(cache, transport, detail('c2', cohortRetention), 'two');
    assert.equal(listQueriesCalls, 0);
    assert.equal(cohortStatsCalls, 2);

    // Exceeding maxEntries falls back to listQueries and evicts the oldest entry.
    t.mock.timers.tick(1);
    await read(cache, transport, detail('c3', cohortRetention), 'three');
    assert.equal(listQueriesCalls, 1);
    assert.equal(await memory.getQuery(detail('c1', cohortRetention).id), undefined);
    assert.ok(await memory.getQuery(detail('c3', cohortRetention).id));

    // Workspace retention under shared byte budget skips both listQueries and listContent.
    listQueriesCalls = 0;
    listContentCalls = 0;
    t.mock.timers.tick(1);
    const w1 = cache.retry(workspaceQuery('a.ts'));
    (await transport.nextRead()).resolve({ value: 'x'.repeat(28) });
    await w1;
    t.mock.timers.tick(1);
    const w2 = cache.retry(workspaceQuery('b.ts'));
    (await transport.nextRead()).resolve({ value: 'y'.repeat(28) });
    await w2;
    assert.equal(listQueriesCalls, 0);
    assert.equal(listContentCalls, 0);

    // Exceeding shared budget falls back to listQueries + listContent and evicts LRU workspace row.
    t.mock.timers.tick(1);
    const w3 = cache.retry(workspaceQuery('c.ts'));
    (await transport.nextRead()).resolve({ value: 'z'.repeat(40) });
    await w3;
    assert.equal(listQueriesCalls, 1);
    assert.equal(listContentCalls, 1);
    assert.equal(await memory.getQuery(workspaceQuery('a.ts').id), undefined);
    assert.ok(await memory.getQuery(workspaceQuery('c.ts').id));
  } finally {
    await cache.dispose();
  }
});

test('identical persisted replies reuse object reference via compact fingerprint without retaining raw JSON', async () => {
  const { fingerprintSerializedJson } =
    await import('../../src/client-cache/cache/query-persistence.js');
  const firstFp = fingerprintSerializedJson('{"value":"same"}', 16);
  const sameFp = fingerprintSerializedJson('{"value":"same"}', 16);
  const diffFp = fingerprintSerializedJson('{"value":"diff"}', 16);
  assert.equal(firstFp, sameFp);
  assert.notEqual(firstFp, diffFp);
  assert.equal(typeof firstFp, 'string');
  assert.ok(firstFp.length < 48);

  const transport = new ResourceCacheConformanceTransport(scope);
  transport.setConnection({ connected: true, id: 1 });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({ transport, store });
  const query = detail('dedupe');
  try {
    const first = await read(cache, transport, query, 'stable');
    const second = await read(cache, transport, query, 'stable');
    assert.equal(second.data, first.data, 'identical payload reuses previous data reference');
    const third = await read(cache, transport, query, 'changed');
    assert.notEqual(third.data, first.data, 'modified payload produces new data reference');
    assert.deepEqual(third.data, { value: 'changed' });
  } finally {
    await cache.dispose();
  }
});
