import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import { litText } from '../../testing/lit-text.js';

mock.module('../slot-actions/slot-actions-modal.js', {
  namedExports: {},
});
mock.module('../slot-actions/fleet-refresh-modal.js', {
  namedExports: {},
});
mock.module('./machine-pressure-overview.js', {
  namedExports: {},
});
mock.module('./resource-overview.js', {
  namedExports: {},
});
mock.module('./machine-pause-dialog.js', {
  namedExports: {},
});
mock.module('./resource-cleanup-preview.js', {
  namedExports: {},
});

const {
  fleetLazyPanels,
  preloadFleetResourceViews,
  renderLazyFleetRefreshModal,
  renderLazyMachinePauseDialog,
  renderLazyMachinePressureOverview,
  renderLazyResourceCleanupPreview,
  renderLazyResourceGroups,
  renderLazySlotActionsModal,
} = await import('./fleet-lazy-panels.js');

test('closed fleet modals stay idle and do not trigger lazy loads on default fleet paint', () => {
  fleetLazyPanels.resetForTests();
  const host = { requestUpdate: () => undefined };

  assert.equal(renderLazySlotActionsModal({ slotId: '', onClose: () => undefined, host }), nothing);
  assert.equal(
    renderLazyFleetRefreshModal({
      open: false,
      slotIds: [],
      onClose: () => undefined,
      host,
    }),
    nothing,
  );
  assert.equal(
    renderLazyMachinePauseDialog({
      machine: '',
      mode: 'orchestration',
      busy: null,
      actionError: '',
      connectionStale: false,
      onClose: () => undefined,
      onRefresh: () => undefined,
      onModeChange: () => undefined,
      onExecute: () => undefined,
      onSelectionChange: () => undefined,
      onRestore: () => undefined,
      host,
    }),
    nothing,
  );
  assert.equal(
    renderLazyResourceCleanupPreview({
      snapshot: undefined,
      busy: false,
      onClose: () => undefined,
      onConfirm: () => undefined,
      host,
    }),
    nothing,
  );

  for (const key of [
    'slot-actions-modal',
    'fleet-refresh-modal',
    'machine-pressure-overview',
    'resource-overview',
    'machine-pause-dialog',
    'resource-cleanup-preview',
    'machine-setup-modal',
    'slot-card',
  ] as const) {
    assert.equal(fleetLazyPanels.getState(key).status, 'idle', `${key} remains idle on boot`);
  }
});

test('opening fleet modals and switching to resource view loads chunks on demand and renders cleanly', async () => {
  fleetLazyPanels.resetForTests();
  let updates = 0;
  const host = {
    requestUpdate: () => {
      updates += 1;
    },
  };

  assert.equal(
    renderLazySlotActionsModal({ slotId: 'slot-1', onClose: () => undefined, host }),
    nothing,
  );
  assert.equal(await fleetLazyPanels.load('slot-actions-modal'), true);
  assert.ok(updates >= 1);
  const slotActionsRendered = renderLazySlotActionsModal({
    slotId: 'slot-1',
    onClose: () => undefined,
    host,
  });
  assert.notEqual(slotActionsRendered, nothing);
  assert.match(litText(slotActionsRendered), /slot-1/);

  await preloadFleetResourceViews();
  assert.equal(await fleetLazyPanels.load('machine-pressure-overview'), true);
  assert.equal(await fleetLazyPanels.load('resource-overview'), true);

  const pressureRendered = renderLazyMachinePressureOverview({
    visibleMachines: ['mini'],
    machineHealthMap: new Map(),
    onOpenMachinePause: () => undefined,
    host,
  });
  assert.doesNotMatch(litText(pressureRendered), /Loading Resource Pressure/);

  const resourceGroupsRendered = renderLazyResourceGroups({
    fetched: true,
    groups: [{ key: 'devserver', label: 'Devserver', entries: [] }],
    onlineMachines: new Set(['mini']),
    slotsById: new Map(),
    onRefresh: () => undefined,
    host,
  });
  assert.match(litText(resourceGroupsRendered), /Devserver/);
});
