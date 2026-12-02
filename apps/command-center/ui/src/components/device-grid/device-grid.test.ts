import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBindings, litText } from '../../testing/lit-text.js';

import { createDeviceGridPaneState } from './device-grid-model.js';

mock.module('../stream-feed/stream-feed.js', { namedExports: {} });
mock.module('../shared/hydrating-placeholder.js', { namedExports: {} });
mock.module('../shared/read-current.js', {
  namedExports: {
    readStored: async () => ({ resources: [] }),
  },
});
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async () => ({}),
      subscribe: () => () => undefined,
      onBinary: () => () => undefined,
    },
  },
});
mock.module('../../state.js', {
  namedExports: {
    getRunForSlot: () => undefined,
    getState: () => ({ fleet: null, globalFilters: { projects: [], machines: [] } }),
    isHydrating: () => false,
    subscribe: () => () => undefined,
  },
});

const { DeviceGrid } = await import('./device-grid.js');

function createGridFixture(overrides: Record<string, unknown> = {}) {
  const grid = Object.create(DeviceGrid.prototype) as Record<string, unknown>;
  const fields: Record<string, unknown> = {
    _paneState: createDeviceGridPaneState(),
    _layout: 'auto',
    _pickerOpen: false,
    _availableResources: [],
    _resourceStatuses: new Map(),
    _hydrating: false,
    _fetchAllResources: async () => undefined,
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(grid, key, { value, writable: true, configurable: true });
  }
  return grid;
}

function renderGrid(grid: Record<string, unknown>) {
  return (Reflect.get(grid, 'render') as (this: unknown) => unknown).call(grid);
}

function renderedPanePausedBindings(grid: Record<string, unknown>) {
  const state = Reflect.get(grid, '_paneState') as {
    panes: ReadonlyArray<{ slotId: string; resourceId: string }>;
  };
  const renderPane = Reflect.get(grid, '_renderPane') as (
    this: unknown,
    pane: { slotId: string; resourceId: string },
    index: number,
  ) => unknown;
  return state.panes.flatMap((pane, index) =>
    litBindings(renderPane.call(grid, pane, index), '.paused='),
  );
}

test('toolbar hides Stream All and Pause All when no panes are open', () => {
  const grid = createGridFixture();
  const rendered = litText(renderGrid(grid));

  assert.match(rendered, /All Running/);
  assert.doesNotMatch(rendered, /Stream All/);
  assert.doesNotMatch(rendered, /Pause All/);
});

test('All Running opens running panes paused and enables Stream All while disabling Pause All', async () => {
  const grid = createGridFixture({
    _availableResources: [
      {
        slotId: 'slot-1',
        resourceId: 'ios-sim',
        resourceLabel: 'iOS Sim',
        workSummary: '',
        platform: 'ios',
        status: 'running',
        machine: 'mini',
        hasBoot: false,
        hasShutdown: true,
        hasRelaunch: true,
      },
      {
        slotId: 'slot-2',
        resourceId: 'android-emu',
        resourceLabel: 'Android Emu',
        workSummary: '',
        platform: 'android',
        status: 'running',
        machine: 'mini',
        hasBoot: false,
        hasShutdown: true,
        hasRelaunch: true,
      },
      {
        slotId: 'slot-3',
        resourceId: 'ios-sim',
        resourceLabel: 'Stopped Sim',
        workSummary: '',
        platform: 'ios',
        status: 'stopped',
        machine: 'mini',
        hasBoot: true,
        hasShutdown: false,
        hasRelaunch: false,
      },
    ],
  });

  await (Reflect.get(grid, '_showAllRunning') as (this: unknown) => Promise<void>).call(grid);

  const tpl = renderGrid(grid);
  const rendered = litText(tpl);

  assert.match(rendered, /Stream All/);
  assert.match(rendered, /Pause All/);
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, true]);
  // Both opened panes should pass paused=true to <stream-feed>
  assert.deepEqual(renderedPanePausedBindings(grid), [true, true]);
});

test('Stream All, individual pause toggle, and Pause All update toolbar disabled states and stream-feed paused bindings', async () => {
  const grid = createGridFixture({
    _availableResources: [
      {
        slotId: 'slot-1',
        resourceId: 'ios-sim',
        resourceLabel: 'iOS Sim',
        workSummary: '',
        platform: 'ios',
        status: 'running',
        machine: 'mini',
        hasBoot: false,
        hasShutdown: false,
        hasRelaunch: false,
      },
      {
        slotId: 'slot-2',
        resourceId: 'android-emu',
        resourceLabel: 'Android Emu',
        workSummary: '',
        platform: 'android',
        status: 'running',
        machine: 'mini',
        hasBoot: false,
        hasShutdown: false,
        hasRelaunch: false,
      },
    ],
  });

  // Start with slot-1 already added & streaming, then click All Running
  (Reflect.get(grid, '_addPane') as (this: unknown, s: string, r: string) => void).call(
    grid,
    'slot-1',
    'ios-sim',
  );
  await (Reflect.get(grid, '_showAllRunning') as (this: unknown) => Promise<void>).call(grid);

  // slot-1 stays streaming (paused=false), slot-2 opens paused (paused=true)
  let tpl = renderGrid(grid);
  assert.deepEqual(renderedPanePausedBindings(grid), [false, true]);
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, false]);

  // Click Stream All -> both streaming, Stream All disabled, Pause All enabled
  (Reflect.get(grid, '_streamAll') as (this: unknown) => void).call(grid);
  tpl = renderGrid(grid);
  assert.deepEqual(renderedPanePausedBindings(grid), [false, false]);
  assert.deepEqual(litBindings(tpl, '?disabled='), [true, false]);

  // Individual pane pause event -> mixed state, both buttons enabled
  (
    Reflect.get(grid, '_handlePanePauseChange') as (
      this: unknown,
      pane: { slotId: string; resourceId: string },
      paused: boolean,
    ) => void
  ).call(grid, { slotId: 'slot-1', resourceId: 'ios-sim' }, true);
  tpl = renderGrid(grid);
  assert.deepEqual(renderedPanePausedBindings(grid), [true, false]);
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, false]);

  // Click Pause All -> both paused, Stream All enabled, Pause All disabled
  (Reflect.get(grid, '_pauseAll') as (this: unknown) => void).call(grid);
  tpl = renderGrid(grid);
  assert.deepEqual(renderedPanePausedBindings(grid), [true, true]);
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, true]);
});

test('Pause All remains enabled under smaller layout when a hidden open pane is still marked to stream', () => {
  const grid = createGridFixture({
    _layout: '1x1',
    _paneState: createDeviceGridPaneState(
      [
        { slotId: 'slot-1', resourceId: 'ios-sim' },
        { slotId: 'slot-2', resourceId: 'android-emu' },
      ],
      new Set(['slot-2:android-emu']),
    ),
  });

  let tpl = renderGrid(grid);
  // Visible slot-1 is paused (Stream All enabled), hidden slot-2 is streaming (Pause All enabled)
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, false]);

  (Reflect.get(grid, '_pauseAll') as (this: unknown) => void).call(grid);
  tpl = renderGrid(grid);
  assert.deepEqual(litBindings(tpl, '?disabled='), [false, true]);
});
