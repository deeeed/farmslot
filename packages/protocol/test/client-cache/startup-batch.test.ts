import assert from 'node:assert/strict';
import test from 'node:test';

import { ResourceCacheConformanceTransport } from '../../src/client-cache/conformance.js';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  readAliasedArtifacts,
  readStoredQueryBatch,
  resourceQuery,
  type ResourceStore,
  storedQueryBatch,
} from '../../src/client-cache/index.js';

const scope = {
  gatewayUrl: 'ws://localhost:1234',
  principalId: 'operator',
  principalGeneration: 0,
};
const authority = { roles: [], workspaceAccess: 'farm' as const };
const query = resourceQuery<{ projects: [] }>('config.projects');

test('startup chooses recent queries without allowing one large body to crowd out smaller ones', () => {
  const rows = [
    { id: 'old', bytes: 3, observedAt: 1 },
    { id: 'too-large', bytes: 20, observedAt: 3 },
    { id: 'recent', bytes: 4, observedAt: 2 },
  ];
  assert.deepEqual(
    storedQueryBatch(rows, 7).map(({ id }) => id),
    ['recent', 'old'],
  );
});

test('an unseen query reads synchronously from the startup batch with no per-query read or RPC', async () => {
  const backing = createMemoryResourceStore();
  await backing.setMetadata({ scope, authority });
  await backing.putQuery({ id: query.id, data: { projects: [] }, bytes: 15, observedAt: 123 });
  let batches = 0;
  let individual = 0;
  let loaded!: () => void;
  const loadedBatch = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const store = {
    ...backing,
    persistent: true,
    async getQueries(maxBytes: number) {
      batches++;
      const rows = await readStoredQueryBatch(backing, maxBytes);
      loaded();
      return rows;
    },
    getQuery<T>(id: string) {
      individual++;
      return backing.getQuery<T>(id);
    },
  };
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  const cache = createGatewayResourceCache({ transport, store });
  try {
    await loadedBatch;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(cache.read(query).data, { projects: [] });
    assert.equal(cache.read(query).status, 'stale');
    assert.equal(batches, 1);
    assert.equal(individual, 0);
    assert.equal(transport.requestCount, 0);
  } finally {
    await cache.dispose();
  }
});

test('a revoked owner cannot seed an entry from an outstanding startup batch', async () => {
  const backing = createMemoryResourceStore();
  await backing.setMetadata({ scope, authority });
  await backing.putQuery({ id: query.id, data: { projects: [] }, bytes: 15, observedAt: 123 });
  let started!: () => void;
  let release!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = {
    ...backing,
    persistent: true,
    async getQueries(maxBytes: number) {
      const batch = await readStoredQueryBatch(backing, maxBytes);
      started();
      await held;
      return batch;
    },
  };
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  const cache = createGatewayResourceCache({ transport, store });
  let leaked = false;
  const stop = cache.observe(query, (state) => {
    if (state.data) leaked = true;
  });
  try {
    await reading;
    transport.setConnection({ scope: { ...scope, principalId: 'other' } });
    release();
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(leaked, false);
    assert.equal(cache.read(query).data, undefined);
  } finally {
    release();
    stop();
    await cache.dispose();
  }
});

test('the first restored query paint already has bounded aliased report bytes after a cold start', async () => {
  const backing = createMemoryResourceStore();
  await backing.setMetadata({ scope, authority });
  await backing.putQuery({ id: query.id, data: { projects: [] }, bytes: 15, observedAt: 123 });
  for (const [id, bytes, accessedAt] of [
    ['report', 20, 3],
    ['older', 20, 1],
    ['oversized', 40, 4],
  ] as const) {
    await backing.putContent({
      kind: 'artifact',
      id,
      data: new Uint8Array(bytes).fill(65),
      bytes,
      origin: 'prefetch',
      cohort: 'gate',
      accessedAt,
    });
    await backing.putContentAlias(id, { kind: 'artifact', id });
  }
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  const cache = createGatewayResourceCache({
    transport,
    store: { ...backing, persistent: true },
    contentBudgetBytes: 30,
  });
  let restored!: () => void;
  const painted = new Promise<void>((resolve) => {
    restored = resolve;
  });
  let firstReport: Uint8Array | undefined;
  let seen = false;
  const stop = cache.observe(query, (state) => {
    if (!state.data || seen) return;
    seen = true;
    firstReport = cache.peekContentByAlias?.('report');
    restored();
  });
  try {
    await painted;
    assert.equal(firstReport?.byteLength, 20, 'cached report is ready before its query can paint');
    assert.equal(
      cache.peekContentByAlias?.('older'),
      undefined,
      'startup respects the resident bound',
    );
    assert.equal(
      cache.peekContentByAlias?.('oversized'),
      undefined,
      'a large row cannot crowd out a report',
    );
    assert.equal(
      (await backing.listContent())[0].accessedAt,
      3,
      'warming does not mark a row opened',
    );
    assert.equal(transport.requestCount, 0);
  } finally {
    stop();
    await cache.dispose();
  }
});

