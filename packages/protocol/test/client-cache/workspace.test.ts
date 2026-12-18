import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceQuery } from '../../src/client-cache/registry.js';
import { workspaceRetentionEvictions } from '../../src/client-cache/workspace-retention.js';

test('opened file/directory snapshots share slot and run bounds across methods; other runs survive', () => {
  const entries = Array.from({ length: 200 }, (_, i) => {
    const query = resourceQuery(i % 2 ? 'fs.list' : 'fs.read', {
      slotId: 'a',
      runId: 'run-a',
      path: `opened/${i}`,
    });
    return { id: query.id, observedAt: i, bytes: 100 };
  });
  const other = resourceQuery('fs.read', { slotId: 'b', runId: 'run-b', path: 'keep' });
  const query = resourceQuery('fs.read', { slotId: 'a', runId: 'run-a', path: 'next' });
  const victims = workspaceRetentionEvictions(
    query,
    { id: query.id, observedAt: 201, bytes: 100 },
    [...entries, { id: other.id, observedAt: 0, bytes: 100 }],
  );
  assert.deepEqual(victims, { queries: [entries[0].id], content: [] });
  assert.equal(query.persisted, true);
});
test('slot reuse cannot bypass the slot cap, and one run across slots cannot bypass its run cap', () => {
  for (const scope of ['slot', 'run']) {
    const entries = Array.from({ length: 200 }, (_, i) => ({
      id: resourceQuery('fs.read', {
        slotId: scope === 'slot' ? 'shared' : `slot-${i}`,
        runId: scope === 'run' ? 'shared' : `run-${i}`,
        path: `p${i}`,
      }).id,
      observedAt: i,
      bytes: 10,
    }));
    const query = resourceQuery('fs.list', { slotId: 'shared', runId: 'shared', path: 'new' });
    assert.deepEqual(
      workspaceRetentionEvictions(query, { id: query.id, observedAt: 999, bytes: 10 }, entries)
        ?.queries,
      [entries[0].id],
    );
  }
});
test('content bytes share a single portable-store budget across slot and native workspace queries', () => {
  const previous = resourceQuery(
    'native.session.workspace.read',
    { sessionId: 'session', path: 'large' },
    'reader',
  );
  const query = resourceQuery('fs.read', { slotId: 'slot', runId: 'run', path: 'another' });
  const budget = query.retention!.maxBytes;
  assert.deepEqual(
    workspaceRetentionEvictions(query, { id: query.id, observedAt: 2, bytes: 8 * 1024 * 1024 }, [
      { id: previous.id, observedAt: 1, bytes: budget - 1 },
    ])?.queries,
    [previous.id],
  );
});
test('workspace identities never accept client owner keys, command controls or escaping paths', () => {
  for (const extra of [
    { ownerId: 'invented' },
    { forceRefresh: true },
    { path: '../escape' },
    { cwd: '/secret' },
  ])
    assert.throws(() => resourceQuery('fs.read', { slotId: 'slot', path: 'file', ...extra }));
  const a = resourceQuery('native.session.workspace.list', { sessionId: 's', path: '.' }, 'reader');
  const b = resourceQuery(
    'native.session.workspace.list',
    { sessionId: 's', executionNodeId: 'local', path: '.' },
    'reader',
  );
  assert.equal(a.id, b.id);
});

test('batched git.show shares the observed workspace fence', () => {
  const single = resourceQuery('git.show', { slotId: 'slot', ref: 'HEAD', path: 'file' });
  const batch = resourceQuery('git.show', { slotId: 'slot', ref: 'HEAD', paths: ['file'] });
  assert.deepEqual(batch.dependencies, single.dependencies);
  assert.equal(batch.requiresWorkspaceRead, true);
  assert.throws(
    () =>
      resourceQuery('git.show', { slotId: 'slot', ref: 'HEAD', paths: ['file'], command: 'pwd' }),
    /do not accept/,
  );
});

test('reopening old saved bytes changes LRU order without claiming a newer observation', () => {
  const old = resourceQuery('fs.read', { slotId: 'same', runId: 'same', path: 'old-open-again' });
  const next = resourceQuery('fs.read', { slotId: 'same', runId: 'same', path: 'new' });
  const query = resourceQuery('fs.read', { slotId: 'same', runId: 'same', path: 'incoming' });
  const victims = workspaceRetentionEvictions(
    query,
    { id: query.id, observedAt: 30, accessedAt: 30, bytes: 10 },
    [
      { id: old.id, observedAt: 1, accessedAt: 25, bytes: 10 },
      { id: next.id, observedAt: 20, accessedAt: 20, bytes: 10 },
    ],
    20,
  );
  assert.deepEqual(victims?.queries, [next.id]);
});

