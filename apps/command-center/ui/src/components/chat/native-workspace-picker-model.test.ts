import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionCatalogResult } from '@farmslot/protocol';
import { nativeLaunchChoices } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

import { suggestCustomFolderRoots } from './native-launch-folders.js';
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
  resolveWorkspaceEmptyState,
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
  activeKey: string;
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
    recentFolders: () => [],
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
    activeKey: '',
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

test('NativeWorkspacePicker opens on the node chosen in the form, on both tabs', async () => {
  const { picker } = createPickerHarness(multiNodeCatalog());
  Object.assign(picker, { executionNodeId: 'macwork' });
  await picker.openModal();
  assert.equal(picker.nodeFilter, 'macwork');
  const html = litText(picker.render());
  assert.match(html, /data-choice-label=mm-macwork/);
  assert.doesNotMatch(html, /data-choice-label=farmslot-macpro/);
  await picker.openModal('custom');
  assert.equal(picker.customNodeId, 'macwork');

  // An unavailable node has nothing to pick: every node is shown instead.
  Object.assign(picker, { executionNodeId: 'mini' });
  await picker.openModal();
  assert.equal(picker.nodeFilter, 'all');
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

test('unavailable node pills expose reason tooltip and empty state shows real unavailableReason without custom-folder CTA', async () => {
  const reason = 'Native execution node is unavailable for this owner';
  const catalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/arthur' },
      { executionNodeId: 'mini', label: 'mini', homeDirectory: '/Users/mini' },
      {
        executionNodeId: 'macwork',
        label: 'macwork',
        homeDirectory: '/Users/work',
        unavailableReason: reason,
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
        executionNodeId: 'mini',
        cwd: '/Users/mini/dev/farmslot',
        label: 'farmslot-mini',
        project: 'farmslot',
        slotId: 'farmslot-mini',
      },
    ],
  };

  const { picker } = createPickerHarness(catalog);
  await picker.openModal();

  const allHtml = litText(picker.render());
  assert.match(
    allHtml,
    /pill--unavailable[\s\S]*data-node-pill=macwork[\s\S]*data-node-available=false[\s\S]*title=Native execution node is unavailable for this owner/,
  );
  assert.match(allHtml, /pill-warn-dot/);

  // Selecting the unavailable macwork pill surfaces its real reason instead of "No matching workspaces found."
  picker.nodeFilter = 'macwork';
  const unavailableHtml = litText(picker.render());
  assert.match(unavailableHtml, /native-node-unavailable-empty/);
  assert.match(
    unavailableHtml,
    /macwork is unavailable: Native execution node is unavailable for this owner/,
  );
  assert.doesNotMatch(unavailableHtml, /No matching workspaces found\./);
  assert.doesNotMatch(unavailableHtml, /Use any custom folder instead/);

  // Typing a directory path while viewing an unavailable node does not offer a direct custom-folder CTA
  picker.query = '/Users/work/adhoc';
  assert.doesNotMatch(litText(picker.render()), /native-direct-custom-path/);

  // Filtering to an available node with an unmatched search still offers normal empty state + custom folder CTA
  picker.nodeFilter = 'macpro';
  picker.query = 'nonexistent-workspace-xyz';
  const noMatchesHtml = litText(picker.render());
  assert.match(noMatchesHtml, /No matching workspaces found\./);
  assert.match(noMatchesHtml, /Use any custom folder instead/);
  assert.doesNotMatch(noMatchesHtml, /native-node-unavailable-empty/);
});

