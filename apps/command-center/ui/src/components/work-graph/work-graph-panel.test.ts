import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorkGraphProjection } from '@farmslot/protocol';

import {
  resolveWorkGraphHashSelection,
  resolveWorkGraphSelection,
} from './work-graph-panel-model.js';

function makeGraph(
  id: string,
  status: WorkGraphProjection['graph']['status'],
  updatedAt: string,
): WorkGraphProjection {
  return {
    graph: {
      id,
      version: 1,
      project: 'acme-app',
      title: `Plan ${id}`,
      source: { kind: 'manual' },
      status,
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: updatedAt,
      updatedAt,
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
  };
}

/**
 * Direct-canvas + inline switcher + explicit inventory toggle contract for WorkGraphPanel.
 */
function workGraphCanvasView(state: {
  filteredGraphs: WorkGraphProjection[];
  selectedGraphId: string;
  showInventoryList: boolean;
}) {
  const { selectedId, autoSelected } = resolveWorkGraphSelection(
    state.filteredGraphs,
    state.selectedGraphId,
  );
  const showCanvas = Boolean(selectedId) && !state.showInventoryList;
  return {
    selectedId,
    autoSelected,
    showCanvas,
    showInlineSwitcher: showCanvas,
    showInventoryToggle: showCanvas,
    showInventoryTable: !showCanvas,
  };
}

test('work-graph hash selection drops graphs outside the filtered project set', () => {
  const resolved = resolveWorkGraphHashSelection({
    filteredGraphIds: ['wg_in_project'],
    rawGraphId: 'wg_other_project',
    rawNodeId: 'node-1',
    nodeExists: () => false,
  });
  assert.equal(resolved.selectedGraphId, 'wg_in_project');
  assert.equal(resolved.selectedNodeKey, '');
  assert.equal(resolved.changed, true);
});

test('deep-link graph id is preserved until the filtered graph set hydrates', () => {
  const beforeData = resolveWorkGraphHashSelection({
    filteredGraphIds: [],
    rawGraphId: 'wg_inventory-graph-proof-b',
    rawNodeId: '',
  });
  assert.equal(beforeData.selectedGraphId, 'wg_inventory-graph-proof-b');
  assert.equal(beforeData.changed, false);
  const afterData = resolveWorkGraphHashSelection({
    filteredGraphIds: ['wg_inventory-graph-proof-a', 'wg_inventory-graph-proof-b'],
    rawGraphId: 'wg_inventory-graph-proof-b',
    rawNodeId: '',
  });
  assert.equal(afterData.selectedGraphId, 'wg_inventory-graph-proof-b');
  assert.equal(afterData.changed, false);
});

test('work-graph hash selection keeps node only when it belongs to the resolved graph', () => {
  const ok = resolveWorkGraphHashSelection({
    filteredGraphIds: ['wg_a', 'wg_b'],
    rawGraphId: 'wg_a',
    rawNodeId: 'n1',
    nodeExists: (graphId, nodeId) => graphId === 'wg_a' && nodeId === 'n1',
  });
  assert.equal(ok.selectedGraphId, 'wg_a');
  assert.equal(ok.selectedNodeKey, 'wg_a:n1');
  assert.equal(ok.changed, false);

  const staleNode = resolveWorkGraphHashSelection({
    filteredGraphIds: ['wg_a', 'wg_b'],
    rawGraphId: 'wg_a',
    rawNodeId: 'missing',
    nodeExists: () => false,
  });
  assert.equal(staleNode.selectedNodeKey, '');
  assert.equal(staleNode.changed, true);
});

test('single-graph auto-selection opens directly onto canvas with inline switcher and inventory toggle', () => {
  const solo = makeGraph('wg_solo', 'active', '2026-12-08T08:00:00.000Z');
  const open = workGraphCanvasView({
    filteredGraphs: [solo],
    selectedGraphId: '',
    showInventoryList: false,
  });
  assert.equal(open.selectedId, 'wg_solo');
  assert.equal(open.autoSelected, true);
  assert.equal(open.showCanvas, true);
  assert.equal(open.showInlineSwitcher, true);
  assert.equal(open.showInventoryToggle, true);

  const toggledToInventory = workGraphCanvasView({
    filteredGraphs: [solo],
    selectedGraphId: open.selectedId,
    showInventoryList: true,
  });
  assert.equal(toggledToInventory.showCanvas, false);
  assert.equal(toggledToInventory.showInventoryTable, true);
});

test('multi-graph opens directly onto best active graph without mandatory inventory click, and supports explicit inventory toggle', () => {
  const completed = makeGraph('wg_done', 'done', '2026-12-08T10:00:00.000Z');
  const active = makeGraph('wg_active', 'active', '2026-12-08T09:00:00.000Z');

  // Landing with no prior selection immediately opens the active graph canvas.
  const initial = workGraphCanvasView({
    filteredGraphs: [completed, active],
    selectedGraphId: '',
    showInventoryList: false,
  });
  assert.equal(initial.selectedId, 'wg_active');
  assert.equal(initial.autoSelected, true);
  assert.equal(initial.showCanvas, true);
  assert.equal(initial.showInlineSwitcher, true);

  // Switching via inline switcher keeps the canvas open on the newly picked graph.
  const switched = workGraphCanvasView({
    filteredGraphs: [completed, active],
    selectedGraphId: 'wg_done',
    showInventoryList: false,
  });
  assert.equal(switched.selectedId, 'wg_done');
  assert.equal(switched.autoSelected, false);
  assert.equal(switched.showCanvas, true);

  // Clicking All plans (N) explicitly opens the full inventory list.
  const inventory = workGraphCanvasView({
    filteredGraphs: [completed, active],
    selectedGraphId: 'wg_done',
    showInventoryList: true,
  });
  assert.equal(inventory.showCanvas, false);
  assert.equal(inventory.showInventoryTable, true);
});