test('revocation during cold report hydration cannot restore the previous owner bytes', async () => {
  const backing = createMemoryResourceStore();
  await backing.setMetadata({ scope, authority });
  await backing.putQuery({ id: query.id, data: { projects: [] }, bytes: 15, observedAt: 123 });
  await backing.putContent({
    kind: 'artifact',
    id: 'report',
    data: new Uint8Array([65]),
    bytes: 1,
    origin: 'prefetch',
    cohort: 'gate',
    accessedAt: 123,
  });
  await backing.putContentAlias('private-report', { kind: 'artifact', id: 'report' });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = {
    ...backing,
    persistent: true,
    async getContent(key: Parameters<typeof backing.getContent>[0]) {
      const saved = await backing.getContent(key);
      entered();
      await held;
      return saved;
    },
  };
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  const cache = createGatewayResourceCache({ transport, store });
  let leaked = false;
  const stop = cache.observe(query, (state) => {
    if (state.data) leaked = true;
  });
  try {
    await started;
    transport.setConnection({ scope: { ...scope, principalId: 'other' } });
    release();
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(leaked, false);
    assert.equal(cache.peekContentByAlias?.('private-report'), undefined);
  } finally {
    release();
    stop();
    await cache.dispose();
  }
});

async function storeWithReports(sizes: Record<string, number>): Promise<ResourceStore> {
  const backing = createMemoryResourceStore();
  await backing.setMetadata({ scope, authority });
  let accessedAt = 100;
  for (const [id, bytes] of Object.entries(sizes)) {
    await backing.putContent({
      kind: 'artifact',
      id,
      data: new Uint8Array(bytes),
      bytes,
      origin: 'prefetch',
      cohort: 'gate',
      accessedAt: accessedAt--,
    });
    await backing.putContentAlias(`name-${id}`, { kind: 'artifact', id });
  }
  return backing;
}

test('a report evicted between listing and reading does not use up the byte budget', async () => {
  const backing = await storeWithReports({ evicted: 4, held: 4 });
  const store: ResourceStore = {
    ...backing,
    getContent: async (key) => (key.id === 'evicted' ? undefined : backing.getContent(key)),
  };
  const batch = await readAliasedArtifacts(store, 4, () => true);
  assert.deepEqual(
    batch.map(({ id }) => id),
    ['held'],
  );
});

for (const [name, firstReadFails, pending] of [
  ['the read after the listing would fail', false, 'listing'],
  ['the next report read would fail', false, 'newer'],
  ['the pending report read fails', true, 'newer'],
  ['the pending batch read fails', true, 'batch'],
] as const) {
  test(`sign-out during startup still deletes the saved reports when ${name}`, async () => {
    const backing = await storeWithReports({ newer: 4, older: 4 });
    const reads: string[] = [];
    let started!: () => void;
    let finish!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const read = async (id: string) => {
      reads.push(id);
      started();
      await held;
      if (firstReadFails || reads.length > 1) throw new Error('disk I/O error');
    };
    const store: ResourceStore = {
      ...backing,
      persistent: true,
      async listContent() {
        if (pending === 'listing') await read('listing');
        return backing.listContent();
      },
      async getContent(key) {
        await read(key.id);
        return backing.getContent(key);
      },
      ...(pending === 'batch'
        ? {
            async getAliasedArtifacts() {
              await read('batch');
              return [];
            },
          }
        : {}),
    };
    const transport = new ResourceCacheConformanceTransport(scope);
    transport.connection.authority = authority;
    const cache = createGatewayResourceCache({ transport, store });
    try {
      await reading;
      transport.setConnection({ connected: false }, 'sign-out');
      finish();
      for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(reads, [pending], 'nothing is read after sign-out');
      assert.equal(backing.deleted, true, 'the store that holds the reports is the one deleted');
    } finally {
      finish();
      await cache.dispose();
    }
  });
}

for (const path of ['batch', 'one by one'] as const) {
  test(`disposal at any point of the ${path} startup read leaves no report behind`, async () => {
    // Each round disposes one microtask later, from before the first read to after the last write.
    let warmed = false;
    for (let ticks = 0; ticks < 150; ticks++) {
      const backing = await storeWithReports({ report: 4 });
      const store: ResourceStore = {
        ...backing,
        persistent: true,
        ...(path === 'batch'
          ? {
              getAliasedArtifacts: (maxBytes) =>
                readAliasedArtifacts(backing, maxBytes, () => true),
            }
          : {}),
      };
      const transport = new ResourceCacheConformanceTransport(scope);
      transport.connection.authority = authority;
      const cache = createGatewayResourceCache({ transport, store });
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      warmed ||= cache.peekContentByAlias?.('name-report') !== undefined;
      await cache.dispose('sign-out');
      assert.equal(cache.peekContentByAlias?.('name-report'), undefined, `after ${ticks} ticks`);
      assert.equal(backing.deleted, true);
    }
    assert(warmed, 'the last rounds must dispose after the report is resident');
  });
}
