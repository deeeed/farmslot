import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';

import {
  type ContentKey,
  createGatewayResourceCache,
  readAliasedArtifacts,
  resourceQuery,
  type ResourceStore,
} from '@farmslot/protocol/client-cache';

import { ResourceCacheConformanceTransport } from '../../protocol/src/client-cache/conformance.js';
import { createExpoSqliteDriver } from '../src/native.js';
import {
  createSqliteResourceStore,
  type ResourceSqliteDatabase,
  type SqliteValue,
} from '../src/sqlite-store.js';
import { ResourceStoreWorkerClient } from '../src/worker-client.js';
import type { StoreWorkerPort, StoreWorkerRequest } from '../src/worker-protocol.js';

const scope = { gatewayUrl: 'ws://aliased.invalid/', principalId: 'p', principalGeneration: 0 };
const authority = { roles: [], workspaceAccess: 'farm' as const };

/** The Companion path: the Expo adapter over real SQLite. */
function openNative(t: TestContext): Promise<ResourceStore> {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const database = createExpoSqliteDriver({
    runAsync: async (sql, params) => sqlite.prepare(sql).run(...params),
    getAllAsync: async <T>(sql: string, params: SQLInputValue[]) =>
      sqlite.prepare(sql).all(...params) as T[],
  });
  return createSqliteResourceStore({ database, scope, exclusive: true });
}

/** The Command Center path: the worker proxy over SQLite WebAssembly. */
function openWorker(t: TestContext, operations: string[]): Promise<ResourceStore> {
  const worker = new Worker(new URL('./sqlite-worker.bootstrap.mjs', import.meta.url));
  // The worker compiles TypeScript when it starts; a busy host must not trip the request limit.
  const startupLimitMs = 60_000;
  const port: StoreWorkerPort = {
    postMessage(request: StoreWorkerRequest) {
      operations.push(request.operation);
      worker.postMessage(request);
    },
    onMessage(listener) {
      worker.on('message', listener);
      return () => void worker.off('message', listener);
    },
    onError(listener) {
      worker.on('error', listener);
      return () => void worker.off('error', listener);
    },
    terminate: () => void worker.terminate(),
  };
  const client = new ResourceStoreWorkerClient(port, undefined, startupLimitMs);
  t.after(async () => {
    client.close();
    await worker.terminate();
  });
  return client.open(scope);
}

const body = (bytes: number, accessedAt: number) =>
  new Uint8Array(bytes).map((_, index) => (index * 31 + accessedAt) % 256);

async function put(
  store: ResourceStore,
  key: ContentKey,
  bytes: number,
  accessedAt: number,
  aliases: string[],
  recordedBytes = bytes,
): Promise<void> {
  await store.putContent({
    ...key,
    data: body(bytes, accessedAt),
    bytes: recordedBytes,
    origin: 'prefetch',
    cohort: 'gate',
    accessedAt,
  });
  for (const alias of aliases) await store.putContentAlias(alias, key);
}

async function seed(store: ResourceStore): Promise<void> {
  const artifact = (id: string): ContentKey => ({ kind: 'artifact', id });
  await put(store, artifact('oldest'), 2_000, 1, ['oldest']);
  // Equal recency keeps id order; insertion order is the reverse.
  await put(store, artifact('tie-b'), 9_000, 5, ['tie-b']);
  await put(store, artifact('tie-a'), 9_000, 5, ['tie-a']);
  await put(store, artifact('two-names'), 3_000, 7, ['z-name', 'a-name']);
  await put(store, artifact('too-large'), 60_000, 9, ['too-large']);
  await put(store, artifact('empty'), 0, 8, ['empty']);
  await put(store, artifact('no-name'), 10, 10, []);
  await put(store, { kind: 'blob', id: 'tie-a' }, 10, 11, ['image']);
  // More rows than one bounded SQLite bind list.
  for (let i = 0; i < 450; i++) await put(store, artifact(`small-${i}`), 20, 4, [`small-${i}`]);
}

const withoutBatch = (store: ResourceStore): ResourceStore => ({
  ...store,
  getAliasedArtifacts: undefined,
});

const small = Array.from({ length: 450 }, (_, i) => `small-${i}`).sort();
/** Worked out by hand from `seed`: newest first, bytes charged once per alias, misfits skipped. */
const expected: [budget: number, ids: string[]][] = [
  [0, ['empty']],
  [5_999, ['empty', ...small.slice(0, 299)]],
  [6_000, ['empty', 'two-names']],
  [20_000, ['empty', 'two-names', 'tie-a', ...small.slice(0, 250)]],
  [40_000, ['empty', 'two-names', 'tie-a', 'tie-b', ...small, 'oldest']],
  [1_000_000, ['too-large', 'empty', 'two-names', 'tie-a', 'tie-b', ...small, 'oldest']],
];

