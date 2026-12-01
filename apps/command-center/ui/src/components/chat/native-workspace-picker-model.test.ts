import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionCatalogResult } from '@farmslot/protocol';
import { nativeLaunchChoices } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

import {
  type NativeWorkspacePickDetail,
  NativeWorkspacePicker,
} from './native-workspace-picker.js';
import {
  expandCustomFolderPath,
  extractNativePickerNodes,
  filterWorkspaceChoices,
  formatWorkspaceTriggerSummary,
  groupWorkspaceChoices,
  looksLikeDirectoryPath,
  resolveNativeNodeSelectionState,
  suggestCustomFolderRoots,
  validateCustomFolderSelection,
} from './native-workspace-picker-model.js';

function singleNodeCatalog(): NativeSessionCatalogResult {
  return {
    runners: [],
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/arthur' },
    ],
    contexts: [
      {
        executionNodeId: 'macpro',
        cwd: '/Users/arthur/dev/farmslot',
        label: 'farmslot-1',
        project: 'farmslot',
        slotId: 'farmslot-1',
      },
      {
        executionNodeId: 'macpro',
        cwd: '/Users/arthur/dev/companion',
        label: 'companion-1',
        project: 'companion',
        slotId: 'companion-1',
      },
    ],
  };
}

function multiNodeCatalog(): NativeSessionCatalogResult {
  return {
    runners: [],
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/arthur' },
      { executionNodeId: 'macwork', label: 'macwork', homeDirectory: '/Users/work' },
      {
        executionNodeId: 'mini',
        label: 'mini',
        homeDirectory: '/Users/mini',
        unavailableReason: 'Offline',
      },
    ],
    contexts: [
      {
        executionNodeId: 'macpro',
        cwd: '/Users/arthur/dev/farmslot',
        label: 'farmslot-macpro',
        project: 'farmslot',
        slotId: 'farmslot-macpro',
      },
      {
        executionNodeId: 'macwork',
        cwd: '/Users/work/dev/metamask-mobile',
        label: 'mm-macwork',
        project: 'metamask-mobile',
        slotId: 'mm-macwork',
      },
      {
        executionNodeId: 'macwork',
        cwd: '/Users/work/dev/farmslot',
        label: 'farmslot-macwork',
        project: 'farmslot',
        slotId: 'farmslot-macwork',
      },
    ],
  };
}

test('single available node skips the node picker completely and auto-selects that node', () => {
  const catalog = singleNodeCatalog();
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);
  const state = resolveNativeNodeSelectionState(nodes);

  assert.equal(state.showNodePills, false);
  assert.equal(state.autoSelectedNodeId, 'macpro');
  assert.equal(state.effectiveNodeFilter, 'macpro');
  assert.deepEqual(state.filterPills, []);
  assert.equal(state.customTargetNodeId, 'macpro');

  const visible = filterWorkspaceChoices(choices, state);
  assert.deepEqual(
    visible.map((c) => c.label),
    ['companion-1', 'farmslot-1'],
  );

  const customValidation = validateCustomFolderSelection(
    '/Users/arthur/scratch/anything',
    state.customTargetNodeId,
    state.nodes,
  );
  assert.deepEqual(customValidation, {
    ok: true,
    executionNodeId: 'macpro',
    cwd: '/Users/arthur/scratch/anything',
    key: 'custom:macpro',
  });
});

test('1 available node plus 1 offline node still skips node filter pills and auto-selects the connected node', () => {
  const catalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/arthur' },
      {
        executionNodeId: 'mini',
        label: 'mini',
        homeDirectory: '/Users/mini',
        unavailableReason: 'Disconnected',
      },
    ],
    contexts: [
      {
        executionNodeId: 'macpro',
        cwd: '/Users/arthur/dev/farmslot',
        label: 'farmslot-1',
        project: 'farmslot',
      },
      {
        executionNodeId: 'mini',
        cwd: '/Users/mini/dev/farmslot',
        label: 'farmslot-mini',
        project: 'farmslot',
      },
    ],
  };
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);
  const state = resolveNativeNodeSelectionState(nodes);

  assert.equal(state.showNodePills, false);
  assert.equal(state.autoSelectedNodeId, 'macpro');
  assert.equal(state.customTargetNodeId, 'macpro');
  assert.deepEqual(
    filterWorkspaceChoices(choices, state).map((c) => c.label),
    ['farmslot-1'],
  );
});

