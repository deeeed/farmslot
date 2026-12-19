import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorkGraphProjection } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderWorkGraphSwitcherBar } from './work-graph-canvas-bar.js';
import { renderWorkGraphOverviewCanvas } from './work-graph-overview.js';
import {
  resolveWorkGraphHashSelection,
  resolveWorkGraphSelection,
} from './work-graph-panel-model.js';
import { renderQuickDropDrawer } from './work-graph-quick-drop.js';
import {
  buildWorkGraphUrlHash,
  isWorkGraphUrlRoute,
  readWorkGraphUrlState,
} from './work-graph-url-state.js';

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

test('work-graph URL state reads and writes inside #plan graph tab and defaults to overview', () => {
  assert.equal(isWorkGraphUrlRoute('work-graphs', new URLSearchParams()), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=graph')), true);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams()), true);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('item=bl_42')), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('create=1')), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('sort=title&direction=asc')), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=queue')), false);
  assert.equal(isWorkGraphUrlRoute('plan', new URLSearchParams('tab=ideas')), false);

  assert.equal(readWorkGraphUrlState('#plan')?.viewMode, 'overview');
  assert.equal(readWorkGraphUrlState('#plan?tab=graph')?.viewMode, 'overview');
  assert.equal(readWorkGraphUrlState('#plan?item=bl_42'), null);
  assert.equal(readWorkGraphUrlState('#plan?sort=title&direction=asc'), null);

  const parsed = readWorkGraphUrlState(
    '#plan?tab=graph&workGraphProject=alpha&graph=wg_1&node=n_2&wgSort=title&wgDirection=asc',
  );
  assert.deepEqual(parsed, {
    selectedProject: 'alpha',
    rawGraphId: 'wg_1',
    rawNodeId: 'n_2',
    viewMode: 'swimlanes',
    sortKey: 'title',
    sortDirection: 'asc',
  });
  assert.equal(readWorkGraphUrlState('#plan?tab=graph&view=dag')?.viewMode, 'dag');
  assert.equal(readWorkGraphUrlState('#plan?tab=ideas&graph=wg_1'), null);

  const overviewHash = buildWorkGraphUrlHash(
    {
      selectedProject: '',
      selectedGraphId: 'wg_2',
      selectedNodeKey: 'wg_2:n_5',
      viewMode: 'overview',
      sortKey: 'updated',
      sortDirection: 'desc',
    },
    '#plan?projects=demo&graph=wg_1',
  );
  assert.equal(overviewHash, '#plan?projects=demo');

  const clearedStaleLocal = buildWorkGraphUrlHash(
    {
      selectedProject: 'proj-a',
      globalProjects: ['proj-b'],
      selectedGraphId: '',
      selectedNodeKey: '',
      viewMode: 'overview',
      sortKey: 'updated',
      sortDirection: 'desc',
    },
    '#plan?projects=proj-b&workGraphProject=proj-a',
  );
  assert.equal(clearedStaleLocal, '#plan?projects=proj-b');

  const next = buildWorkGraphUrlHash(
    {
      selectedProject: 'beta',
      selectedGraphId: 'wg_2',
      selectedNodeKey: 'wg_2:n_5',
      viewMode: 'dag',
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
  assert.equal(params.get('view'), 'dag');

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

function collectClickHandlers(value: unknown, out: Array<() => void> = []): Array<() => void> {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const entry of value) collectClickHandlers(entry, out);
    return out;
  }
  if ('strings' in value && 'values' in value) {
    const strings = (value as { strings: readonly string[] }).strings;
    const values = (value as { values: readonly unknown[] }).values;
    for (let i = 0; i < values.length; i += 1) {
      const part = values[i];
      if (typeof part === 'function' && /@click=\s*$/.test(strings[i] ?? '')) {
        out.push(part as () => void);
      } else {
        collectClickHandlers(part, out);
      }
    }
  }
  return out;
}

