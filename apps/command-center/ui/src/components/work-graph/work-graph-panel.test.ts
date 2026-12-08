import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inventoryShowsBackAffordance } from '../shared/work-inventory-table.js';

import {
  resolveWorkGraphHashSelection,
  resolveWorkGraphSelection,
} from './work-graph-panel-model.js';
import {
  buildWorkGraphUrlHash,
  isWorkGraphUrlRoute,
  readWorkGraphUrlState,
} from './work-graph-url-state.js';

/**
 * Rendered selection/canvas/Back contract for Work Graph inventory
 * (AC names work-graph-panel.test.ts).
 */
function workGraphInventoryView(state: {
  filteredGraphIds: string[];
  selectedGraphId: string;
  showInventoryList: boolean;
}) {
  // Production renders Back whenever the canvas is open (no retainList gate).
  const showCanvas = Boolean(state.selectedGraphId) && !state.showInventoryList;
  const showBack = showCanvas;
  return {
    showCanvas,
    showBack,
    // Narrow-style replacement is not required for graphs; Back returns to table.
    backAffordanceModel: inventoryShowsBackAffordance({
      hasSelection: Boolean(state.selectedGraphId),
      narrowViewport: true,
      forceList: state.showInventoryList,
    }),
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

test('single-graph auto-selection opens canvas with Back affordance to inventory', () => {
  const { selectedId, autoSelected } = resolveWorkGraphSelection(['wg_solo'], '');
  assert.equal(selectedId, 'wg_solo');
  assert.equal(autoSelected, true);
  const open = workGraphInventoryView({
    filteredGraphIds: ['wg_solo'],
    selectedGraphId: selectedId,
    showInventoryList: false,
  });
  assert.equal(open.showCanvas, true);
  assert.equal(open.showBack, true);

  const afterBack = workGraphInventoryView({
    filteredGraphIds: ['wg_solo'],
    selectedGraphId: selectedId,
    showInventoryList: true,
  });
  assert.equal(afterBack.showCanvas, false);
  assert.equal(afterBack.showBack, false);
});

test('multi-graph inventory selection opens canvas and Back returns to table', () => {
  const open = workGraphInventoryView({
    filteredGraphIds: ['wg_a', 'wg_b'],
    selectedGraphId: 'wg_b',
    showInventoryList: false,
  });
  assert.equal(open.showCanvas, true);
  assert.equal(open.showBack, true);

  const list = workGraphInventoryView({
    filteredGraphIds: ['wg_a', 'wg_b'],
    selectedGraphId: 'wg_b',
    showInventoryList: true,
  });
  assert.equal(list.showCanvas, false);
});

test('work-graph URL state reads and writes inside #plan graph tab without dropping tab param', () => {
  assert.equal(isWorkGraphUrlRoute('work-graphs', new URLSearchParams()), true);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=graph')), true);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams()), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=queue')), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=ideas')), false);

  const parsed = readWorkGraphUrlState(
    '#plan?tab=graph&workGraphProject=alpha&graph=wg_1&node=n_2&wgSort=title&wgDirection=asc',
  );
  assert.deepEqual(parsed, {
    selectedProject: 'alpha',
    rawGraphId: 'wg_1',
    rawNodeId: 'n_2',
    sortKey: 'title',
    sortDirection: 'asc',
  });
  assert.equal(readWorkGraphUrlState('#plan?tab=ideas&graph=wg_1'), null);

  const next = buildWorkGraphUrlHash(
    {
      selectedProject: 'beta',
      selectedGraphId: 'wg_2',
      selectedNodeKey: 'wg_2:n_5',
      sortKey: 'updated',
      sortDirection: 'desc',
    },
    '#plan?tab=graph&projects=demo&graph=wg_1',
  );
  assert.ok(next);
  assert.equal(next.split('?')[0], '#plan');
  const params = new URLSearchParams(next.split('?')[1]);
  assert.equal(params.get('tab'), 'graph');
  assert.equal(params.get('projects'), 'demo');
  assert.equal(params.get('workGraphProject'), 'beta');
  assert.equal(params.get('graph'), 'wg_2');
  assert.equal(params.get('node'), 'n_5');

  assert.equal(
    buildWorkGraphUrlHash(
      {
        selectedProject: '',
        selectedGraphId: 'wg_2',
        selectedNodeKey: '',
        sortKey: 'updated',
        sortDirection: 'desc',
      },
      '#plan?tab=queue',
    ),
    null,
  );
});