async function verifyBatch(store: ResourceStore): Promise<void> {
  const select = async (from: ResourceStore, budget: number) => {
    return readAliasedArtifacts(from, budget, () => true);
  };
  for (const [budget, ids] of expected)
    for (const [path, from] of [
      ['batch', store],
      ['one by one', withoutBatch(store)],
    ] as const)
      assert.deepEqual(
        (await select(from, budget)).map(({ id }) => id),
        ids,
        `${path}, budget ${budget}`,
      );
  const batch = await select(store, 1_000_000);
  assert.deepEqual(batch, await select(withoutBatch(store), 1_000_000));
  assert.deepEqual(batch[2], {
    kind: 'artifact',
    id: 'two-names',
    bytes: 3_000,
    origin: 'prefetch',
    cohort: 'gate',
    accessedAt: 7,
    aliases: ['a-name', 'z-name'],
    data: body(3_000, 7),
  });

  // Rows whose recorded size is wrong are charged for the body they really have.
  await put(store, { kind: 'artifact', id: 'understated' }, 32, 22, ['understated'], 1);
  await put(store, { kind: 'artifact', id: 'valid' }, 4, 21, ['valid']);
  await put(store, { kind: 'artifact', id: 'next' }, 8, 20, ['next']);
  for (const [budget, ids] of [
    [4, ['valid', 'empty']],
    [40, ['understated', 'valid', 'empty']],
  ] as const)
    for (const from of [store, withoutBatch(store)])
      assert.deepEqual(
        (await select(from, budget)).map(({ id }) => id),
        ids,
        `real sizes, budget ${budget}`,
      );
}

test('native: one batch returns the rows, order and bytes of reading artifacts one by one', async (t) => {
  const store = await openNative(t);
  await seed(store);
  await verifyBatch(store);
});

test('browser worker: the same batch, and startup reads it with one store request', async (t) => {
  const operations: string[] = [];
  const store = await openWorker(t, operations);
  await store.setMetadata({ scope, authority });
  const query = resourceQuery<{ projects: [] }>('config.projects');
  await store.putQuery({ id: query.id, data: { projects: [] }, bytes: 15, observedAt: 123 });
  await seed(store);
  await verifyBatch(store);
  operations.length = 0;
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  const cache = createGatewayResourceCache({ transport, store });
  try {
    const painted = await new Promise<Uint8Array | undefined>((resolve) => {
      cache.observe(query, (state) => {
        if (state.data) resolve(cache.peekContentByAlias?.('small-449'));
      });
    });
    assert.equal(painted?.byteLength, 20, 'reports are resident before the first cached paint');
    assert.equal(operations.filter((name) => name === 'getAliasedArtifacts').length, 1);
    assert.deepEqual(
      operations.filter((name) => name === 'getContent' || name === 'listContent'),
      [],
    );
  } finally {
    await cache.dispose();
  }
});

/** Two connections to one file; `during` runs on the second after a matching read on the first. */
async function openTwoConnections(t: TestContext, afterReading: string) {
  const directory = mkdtempSync(join(tmpdir(), 'aliased-artifacts-'));
  let pending: (() => Promise<void>) | undefined;
  const open = () => {
    const sqlite = new DatabaseSync(join(directory, 'store.sqlite'));
    t.after(() => sqlite.close());
    const database: ResourceSqliteDatabase = {
      run: async (sql, params = []) => void sqlite.prepare(sql).run(...params),
      async all<T>(sql: string, params: readonly SqliteValue[] = []) {
        const rows = sqlite.prepare(sql).all(...params) as T[];
        if (pending && sql.includes(afterReading)) {
          const change = pending;
          pending = undefined;
          await change();
        }
        return rows;
      },
    };
    return createSqliteResourceStore({ database, scope });
  };
  t.after(() => rmSync(directory, { recursive: true }));
  const store = await open();
  const other = await open();
  await put(store, { kind: 'artifact', id: 'newest' }, 4, 9, ['newest']);
  await put(store, { kind: 'artifact', id: 'older' }, 4, 8, ['older']);
  await put(store, { kind: 'artifact', id: 'large' }, 10_000, 7, []);
  return {
    store,
    other,
    reopen: open,
    during(change: () => Promise<void>) {
      pending = change;
    },
    assertChanged: () => assert.equal(pending, undefined, 'the second connection wrote'),
  };
}

for (const [name, afterReading, change, expectedIds] of [
  [
    'an alias added after the listing cannot bring in an uncharged body',
    'resource_content_aliases',
    (other: ResourceStore) => other.putContentAlias('late', { kind: 'artifact', id: 'large' }),
    ['newest'],
  ],
  [
    'an artifact evicted after the listing leaves its budget to the next one',
    'accessed_at',
    (other: ResourceStore) => other.deleteContent({ kind: 'artifact', id: 'newest' }),
    ['older'],
  ],
] as const) {
  test(`two connections: ${name}`, async (t) => {
    const { store, other, during, assertChanged } = await openTwoConnections(t, afterReading);
    during(() => change(other));
    const batch = await readAliasedArtifacts(store, 4, () => true);
    assertChanged();
    assert.deepEqual(
      batch.map(({ id }) => id),
      expectedIds,
    );
  });
}

for (const [name, recreate] of [
  ['deleted', false],
  ['deleted and created again', true],
] as const) {
  test(`two connections: a scope ${name} between two bodies publishes nothing`, async (t) => {
    const { store, other, reopen, during, assertChanged } = await openTwoConnections(
      t,
      'SELECT data',
    );
    await store.setMetadata({ scope, authority });
    const query = resourceQuery<{ projects: string[] }>('config.projects');
    await store.putQuery({ id: query.id, data: { projects: ['x'] }, bytes: 18, observedAt: 1 });
    during(async () => {
      await other.deleteAll();
      if (recreate) await reopen();
    });
    const transport = new ResourceCacheConformanceTransport(scope);
    transport.connection.authority = authority;
    const cache = createGatewayResourceCache({ transport, store });
    try {
      for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      assertChanged();
      assert.equal(store.deleted, true, 'the reader is sealed');
      assert.equal(cache.peekContentByAlias?.('newest'), undefined);
      assert.equal(cache.peekContentByAlias?.('older'), undefined);
      assert.equal(cache.read(query).data, undefined);
    } finally {
      await cache.dispose();
    }
  });
}