test('renderWorkGraphOverviewCanvas renders grouped active graphs and invokes focus callbacks on click', () => {
  const g1 = makeGraph('wg_alpha', 'active', '2026-12-17T08:00:00.000Z');
  g1.nodes.push({
    id: 'n_alpha_1',
    graphId: 'wg_alpha',
    kind: 'reference',
    status: 'running',
    waitingOn: [],
    updatedAt: '2026-12-17T08:00:00.000Z',
    reference: { kind: 'github-pr', ref: 'PR #10', title: 'Alpha task', status: 'pending' },
  });
  const g2 = makeGraph('wg_beta', 'waiting', '2026-12-17T07:00:00.000Z');
  g2.nodes.push({
    id: 'n_beta_1',
    graphId: 'wg_beta',
    kind: 'reference',
    status: 'waiting',
    waitingOn: [],
    updatedAt: '2026-12-17T07:00:00.000Z',
    reference: { kind: 'github-pr', ref: 'PR #11', title: 'Beta monitor', status: 'pending' },
  });

  const graphFocusCalls: Array<[string, 'dag' | 'swimlanes']> = [];
  const nodeFocusCalls: Array<[string, string]> = [];
  const tpl = renderWorkGraphOverviewCanvas({
    graphs: [g1, g2],
    backlogItems: [],
    onFocusGraph: (graphId, mode) => graphFocusCalls.push([graphId, mode]),
    onFocusNode: (graphId, nodeId) => nodeFocusCalls.push([graphId, nodeId]),
  });
  const markup = litText(tpl);
  assert.match(markup, /data-testid="?work-graph-multi-overview"?/);
  assert.match(markup, /data-testid="?multi-graph-group-active"?/);
  assert.match(markup, /data-testid="?multi-graph-card-wg_alpha"?/);
  assert.match(markup, /data-testid="?multi-graph-card-wg_beta"?/);
  assert.match(markup, /data-testid="?multi-graph-node-pill-n_alpha_1"?/);
  assert.match(markup, /data-testid="?multi-graph-focus-wg_alpha"?/);
  assert.match(markup, /data-testid="?multi-graph-swimlanes-wg_beta"?/);

  for (const handler of collectClickHandlers(tpl)) handler();
  assert.deepEqual(graphFocusCalls, [
    ['wg_alpha', 'dag'],
    ['wg_alpha', 'dag'],
    ['wg_alpha', 'swimlanes'],
    ['wg_beta', 'dag'],
    ['wg_beta', 'dag'],
    ['wg_beta', 'swimlanes'],
  ]);
  assert.deepEqual(nodeFocusCalls, [
    ['wg_alpha', 'n_alpha_1'],
    ['wg_beta', 'n_beta_1'],
  ]);
});

test('#plan copy uses board words instead of engine jargon', () => {
  const g1 = makeGraph('wg_alpha', 'active', '2026-12-17T08:00:00.000Z');
  const bar = renderWorkGraphSwitcherBar({
    graphs: [g1],
    selectedGraph: g1,
    viewMode: 'swimlanes',
    quickDropOpen: false,
    onSelectGraph: () => undefined,
    onSelectViewMode: () => undefined,
    onToggleQuickDrop: () => undefined,
    onOpenInventory: () => undefined,
  });
  const overview = renderWorkGraphOverviewCanvas({
    graphs: [g1],
    backlogItems: [],
    onFocusGraph: () => undefined,
    onFocusNode: () => undefined,
  });
  const markup = `${litText(bar)} ${litText(overview)}`;
  for (const word of ['Board', 'steps', 'Lanes', 'link', 'Inspect Board', 'Add steps'])
    assert.ok(markup.includes(word), `missing ${word}`);
  const visible = markup.replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(visible, /\b(DAG|Swimlanes|nodes|edges|Quick Drop|multi-graph)\b/i);
});

test('Overview guards Add steps until a plan is open and the drawer displays its target plan', () => {
  const g1 = makeGraph('wg_alpha', 'active', '2026-12-17T08:00:00.000Z');
  let toggleCount = 0;

  const overviewBar = renderWorkGraphSwitcherBar({
    graphs: [g1],
    selectedGraph: null,
    viewMode: 'overview',
    quickDropOpen: false,
    onSelectGraph: () => undefined,
    onSelectViewMode: () => undefined,
    onToggleQuickDrop: () => {
      toggleCount += 1;
    },
    onOpenInventory: () => undefined,
  });
  const overviewMarkup = litText(overviewBar);
  assert.match(overviewMarkup, /Open a plan before adding steps/);
  for (const handler of collectClickHandlers(overviewBar)) handler();
  assert.equal(toggleCount, 0);

  const focusedBar = renderWorkGraphSwitcherBar({
    graphs: [g1],
    selectedGraph: g1,
    viewMode: 'dag',
    quickDropOpen: false,
    onSelectGraph: () => undefined,
    onSelectViewMode: () => undefined,
    onToggleQuickDrop: () => {
      toggleCount += 1;
    },
    onOpenInventory: () => undefined,
  });
  for (const handler of collectClickHandlers(focusedBar)) handler();
  assert.equal(toggleCount, 1);

  const drawerMarkup = litText(
    renderQuickDropDrawer({
      open: true,
      rawInput: 'ACME-101',
      targetGraphTitle: g1.graph.title,
      project: g1.graph.project,
      projects: [g1.graph.project],
      flowType: 'dev',
      pinnedSlotId: '',
      eligibleSlots: [],
      busy: false,
      error: '',
      notice: '',
      disabled: false,
      onInputChange: () => undefined,
      onProjectChange: () => undefined,
      onFlowChange: () => undefined,
      onSlotChange: () => undefined,
      onClear: () => undefined,
      onClose: () => undefined,
      onSubmit: () => undefined,
    }),
  );
  assert.match(drawerMarkup, /data-testid="?quick-drop-target"?/);
  assert.match(drawerMarkup, /Plan wg_alpha/);
});
