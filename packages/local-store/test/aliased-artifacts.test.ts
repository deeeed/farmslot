import assert from 'node:assert/strict';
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
import { createSqliteResourceStore } from '../src/sqlite-store.js';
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

async function put(
  store: ResourceStore,
  key: ContentKey,
  bytes: number,
  accessedAt: number,
  aliases: string[],
): Promise<void> {
  const data = new Uint8Array(bytes).map((_, index) => (index * 31 + accessedAt) % 256);
  await store.putContent({ ...key, data, bytes, origin: 'prefetch', cohort: 'gate', accessedAt });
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

async function verifyBatch(store: ResourceStore): Promise<void> {
  for (const budget of [0, 5_999, 6_000, 20_000, 40_000, 1_000_000]) {
    const batch = await readAliasedArtifacts(store, budget);
    const single = await readAliasedArtifacts(withoutBatch(store), budget);
    assert.deepEqual(batch, single, `budget ${budget}`);
  }
  const batch = await readAliasedArtifacts(store, 40_000);
  assert.deepEqual(
    batch.slice(0, 4).map(({ id }) => id),
    ['empty', 'two-names', 'tie-a', 'tie-b'],
  );
  assert.equal(batch.length, 455);
  assert.deepEqual(batch[1]?.aliases, ['a-name', 'z-name']);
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
