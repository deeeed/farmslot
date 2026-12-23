import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  type ResourceCacheConnection,
  type ResourceCacheTransport,
  resourceQuery,
  type ResourceReadMethod,
  type ResourceReadResult,
} from '../../src/client-cache/index.js';
import type { ResourceObserversReplaceParams } from '../../src/rpc/resource-observers.js';
import type { WorkspaceIndexResult } from '../../src/rpc/workspace-index.js';
import type { ResourceChangedPayload } from '../../src/transport/events.js';

const query = resourceQuery<WorkspaceIndexResult>('fs.index', { slotId: 'slot-a' });

/** A gateway that holds one list and answers as the indexer does. */
class Transport implements ResourceCacheTransport {
  revision = 'a1';
  requests: unknown[] = [];
  observed: ResourceObserversReplaceParams[] = [];
  answer: (since: string | undefined) => WorkspaceIndexResult = () => ({
    revision: 'a1',
    source: 'git',
    truncated: false,
    full: ['a.ts', 'c.ts'],
  });
  private version = 1;
  private changes = new Set<(payload: ResourceChangedPayload) => void>();
  private readonly connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'none',
    scope: { gatewayUrl: 'ws://index.invalid' },
    authority: { roles: [], workspaceAccess: 'farm' },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: false,
      resourceChanges: {
        version: 1,
        epoch: 'one',
        versionLists: false,
        observedReads: 1,
        upstreamObservers: {
          version: 1,
          methods: ['fs.index', 'native.session.workspace.index'],
        },
      },
    },
  };
  getConnection = () => this.connection;
  onConnectionChange = () => () => {};
  onResourceChanged = (listener: (payload: ResourceChangedPayload) => void) => {
    this.changes.add(listener);
    return () => void this.changes.delete(listener);
  };
  publish() {
    this.version++;
    for (const listener of this.changes)
      listener({
        version: 1,
        epoch: 'one',
        changes: [{ key: query.dependencies[0], revision: this.version, kind: 'updated' }],
      });
  }
  async request<T>(method: string, params: unknown): Promise<ResourceReadResult<T>> {
    this.requests.push(params);
    const { since, ...target } = params as { since?: string };
    const { dependencies } = resourceQuery(method as ResourceReadMethod, target, 'owner-1');
    return {
      data: this.answer(since) as T,
      resourceState: {
        epoch: 'one',
        dependencies: dependencies.map((key) => ({ key, revision: this.version })),
      },
    };
  }
  async replaceObservers(params: ResourceObserversReplaceParams) {
    this.observed.push(params);
    return { version: 1 as const, sequence: params.sequence, applied: true };
  }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 1_500;
  while (!check()) {
    assert(performance.now() < deadline, 'Condition did not arrive');
    await turn();
  }
}

test('a held list asks for what changed, and for the whole list when the delta does not fit', async (t) => {
  const transport = new Transport();
  const cache = createGatewayResourceCache({ transport, store: createMemoryResourceStore() });
  t.after(() => cache.dispose());
  const stop = cache.observe(query, () => {});
  await until(() => cache.read(query).status === 'ready');
  assert.deepEqual(transport.requests, [{ slotId: 'slot-a' }]);
  assert.deepEqual(
    transport.observed.at(-1)?.queries.map((observed) => observed.method),
    ['fs.index'],
  );

  const base = { source: 'git', truncated: false } as const;
  transport.answer = () => ({
    ...base,
    revision: 'b2',
    delta: { from: 'a1', added: ['b.ts'], removed: ['c.ts'] },
  });
  transport.publish();
  await until(() => cache.read(query).data?.revision === 'b2');
  assert.deepEqual(cache.read(query).data?.full, ['a.ts', 'b.ts']);
  assert.deepEqual(transport.requests.at(-1), { slotId: 'slot-a', since: 'a1' });

  const held = cache.read(query).data;
  transport.answer = () => ({
    ...base,
    revision: 'b2',
    delta: { from: 'b2', added: [], removed: [] },
  });
  await cache.retry(query);
  assert.equal(cache.read(query).data, held, 'an unchanged list keeps the held one');

  // A delta from a list this client does not hold.
  transport.answer = (since) =>
    since
      ? { ...base, revision: 'c3', delta: { from: 'ff', added: ['x'], removed: [] } }
      : { ...base, revision: 'c3', full: ['z.ts'] };
  await cache.retry(query);
  assert.deepEqual(cache.read(query).data?.full, ['z.ts']);

  stop();
  await until(() => transport.observed.at(-1)?.queries.length === 0);
});

test('slots and sessions share one allowance, and a session list needs its reader', () => {
  const session = resourceQuery('native.session.workspace.index', { sessionId: 's' }, 'owner-1');
  assert.equal(query.retention?.cohort, session.retention?.cohort);
  assert.deepEqual([query.retention?.maxEntries, query.retention?.maxBytes], [8, 40 * 1024 * 1024]);
  assert.equal(session.dependencies[0]?.family, 'workspace-index');
  assert.throws(() => resourceQuery('fs.index', { slotId: 'a', path: 'x' }), /one workspace/);
  assert.throws(() => resourceQuery('fs.index', { slotId: 'a', since: '../x' }), /revision/);
});

test('the ninth workspace, or the 41st megabyte, drops the list read longest ago', async (t) => {
  const store = createMemoryResourceStore();
  const transport = new Transport();
  const cache = createGatewayResourceCache({ transport, store });
  t.after(() => cache.dispose());
  const saved = async () => (await store.listQueries()).map((row) => row.id);
  const read = async (index: number) => {
    const target =
      index % 2
        ? resourceQuery('native.session.workspace.index', { sessionId: `s${index}` }, 'owner-1')
        : resourceQuery('fs.index', { slotId: `s${index}` });
    const stop = cache.observe(target, () => {});
    const deadline = performance.now() + 1_500;
    while (!(await saved()).includes(target.id)) {
      assert(performance.now() < deadline, `${target.id} was not saved`);
      await turn();
    }
    stop();
    // Lists are dropped by age, in milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 2));
    return target.id;
  };
  const ids: string[] = [];
  for (let index = 0; index < 9; index++) ids.push(await read(index));
  assert.deepEqual((await saved()).sort(), ids.slice(1).sort());

  transport.answer = () => ({
    revision: 'b2',
    source: 'git',
    truncated: false,
    full: ['x'.repeat(9 * 1024 * 1024)],
  });
  const large: string[] = [];
  for (let index = 10; index < 15; index++) large.push(await read(index));
  const left = await saved();
  assert.deepEqual(left.filter((id) => large.includes(id)).sort(), large.slice(1).sort());
});