test('2+ available nodes show All + per-node filter pills and filter workspaces accurately', () => {
  const catalog = multiNodeCatalog();
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);

  const allState = resolveNativeNodeSelectionState(nodes, { requestedNodeFilter: 'all' });
  assert.equal(allState.showNodePills, true);
  assert.equal(allState.autoSelectedNodeId, null);
  assert.deepEqual(
    allState.filterPills.map((p) => ({ id: p.id, label: p.label, count: p.count })),
    [
      { id: 'all', label: 'All', count: 3 },
      { id: 'macpro', label: 'macpro', count: 1 },
      { id: 'macwork', label: 'macwork', count: 2 },
      { id: 'mini', label: 'mini', count: 0 },
    ],
  );
  assert.equal(filterWorkspaceChoices(choices, allState).length, 3);

  const macworkState = resolveNativeNodeSelectionState(nodes, { requestedNodeFilter: 'macwork' });
  const macworkWorkspaces = filterWorkspaceChoices(choices, macworkState);
  assert.deepEqual(
    macworkWorkspaces.map((c) => c.label),
    ['farmslot-macwork', 'mm-macwork'],
  );
  // Active node filter becomes the default target node for Custom Folder too!
  assert.equal(macworkState.customTargetNodeId, 'macwork');

  const grouped = groupWorkspaceChoices(macworkWorkspaces);
  assert.deepEqual(
    grouped.map((g) => g.name),
    ['farmslot', 'metamask-mobile'],
  );

  // Search query combines with node filter
  assert.deepEqual(
    filterWorkspaceChoices(choices, macworkState, 'metamask').map((c) => c.label),
    ['mm-macwork'],
  );
});

test('custom folder validation and quick roots work on multi-node and reject invalid or offline targets', () => {
  const catalog = multiNodeCatalog();
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);

  const ok = validateCustomFolderSelection('/Volumes/Work/experiments', 'macwork', nodes);
  assert.deepEqual(ok, {
    ok: true,
    executionNodeId: 'macwork',
    cwd: '/Volumes/Work/experiments',
    key: 'custom:macwork',
  });

  const empty = validateCustomFolderSelection('   ', 'macwork', nodes);
  assert.equal(empty.ok, false);
  assert.match(empty.error ?? '', /folder path/i);

  const offline = validateCustomFolderSelection('/Users/mini/test', 'mini', nodes);
  assert.equal(offline.ok, false);
  assert.match(offline.error ?? '', /offline/i);

  const roots = suggestCustomFolderRoots(
    choices,
    nodes,
    [
      { executionNodeId: 'macwork', cwd: '/Users/work/custom-tool' },
      { executionNodeId: 'macpro', cwd: '/Users/arthur/ignored-other-node' },
    ],
    'macwork',
  );
  assert.deepEqual(
    roots.map((r) => ({ path: r.path, kind: r.kind })),
    [
      { path: '/Users/work', kind: 'home' },
      { path: '/Users/work/dev', kind: 'root' },
      { path: '/Users/work/custom-tool', kind: 'recent' },
    ],
  );

  assert.equal(looksLikeDirectoryPath('/Users/arthur/tmp'), true);
  assert.equal(looksLikeDirectoryPath('~/projects'), true);
  assert.equal(looksLikeDirectoryPath('farmslot'), false);
});

test('formatWorkspaceTriggerSummary summarizes workspace, custom folder, and unavailable node states', () => {
  const catalog = multiNodeCatalog();
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);
  const state = resolveNativeNodeSelectionState(nodes);

  const wsSummary = formatWorkspaceTriggerSummary(choices, state, {
    value: choices[0].key,
    executionNodeId: choices[0].executionNodeId,
    cwd: choices[0].cwd,
    customCwd: false,
  });
  assert.equal(wsSummary.title, choices[0].label);
  assert.equal(wsSummary.badge, choices[0].executionNodeId);

  const customSummary = formatWorkspaceTriggerSummary(choices, state, {
    value: 'custom:macwork',
    executionNodeId: 'macwork',
    cwd: '/Users/work/scratch-app',
    customCwd: true,
  });
  assert.equal(customSummary.title, 'Custom · scratch-app');
  assert.equal(customSummary.subtitle, '/Users/work/scratch-app');
  assert.equal(customSummary.badge, 'macwork');

  const offlineSummary = formatWorkspaceTriggerSummary(choices, state, {
    value: '',
    executionNodeId: 'mini',
    cwd: '',
    customCwd: false,
  });
  assert.match(offlineSummary.title, /mini.*Unavailable/);
});

interface WorkspacePickerHarness {
  opened: boolean;
  tab: 'workspaces' | 'custom';
  query: string;
  nodeFilter: string;
  customNodeId: string;
  customPath: string;
  customError: string;
  activeIndex: number;
  openModal(initialTab?: 'workspaces' | 'custom'): Promise<void>;
  render(): unknown;
}

