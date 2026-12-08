import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorkGraphProjection } from '@farmslot/protocol';

import {
  orderWorkGraphsForAutoOpen,
  pickBestActiveWorkGraph,
  resolveWorkGraphHashSelection,
  resolveWorkGraphSelection,
  sortWorkGraphInventory,
  workGraphInventoryStats,
} from './work-graph-panel-model.js';

function node(
  graphId: string,
  id: string,
  status: WorkGraphProjection['nodes'][number]['status'],
  title: string,
): WorkGraphProjection['nodes'][number] {
  return {
    id,
    graphId,
    kind: 'backlog',
    status,
    title,
    waitingOn: [],
    updatedAt: '2026-07-01T00:00:00.000Z',
  } as WorkGraphProjection['nodes'][number];
}

function graph(
  id: string,
  overrides: Partial<WorkGraphProjection['graph']> & {
    nodes?: WorkGraphProjection['nodes'];
  } = {},
): WorkGraphProjection {
  const { nodes, ...graphOverrides } = overrides;
  return {
    graph: {
      id,
      title: `Graph ${id}`,
      project: 'project-a',
      status: 'active',
      updatedAt: '2026-07-01T00:00:00.000Z',
      createdAt: '2026-07-01T00:00:00.000Z',
      ...graphOverrides,
    },
    nodes: nodes ?? [
      node(id, `${id}-n1`, 'succeeded', 'Done'),
      node(id, `${id}-n2`, 'running', 'Active'),
      node(id, `${id}-n3`, 'waiting', 'Blocked'),
    ],
    edges: [],
    gates: [],
    ledger: [],
  } as unknown as WorkGraphProjection;
}

test('workGraphInventoryStats counts progress, active, and blocked nodes', () => {
  const stats = workGraphInventoryStats(graph('g1'));
  assert.equal(stats.total, 3);
  assert.equal(stats.active, 1);
  assert.equal(stats.blocked, 1);
  assert.equal(stats.progress, 33);
});

test('sortWorkGraphInventory orders by project then id', () => {
  const sorted = sortWorkGraphInventory(
    [graph('b', { project: 'zeta', title: 'B' }), graph('a', { project: 'alpha', title: 'A' })],
    'project',
    'asc',
  );
  assert.deepEqual(
    sorted.map((item) => item.graph.id),
    ['a', 'b'],
  );
});

test('single-graph auto-selection opens directly onto canvas', () => {
  const only = graph('solo');
  const { selectedId, autoSelected } = resolveWorkGraphSelection([only], '');
  assert.equal(selectedId, 'solo');
  assert.equal(autoSelected, true);
});

test('pickBestActiveWorkGraph prefers active/waiting/needs-attention over done/archived, then most recent', () => {
  const archived = graph('g-archived', {
    status: 'archived',
    updatedAt: '2026-12-08T12:00:00.000Z',
  });
  const doneRecent = graph('g-done', {
    status: 'done',
    updatedAt: '2026-12-08T11:00:00.000Z',
  });
  const planning = graph('g-planning', {
    status: 'planning',
    updatedAt: '2026-12-08T10:00:00.000Z',
  });
  const waitingOlder = graph('g-waiting', {
    status: 'waiting',
    updatedAt: '2026-12-07T09:00:00.000Z',
  });
  const needsAttentionNewer = graph('g-attn', {
    status: 'needs-attention',
    updatedAt: '2026-12-08T08:00:00.000Z',
  });

  const best = pickBestActiveWorkGraph([
    archived,
    doneRecent,
    planning,
    waitingOlder,
    needsAttentionNewer,
  ]);
  assert.equal(best?.graph.id, 'g-attn');

  assert.deepEqual(
    orderWorkGraphsForAutoOpen([
      archived,
      doneRecent,
      planning,
      waitingOlder,
      needsAttentionNewer,
    ]).map((g) => g.graph.id),
    ['g-attn', 'g-waiting', 'g-planning', 'g-done', 'g-archived'],
  );
});

test('resolveWorkGraphSelection auto-picks best active graph when multi-graph selection is empty or stale', () => {
  const doneGraph = graph('g-done', {
    status: 'done',
    updatedAt: '2026-12-08T12:00:00.000Z',
  });
  const activeGraph = graph('g-active', {
    status: 'active',
    updatedAt: '2026-12-08T09:00:00.000Z',
  });

  const fromEmpty = resolveWorkGraphSelection([doneGraph, activeGraph], '');
  assert.equal(fromEmpty.selectedId, 'g-active');
  assert.equal(fromEmpty.autoSelected, true);

  const fromStale = resolveWorkGraphSelection([doneGraph, activeGraph], 'missing');
  assert.equal(fromStale.selectedId, 'g-active');
  assert.equal(fromStale.autoSelected, true);

  const explicit = resolveWorkGraphSelection([doneGraph, activeGraph], 'g-done');
  assert.equal(explicit.selectedId, 'g-done');
  assert.equal(explicit.autoSelected, false);
});

test('project filter selection drops graphs outside the filtered set and picks best in-project graph', () => {
  const solo = resolveWorkGraphSelection(['solo-in-project'], 'other-project-graph');
  assert.equal(solo.selectedId, 'solo-in-project');
  assert.equal(solo.autoSelected, true);

  const multi = resolveWorkGraphSelection(
    [
      graph('done-in-project', { status: 'done', updatedAt: '2026-12-08T12:00:00.000Z' }),
      graph('waiting-in-project', { status: 'waiting', updatedAt: '2026-12-08T08:00:00.000Z' }),
    ],
    'other-project-graph',
  );
  assert.equal(multi.selectedId, 'waiting-in-project');
  assert.equal(multi.autoSelected, true);

  const empty = resolveWorkGraphSelection([], 'other-project-graph');
  assert.equal(empty.selectedId, '');
  assert.equal(empty.autoSelected, false);
});

test('hash selection while graphs are empty keeps raw deep-link ids (no rewrite)', () => {
  const pending = resolveWorkGraphHashSelection({
    filteredGraphIds: [],
    rawGraphId: 'wg_inventory-graph-proof-b',
    rawNodeId: 'node-1',
  });
  assert.equal(pending.selectedGraphId, 'wg_inventory-graph-proof-b');
  assert.equal(pending.selectedNodeKey, 'wg_inventory-graph-proof-b:node-1');
  assert.equal(pending.changed, false);
});