test('native workspace dependencies require the real reader and retain exact worker pin', () => {
  const params = {
    sessionId: 's',
    executionNodeId: 'node-a',
    worker: { runId: 'run', contextId: 'ctx', generation: 'g', leaseId: 'lease' },
  };
  assert.throws(
    () => resourceQuery('native.session.workspace.list', params),
    /authenticated reader/,
  );
  const query = resourceQuery('native.session.workspace.list', params, 'reader-a');
  assert.deepEqual(query.dependencies, [
    {
      family: 'workspace',
      nodeId: 'node-a',
      sessionId: 's',
      ownerId: 'reader-a',
      contextId: JSON.stringify({
        contextId: 'ctx',
        generation: 'g',
        leaseId: 'lease',
        runId: 'run',
      }),
    },
  ]);
  assert.equal(Reflect.has(query.params as object, 'ownerId'), false);
});
test('an opened snapshot evicts older content in the shared budget, unless it exceeds the budget', () => {
  const query = resourceQuery('fs.read', { slotId: 'slot', path: 'opened' });
  const saved = { id: query.id, observedAt: 10, accessedAt: 20, bytes: 11 };
  const content = [
    {
      kind: 'blob' as const,
      id: 'old',
      bytes: 10,
      origin: 'opened' as const,
      cohort: 'gate' as const,
      accessedAt: 5,
    },
  ];
  assert.deepEqual(workspaceRetentionEvictions(query, saved, [], 20, content), {
    queries: [],
    content: [{ kind: 'blob', id: 'old' }],
  });
  assert.equal(workspaceRetentionEvictions(query, { ...saved, bytes: 21 }, [], 20), undefined);
});

test('external native workspace reads are non-persisted and strictly validated', () => {
  const ext = resourceQuery(
    'native.session.workspace.read',
    { sessionId: 's1', path: '/tmp/runs/trace.json', allowExternal: true },
    'native-owner',
  );
  assert.equal(ext.persisted, false);
  assert.equal(ext.live, false);
  assert.equal(ext.requiresObservedRead, undefined);
  assert.deepEqual(ext.dependencies, []);

  const normal = resourceQuery(
    'native.session.workspace.read',
    { sessionId: 's1', path: 'src/index.ts' },
    'native-owner',
  );
  assert.equal(normal.persisted, true);
  assert.equal(normal.live, true);

  assert.throws(() =>
    resourceQuery(
      'native.session.workspace.read',
      { sessionId: 's1', path: 'relative.txt', allowExternal: true },
      'native-owner',
    ),
  );
  assert.throws(() =>
    resourceQuery(
      'native.session.workspace.read',
      { slotId: 'slot-1', path: '/tmp/trace.json', allowExternal: true },
      'native-owner',
    ),
  );
});

test('native workspace diff scope and baseRef isolate cache keys and reject unsafe refs', () => {
  const defaultChanges = resourceQuery(
    'native.session.workspace.changes',
    { sessionId: 's1' },
    'reader',
  );
  const workingTreeChanges = resourceQuery(
    'native.session.workspace.changes',
    { sessionId: 's1', scope: 'working-tree' },
    'reader',
  );
  const branchDefaultChanges = resourceQuery(
    'native.session.workspace.changes',
    { sessionId: 's1', scope: 'branch' },
    'reader',
  );
  const branchOriginMain = resourceQuery(
    'native.session.workspace.changes',
    { sessionId: 's1', scope: 'branch', baseRef: 'origin/main' },
    'reader',
  );
  const branchMain = resourceQuery(
    'native.session.workspace.changes',
    { sessionId: 's1', scope: 'branch', baseRef: 'main' },
    'reader',
  );

  assert.equal(defaultChanges.id, workingTreeChanges.id);
  assert.notEqual(workingTreeChanges.id, branchDefaultChanges.id);
  assert.notEqual(branchDefaultChanges.id, branchOriginMain.id);
  assert.notEqual(branchOriginMain.id, branchMain.id);

  const workingDiff = resourceQuery(
    'native.session.workspace.diff',
    { sessionId: 's1', path: 'src/app.ts' },
    'reader',
  );
  const branchDiff = resourceQuery(
    'native.session.workspace.diff',
    { sessionId: 's1', path: 'src/app.ts', scope: 'branch', baseRef: 'origin/main' },
    'reader',
  );
  assert.notEqual(workingDiff.id, branchDiff.id);

  for (const invalid of [
    { sessionId: 's1', scope: 'commits' },
    { sessionId: 's1', baseRef: 'main' },
    { sessionId: 's1', scope: 'working-tree', baseRef: 'main' },
    { sessionId: 's1', scope: 'branch', baseRef: '-upload-pack' },
    { sessionId: 's1', scope: 'branch', baseRef: 'main..HEAD' },
    { sessionId: 's1', scope: 'branch', baseRef: 'main;rm -rf /' },
    { sessionId: 's1', scope: 'branch', baseRef: 'bad ref' },
    { sessionId: 's1', scope: 'branch', baseRef: '' },
    { slotId: 'slot-1', scope: 'branch', baseRef: 'main' },
  ]) {
    assert.throws(() => resourceQuery('native.session.workspace.changes', invalid, 'reader'));
  }
});