test('all-unavailable catalogs and list-level unavailableNodes messages surface real reasons', async () => {
  const allOfflineCatalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      {
        executionNodeId: 'macpro',
        label: 'macpro',
        homeDirectory: '/Users/arthur',
        unavailableReason: 'Disconnected',
      },
      {
        executionNodeId: 'macwork',
        label: 'macwork',
        homeDirectory: '/Users/work',
        unavailableReason: 'Native execution node is unavailable for this owner',
      },
    ],
    contexts: [],
  };

  const choices = nativeLaunchChoices(allOfflineCatalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, allOfflineCatalog.executionNodes);
  const allState = resolveNativeNodeSelectionState(nodes, { requestedNodeFilter: 'all' });
  const allEmpty = resolveWorkspaceEmptyState(allState);
  assert.equal(allEmpty.kind, 'all-nodes-unavailable');
  assert.equal(allEmpty.showCustomFolderAction, false);
  assert.deepEqual(allEmpty.nodeReasons, [
    { id: 'macpro', label: 'macpro', reason: 'Disconnected' },
    {
      id: 'macwork',
      label: 'macwork',
      reason: 'Native execution node is unavailable for this owner',
    },
  ]);

  const { picker } = createPickerHarness(allOfflineCatalog);
  await picker.openModal();
  const renderedAll = litText(picker.render());
  assert.match(renderedAll, /All execution nodes are unavailable\./);
  assert.match(renderedAll, /Disconnected/);
  assert.match(renderedAll, /Native execution node is unavailable for this owner/);
  assert.doesNotMatch(renderedAll, /Use any custom folder instead/);

  // List-level unavailableNodes message is preserved when catalogNodes omits unavailableReason.
  const listOnlyNodes = extractNativePickerNodes(
    [],
    [{ executionNodeId: 'macwork', label: 'macwork', homeDirectory: '/Users/work' }],
    [
      {
        executionNodeId: 'macwork',
        message: 'Native execution node is unavailable for this owner',
      },
    ],
  );
  assert.equal(listOnlyNodes[0]?.available, false);
  assert.equal(
    listOnlyNodes[0]?.unavailableReason,
    'Native execution node is unavailable for this owner',
  );

  // If unavailableNodes marks every node unavailable while stale catalog choices remain,
  // the All view still surfaces the diagnostic banner and disables/blocks picking those stale rows.
  const staleCatalog = multiNodeCatalog();
  const { picker: stalePicker, emitted: staleEmitted } = createPickerHarness(staleCatalog);
  Object.assign(stalePicker, {
    unavailableNodes: [
      { executionNodeId: 'macpro', message: 'Gateway lost connection' },
      {
        executionNodeId: 'macwork',
        message: 'Native execution node is unavailable for this owner',
      },
      { executionNodeId: 'mini', message: 'Offline' },
    ],
  });
  await stalePicker.openModal();
  const staleHtml = litText(stalePicker.render());
  assert.match(staleHtml, /native-node-unavailable-empty/);
  assert.match(staleHtml, /All execution nodes are unavailable\./);
  assert.match(staleHtml, /Gateway lost connection/);
  assert.match(staleHtml, /Native execution node is unavailable for this owner/);
  const staleChoices = nativeLaunchChoices(staleCatalog, { projects: [], machines: [] });
  const staleWorkspace = staleChoices.find((choice) => choice.kind === 'workspace');
  assert.ok(staleWorkspace, 'expected at least one stale workspace choice');
  (Reflect.get(stalePicker, 'pickWorkspace') as (choice: typeof staleWorkspace) => void).call(
    stalePicker,
    staleWorkspace,
  );
  assert.equal(
    staleEmitted.length,
    0,
    'must not pick a stale workspace row from an unavailable node',
  );
});