function createPickerHarness(catalog: NativeSessionCatalogResult) {
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const picker = Object.create(NativeWorkspacePicker.prototype) as WorkspacePickerHarness;
  const emitted: NativeWorkspacePickDetail[] = [];
  Object.defineProperty(picker, 'updateComplete', { value: Promise.resolve(true) });
  Object.assign(picker, {
    requestUpdate: () => undefined,
    renderRoot: { querySelector: () => null },
    listboxId: 'test-ws-list',
    dispatchEvent: (event: Event) => {
      if (event.type === 'change') {
        emitted.push((event as CustomEvent<NativeWorkspacePickDetail>).detail);
      }
      return true;
    },
    choices,
    catalogNodes: catalog.executionNodes ?? [],
    unavailableNodes: [],
    sessions: [],
    value: choices[0]?.key ?? '',
    executionNodeId: choices[0]?.executionNodeId ?? 'local',
    cwd: choices[0]?.cwd ?? '',
    customCwd: false,
    disabled: false,
    opened: false,
    tab: 'workspaces',
    query: '',
    nodeFilter: 'all',
    customNodeId: '',
    customPath: '',
    customError: '',
    activeIndex: 0,
  });
  return { picker, emitted };
}

test('NativeWorkspacePicker skips node pills on single node and launches custom folder cleanly', async () => {
  const { picker, emitted } = createPickerHarness(singleNodeCatalog());
  await picker.openModal();

  const wsHtml = litText(picker.render());
  assert.match(wsHtml, /farmslot-1/);
  assert.doesNotMatch(wsHtml, /native-node-filter-pills/);
  assert.doesNotMatch(wsHtml, /<select\b/i);

  (Reflect.get(picker, 'switchTab') as (next: 'workspaces' | 'custom') => void).call(
    picker,
    'custom',
  );
  const customHtml = litText(picker.render());
  assert.match(customHtml, /native-modal-custom-cwd/);
  assert.doesNotMatch(customHtml, /native-custom-node-pills/);

  picker.customPath = '/Users/arthur/non-slot-project';
  (Reflect.get(picker, 'confirmCustomFolder') as () => void).call(picker);
  assert.equal(picker.opened, false);
  assert.deepEqual(emitted, [
    {
      key: 'custom:macpro',
      kind: 'custom',
      executionNodeId: 'macpro',
      cwd: '/Users/arthur/non-slot-project',
    },
  ]);
});

test('NativeWorkspacePicker renders node filter pills on multi-node and supports custom folders on chosen node', async () => {
  const { picker, emitted } = createPickerHarness(multiNodeCatalog());
  await picker.openModal();

  const wsHtml = litText(picker.render());
  assert.match(wsHtml, /native-node-filter-pills/);
  assert.match(wsHtml, /data-node-pill=all/);
  assert.match(wsHtml, /data-node-pill=macpro/);
  assert.match(wsHtml, /data-node-pill=macwork/);
  assert.doesNotMatch(wsHtml, /<select\b/i);

  // Filter to macpro
  picker.nodeFilter = 'macpro';
  const filteredHtml = litText(picker.render());
  assert.match(filteredHtml, /farmslot-macpro/);
  assert.doesNotMatch(filteredHtml, /mm-macwork/);

  // Direct custom path from search input
  picker.query = '/Users/arthur/adhoc-folder';
  assert.match(litText(picker.render()), /native-direct-custom-path/);

  // Switch to custom folder tab and pick macwork
  (Reflect.get(picker, 'switchTab') as (next: 'workspaces' | 'custom') => void).call(
    picker,
    'custom',
  );
  const customHtml = litText(picker.render());
  assert.match(customHtml, /native-custom-node-pills/);
  (Reflect.get(picker, 'selectCustomNode') as (nodeId: string) => void).call(picker, 'macwork');
  picker.customPath = '/Users/work/any-directory';
  (Reflect.get(picker, 'confirmCustomFolder') as () => void).call(picker);

  assert.deepEqual(emitted, [
    {
      key: 'custom:macwork',
      kind: 'custom',
      executionNodeId: 'macwork',
      cwd: '/Users/work/any-directory',
    },
  ]);
});

test('tilde paths expand against selected node home directory and reject unknown home or relative paths', () => {
  const catalog = multiNodeCatalog();
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);

  assert.deepEqual(validateCustomFolderSelection('~', 'macwork', nodes), {
    ok: true,
    executionNodeId: 'macwork',
    cwd: '/Users/work',
    key: 'custom:macwork',
  });
  assert.deepEqual(validateCustomFolderSelection('~/scratch/demo/', 'macwork', nodes), {
    ok: true,
    executionNodeId: 'macwork',
    cwd: '/Users/work/scratch/demo',
    key: 'custom:macwork',
  });

  const relative = validateCustomFolderSelection('scratch/demo', 'macwork', nodes);
  assert.equal(relative.ok, false);
  assert.match(relative.error ?? '', /absolute/i);

  const unknownHome = expandCustomFolderPath('~/scratch', '');
  assert.equal(unknownHome.path, '');
  assert.match(unknownHome.error ?? '', /absolute/i);
});

test('global machine filters exclude filtered-out nodes from picker and custom folder targets', () => {
  const catalog = multiNodeCatalog();
  // Global filter limits choices to macpro only; catalogNodes still lists all machines.
  const filteredChoices = nativeLaunchChoices(catalog, { projects: [], machines: ['macpro'] });
  const nodes = extractNativePickerNodes(filteredChoices, catalog.executionNodes);
  assert.deepEqual(
    nodes.map((n) => n.id),
    ['macpro'],
  );
  const state = resolveNativeNodeSelectionState(nodes);
  assert.equal(state.showNodePills, false);
  assert.equal(state.autoSelectedNodeId, 'macpro');
  assert.equal(state.customTargetNodeId, 'macpro');

  // If a node lacks an eligible custom choice, customAllowed must be false.
  const workspaceOnlyChoices = filteredChoices.filter((c) => c.kind === 'workspace');
  const workspaceOnlyNodes = extractNativePickerNodes(workspaceOnlyChoices, catalog.executionNodes);
  assert.equal(workspaceOnlyNodes[0]?.customAllowed, false);
  const rejected = validateCustomFolderSelection('/Users/arthur/tmp', 'macpro', workspaceOnlyNodes);
  assert.equal(rejected.ok, false);
});

test('workspace node filter drives inferred custom target for direct-path launch and preserves bound node if it goes offline', async () => {
  const catalog = multiNodeCatalog();
  const { picker, emitted } = createPickerHarness(catalog);
  await picker.openModal();

  // Filter Workspaces tab to macwork (node B) — workspace rows expose data-choice-value
  picker.nodeFilter = 'macwork';
  assert.match(litText(picker.render()), /data-choice-value=/);

  // Then type ~/adhoc to use direct-path CTA targeting macwork
  picker.query = '~/adhoc';
  const html = litText(picker.render());
  assert.match(html, /on macwork/);
  assert.match(html, /data-no-listbox-enter/);

  // Enter while focused on a data-no-listbox-enter CTA must not hijack and pick a workspace
  let prevented = false;
  (Reflect.get(picker, 'onWorkspaceKeydown') as (event: unknown) => void).call(picker, {
    key: 'Enter',
    target: { hasAttribute: (name: string) => name === 'data-no-listbox-enter' },
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => undefined,
  });
  assert.equal(prevented, false);
  assert.equal(emitted.length, 0);

  // Direct-path confirm targets macwork (not macpro) and expands ~/adhoc against macwork's home
  (Reflect.get(picker, 'confirmCustomFolder') as (override?: string) => void).call(
    picker,
    picker.query,
  );
  assert.deepEqual(emitted, [
    {
      key: 'custom:macwork',
      kind: 'custom',
      executionNodeId: 'macwork',
      cwd: '/Users/work/adhoc',
    },
  ]);

  // Now open custom tab on macwork, type a draft path, and simulate macwork going offline
  await picker.openModal('workspaces');
  picker.nodeFilter = 'macwork';
  (Reflect.get(picker, 'switchTab') as (next: 'workspaces' | 'custom') => void).call(
    picker,
    'custom',
  );
  assert.equal(picker.customNodeId, 'macwork');
  picker.customPath = '/Users/work/private-draft';

  const offlineCatalog: NativeSessionCatalogResult = {
    ...catalog,
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/arthur' },
      {
        executionNodeId: 'macwork',
        label: 'macwork',
        homeDirectory: '/Users/work',
        unavailableReason: 'Disconnected',
      },
    ],
  };
  Object.assign(picker, {
    choices: nativeLaunchChoices(offlineCatalog, { projects: [], machines: [] }),
    catalogNodes: offlineCatalog.executionNodes ?? [],
  });

  // Bound draft must NOT silently rebind to macpro; confirm fails with offline error and pills stay visible
  const offlineHtml = litText(picker.render());
  assert.match(offlineHtml, /Disconnected/);
  assert.match(offlineHtml, /native-custom-node-pills/);
  (Reflect.get(picker, 'confirmCustomFolder') as () => void).call(picker);
  assert.equal(emitted.length, 1, 'must not confirm onto another node while bound node is offline');
  assert.match(picker.customError, /Disconnected/);
});