test('dedupes redundant local node when a connected host node covers identical slot workspaces', async () => {
  const duplicateMultiNodeCatalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'local', label: 'local', homeDirectory: '/Users/operator' },
      { executionNodeId: 'host-a', label: 'host-a', homeDirectory: '/Users/operator' },
      { executionNodeId: 'host-b', label: 'host-b', homeDirectory: '/Users/operator' },
    ],
    contexts: [
      { executionNodeId: 'local', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'local',
        cwd: '/Users/operator/dev/farmslot',
        label: 'host-a-1',
        project: 'farmslot',
        slotId: 'host-a-1',
      },
      { executionNodeId: 'host-a', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'host-a',
        cwd: '/Users/operator/dev/farmslot',
        label: 'host-a-1',
        project: 'farmslot',
        slotId: 'host-a-1',
      },
      { executionNodeId: 'host-b', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'host-b',
        cwd: '/Users/operator/dev/companion',
        label: 'host-b-1',
        project: 'companion',
        slotId: 'host-b-1',
      },
    ],
  };

  const choices = nativeLaunchChoices(duplicateMultiNodeCatalog, { projects: [], machines: [] });
  const nodes = extractNativePickerNodes(choices, duplicateMultiNodeCatalog.executionNodes);
  assert.deepEqual(
    nodes.map((node) => node.id),
    ['host-a', 'host-b'],
  );

  const allState = resolveNativeNodeSelectionState(nodes, { requestedNodeFilter: 'all' });
  assert.equal(allState.showNodePills, true);
  assert.deepEqual(
    allState.filterPills.map((pill) => ({ id: pill.id, count: pill.count })),
    [
      { id: 'all', count: 4 },
      { id: 'host-a', count: 2 },
      { id: 'host-b', count: 2 },
    ],
  );
  // All view must not include duplicate `local` rows.
  assert.equal(filterWorkspaceChoices(choices, allState).length, 4);
  assert.equal(
    filterWorkspaceChoices(choices, allState).some((choice) => choice.executionNodeId === 'local'),
    false,
  );

  // Rendered picker Workspaces tab count matches deduplicated All pill count and hides local pill.
  const { picker } = createPickerHarness(duplicateMultiNodeCatalog);
  await picker.openModal();
  const html = litText(picker.render());
  assert.doesNotMatch(html, /data-node-pill=local/);
  assert.match(html, /data-node-pill=host-a/);
  assert.match(html, /data-node-pill=host-b/);
  assert.match(html, /Workspaces[\s\S]*4/);

  // Single-host catalog with redundant local + host-a collapses into single-node auto-select.
  const singleHostDuplicateCatalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'local', label: 'local', homeDirectory: '/Users/operator' },
      { executionNodeId: 'host-a', label: 'host-a', homeDirectory: '/Users/operator' },
    ],
    contexts: [
      { executionNodeId: 'local', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'local',
        cwd: '/Users/operator/dev/farmslot',
        label: 'host-a-1',
        project: 'farmslot',
        slotId: 'host-a-1',
      },
      { executionNodeId: 'host-a', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'host-a',
        cwd: '/Users/operator/dev/farmslot',
        label: 'host-a-1',
        project: 'farmslot',
        slotId: 'host-a-1',
      },
    ],
  };
  const singleChoices = nativeLaunchChoices(singleHostDuplicateCatalog, {
    projects: [],
    machines: [],
  });
  const singleNodes = extractNativePickerNodes(
    singleChoices,
    singleHostDuplicateCatalog.executionNodes,
  );
  const singleState = resolveNativeNodeSelectionState(singleNodes);
  assert.equal(singleState.showNodePills, false);
  assert.equal(singleState.autoSelectedNodeId, 'host-a');

  // Distinct remote node sharing the same homeDirectory username (0 slots) must NOT collapse local.
  const sameHomeRemoteCatalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'local', label: 'local', homeDirectory: '/Users/operator' },
      { executionNodeId: 'remote-box', label: 'remote-box', homeDirectory: '/Users/operator' },
    ],
    contexts: [
      { executionNodeId: 'local', cwd: '/Users/operator', label: 'Home directory' },
      { executionNodeId: 'remote-box', cwd: '/Users/operator', label: 'Home directory' },
    ],
  };
  const remoteChoices = nativeLaunchChoices(sameHomeRemoteCatalog, {
    projects: [],
    machines: [],
  });
  const remoteNodes = extractNativePickerNodes(remoteChoices, sameHomeRemoteCatalog.executionNodes);
  assert.deepEqual(
    remoteNodes.map((node) => node.id),
    ['local', 'remote-box'],
  );

  // Explicit `local` custom folder selection preserves its `local` execution node identity when
  // opened and confirmed, without silently switching to the named daemon.
  const orderedDuplicateCatalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      { executionNodeId: 'alpha-remote', label: 'alpha-remote', homeDirectory: '/Users/operator' },
      { executionNodeId: 'local', label: 'local', homeDirectory: '/Users/operator' },
      { executionNodeId: 'z-local-host', label: 'z-local-host', homeDirectory: '/Users/operator' },
    ],
    contexts: [
      { executionNodeId: 'alpha-remote', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'alpha-remote',
        cwd: '/Users/operator/dev/remote-app',
        label: 'alpha-1',
        project: 'remote-app',
        slotId: 'alpha-1',
      },
      { executionNodeId: 'local', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'local',
        cwd: '/Users/operator/dev/local-app',
        label: 'z-host-1',
        project: 'local-app',
        slotId: 'z-host-1',
      },
      { executionNodeId: 'z-local-host', cwd: '/Users/operator', label: 'Home directory' },
      {
        executionNodeId: 'z-local-host',
        cwd: '/Users/operator/dev/local-app',
        label: 'z-host-1',
        project: 'local-app',
        slotId: 'z-host-1',
      },
    ],
  };
  const { picker: customLocalPicker, emitted: customLocalEmitted } =
    createPickerHarness(orderedDuplicateCatalog);
  Object.assign(customLocalPicker, {
    executionNodeId: 'local',
    cwd: '/Users/operator/scratch/custom-dir',
    customCwd: true,
    value: 'custom:local',
  });
  await customLocalPicker.openModal('custom');
  assert.equal(customLocalPicker.customNodeId, 'local');
  assert.equal(customLocalPicker.customPath, '/Users/operator/scratch/custom-dir');
  (Reflect.get(customLocalPicker, 'confirmCustomFolder') as () => void).call(customLocalPicker);
  assert.deepEqual(customLocalEmitted, [
    {
      key: 'custom:local',
      kind: 'custom',
      executionNodeId: 'local',
      cwd: '/Users/operator/scratch/custom-dir',
    },
  ]);
});
