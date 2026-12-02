import { strict as assert } from 'node:assert';
import test from 'node:test';

import type { SlotResource, SlotStatus } from '@farmslot/protocol';

import {
  addDeviceGridPane,
  createDeviceGridPaneState,
  devicePaneKey,
  getDeviceGridStreamCounts,
  isDeviceGridResourceApplicable,
  isDeviceGridResourceLive,
  isDevicePaneStreaming,
  openAllRunningDeviceGridPanes,
  pauseAllDeviceGridPanes,
  reconcileDeviceGridPanesFromUrl,
  removeDeviceGridPane,
  resolveDeviceGridResourceStatus,
  setDeviceGridPaneStreaming,
  streamAllDeviceGridPanes,
} from './device-grid-model.js';

function slot(overrides: Partial<SlotStatus>): SlotStatus {
  return {
    slot: 'slot-1',
    machine: 'mini',
    platform: 'ios',
    project: 'mobile',
    branch: 'main',
    enabled: true,
    lifecycle: 'ready',
    phase: null,
    currentRunId: null,
    agent: 'idle',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    ...overrides,
  } as SlotStatus;
}

function resource(overrides: Partial<SlotResource>): SlotResource {
  return {
    id: 'ios-sim',
    status: 'unknown',
    definition: {
      type: 'device',
      platform: 'ios',
      label: 'iOS Sim',
      streamable: true,
      controllable: true,
    },
    stream: { state: 'unknown' },
    ...overrides,
  } as SlotResource;
}

test('resolveDeviceGridResourceStatus falls back to slot device health when resource cache is unknown', () => {
  const status = resolveDeviceGridResourceStatus(
    slot({ health: { ssh: 'OK', device: 'sim:OK', devserver: '-', cdp: '-', fixtures: '-' } }),
    resource({ status: 'unknown' }),
  );

  assert.equal(status, 'running');
});

test('resolveDeviceGridResourceStatus preserves concrete resource cache states', () => {
  const healthySlot = slot({
    health: { ssh: 'OK', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: '-' },
  });

  assert.equal(
    resolveDeviceGridResourceStatus(healthySlot, resource({ status: 'stopped' })),
    'stopped',
  );
  assert.equal(
    resolveDeviceGridResourceStatus(healthySlot, resource({ status: 'error' })),
    'error',
  );
});

test('resolveDeviceGridResourceStatus does not treat CDP health as browser stream health', () => {
  const status = resolveDeviceGridResourceStatus(
    slot({
      platform: 'chrome-extension',
      health: { ssh: 'OK', device: 'ext:OK', devserver: '-', cdp: 'Login', fixtures: '-' },
    }),
    resource({
      id: 'browser',
      status: 'unknown',
      definition: {
        type: 'browser',
        platform: 'chrome-extension',
        label: 'Ext Browser',
        streamable: true,
        controllable: true,
      },
    }),
  );

  assert.equal(status, 'unknown');
});

test('isDeviceGridResourceApplicable filters cross-platform project resources', () => {
  const iosSlot = slot({ platform: 'ios' });
  const androidResource = resource({
    id: 'android-emu',
    definition: {
      type: 'device',
      platform: 'android',
      label: 'Android Emu',
      streamable: true,
      controllable: true,
    },
  });

  assert.equal(isDeviceGridResourceApplicable(iosSlot, androidResource), false);
  assert.equal(resolveDeviceGridResourceStatus(iosSlot, androidResource), 'stopped');
});

test('isDeviceGridResourceLive includes stale because it is still capturable', () => {
  assert.equal(isDeviceGridResourceLive('running'), true);
  assert.equal(isDeviceGridResourceLive('stale'), true);
  assert.equal(isDeviceGridResourceLive('stopped'), false);
});

test('openAllRunningDeviceGridPanes opens newly added running panes paused', () => {
  const initial = createDeviceGridPaneState();
  const running = [
    { slotId: 'slot-1', resourceId: 'ios-sim' },
    { slotId: 'slot-2', resourceId: 'android-emu' },
  ];

  const next = openAllRunningDeviceGridPanes(initial, running);

  assert.deepEqual(next.panes, running);
  assert.equal(isDevicePaneStreaming(next, running[0]!), false);
  assert.equal(isDevicePaneStreaming(next, running[1]!), false);
  assert.deepEqual(getDeviceGridStreamCounts(next), { total: 2, streaming: 0, paused: 2 });
});

test('openAllRunningDeviceGridPanes preserves streaming state of already-open panes and prunes removed panes', () => {
  const pane1 = { slotId: 'slot-1', resourceId: 'ios-sim' };
  const pane2 = { slotId: 'slot-2', resourceId: 'android-emu' };
  const pane3 = { slotId: 'slot-3', resourceId: 'browser' };
  const removedPane = { slotId: 'slot-old', resourceId: 'ios-sim' };

  let state = createDeviceGridPaneState();
  state = addDeviceGridPane(state, pane1); // streaming
  state = addDeviceGridPane(state, pane2, { autoStream: false }); // paused
  state = addDeviceGridPane(state, removedPane); // streaming, will drop out

  const next = openAllRunningDeviceGridPanes(state, [pane1, pane2, pane3]);

  assert.deepEqual(next.panes, [pane1, pane2, pane3]);
  assert.equal(isDevicePaneStreaming(next, pane1), true);
  assert.equal(isDevicePaneStreaming(next, pane2), false);
  assert.equal(isDevicePaneStreaming(next, pane3), false);
  assert.equal(next.streamingKeys.has(devicePaneKey(removedPane)), false);
  assert.deepEqual(getDeviceGridStreamCounts(next), { total: 3, streaming: 1, paused: 2 });
});

test('openAllRunningDeviceGridPanes deduplicates and caps panes at maxPanes', () => {
  const running = Array.from({ length: 10 }, (_, index) => ({
    slotId: `slot-${index + 1}`,
    resourceId: 'ios-sim',
  }));
  const withDuplicate = [running[0]!, ...running];

  const next = openAllRunningDeviceGridPanes(createDeviceGridPaneState(), withDuplicate);

  assert.equal(next.panes.length, 8);
  assert.equal(next.streamingKeys.size, 0);
  assert.equal(next.panes[0]!.slotId, 'slot-1');
  assert.equal(next.panes[7]!.slotId, 'slot-8');
});

test('addDeviceGridPane starts a single added pane streaming and ignores duplicates', () => {
  const pane = { slotId: 'slot-1', resourceId: 'ios-sim' };
  const added = addDeviceGridPane(createDeviceGridPaneState(), pane);

  assert.deepEqual(added.panes, [pane]);
  assert.equal(isDevicePaneStreaming(added, pane), true);

  const paused = setDeviceGridPaneStreaming(added, pane, false);
  const duplicate = addDeviceGridPane(paused, pane);

  assert.equal(duplicate, paused);
  assert.equal(isDevicePaneStreaming(duplicate, pane), false);
});

test('removeDeviceGridPane removes the pane and cleans up its streaming key', () => {
  const pane1 = { slotId: 'slot-1', resourceId: 'ios-sim' };
  const pane2 = { slotId: 'slot-2', resourceId: 'android-emu' };
  let state = createDeviceGridPaneState();
  state = addDeviceGridPane(state, pane1);
  state = addDeviceGridPane(state, pane2);

  assert.equal(removeDeviceGridPane(state, -1), state);
  assert.equal(removeDeviceGridPane(state, 5), state);

  const afterRemove = removeDeviceGridPane(state, 0);
  assert.deepEqual(afterRemove.panes, [pane2]);
  assert.equal(afterRemove.streamingKeys.has(devicePaneKey(pane1)), false);
  assert.equal(isDevicePaneStreaming(afterRemove, pane2), true);
});

test('setDeviceGridPaneStreaming toggles single pane state and ignores unknown panes', () => {
  const pane1 = { slotId: 'slot-1', resourceId: 'ios-sim' };
  const pane2 = { slotId: 'slot-2', resourceId: 'android-emu' };
  const unknown = { slotId: 'slot-9', resourceId: 'ios-sim' };
  const opened = openAllRunningDeviceGridPanes(createDeviceGridPaneState(), [pane1, pane2]);

  assert.equal(setDeviceGridPaneStreaming(opened, unknown, true), opened);

  const startedOne = setDeviceGridPaneStreaming(opened, pane1, true);
  assert.equal(isDevicePaneStreaming(startedOne, pane1), true);
  assert.equal(isDevicePaneStreaming(startedOne, pane2), false);
  assert.equal(setDeviceGridPaneStreaming(startedOne, pane1, true), startedOne);

  const pausedAgain = setDeviceGridPaneStreaming(startedOne, pane1, false);
  assert.equal(isDevicePaneStreaming(pausedAgain, pane1), false);
});

test('streamAllDeviceGridPanes and pauseAllDeviceGridPanes control all open panes and respect visibleLimit', () => {
  const panes = [
    { slotId: 'slot-1', resourceId: 'ios-sim' },
    { slotId: 'slot-2', resourceId: 'android-emu' },
    { slotId: 'slot-3', resourceId: 'browser' },
  ];
  const opened = openAllRunningDeviceGridPanes(createDeviceGridPaneState(), panes);

  // Respects layout visibleLimit (e.g., 2x1 shows first 2 panes)
  const streamedVisible = streamAllDeviceGridPanes(opened, 2);
  assert.equal(isDevicePaneStreaming(streamedVisible, panes[0]!), true);
  assert.equal(isDevicePaneStreaming(streamedVisible, panes[1]!), true);
  assert.equal(isDevicePaneStreaming(streamedVisible, panes[2]!), false);
  assert.deepEqual(getDeviceGridStreamCounts(streamedVisible, 2), {
    total: 2,
    streaming: 2,
    paused: 0,
  });
  assert.deepEqual(getDeviceGridStreamCounts(streamedVisible), {
    total: 3,
    streaming: 2,
    paused: 1,
  });

  // Streaming all without limit streams the remaining pane too
  const streamedAll = streamAllDeviceGridPanes(streamedVisible);
  assert.deepEqual(getDeviceGridStreamCounts(streamedAll), {
    total: 3,
    streaming: 3,
    paused: 0,
  });
  assert.equal(streamAllDeviceGridPanes(streamedAll), streamedAll);

  // Pausing all stops every streaming pane
  const pausedAll = pauseAllDeviceGridPanes(streamedAll);
  assert.deepEqual(getDeviceGridStreamCounts(pausedAll), {
    total: 3,
    streaming: 0,
    paused: 3,
  });
  assert.equal(pauseAllDeviceGridPanes(pausedAll), pausedAll);
});

test('reconcileDeviceGridPanesFromUrl streams newly restored URL panes while preserving existing pane states', () => {
  const pane1 = { slotId: 'slot-1', resourceId: 'ios-sim' };
  const pane2 = { slotId: 'slot-2', resourceId: 'android-emu' };
  const pane3 = { slotId: 'slot-3', resourceId: 'browser' };

  const initialFromUrl = reconcileDeviceGridPanesFromUrl(createDeviceGridPaneState(), [
    pane1,
    pane2,
  ]);
  assert.deepEqual(getDeviceGridStreamCounts(initialFromUrl), {
    total: 2,
    streaming: 2,
    paused: 0,
  });

  const userPausedPane1 = setDeviceGridPaneStreaming(initialFromUrl, pane1, false);
  const afterUrlUpdate = reconcileDeviceGridPanesFromUrl(userPausedPane1, [pane1, pane3]);

  assert.deepEqual(afterUrlUpdate.panes, [pane1, pane3]);
  assert.equal(isDevicePaneStreaming(afterUrlUpdate, pane1), false);
  assert.equal(isDevicePaneStreaming(afterUrlUpdate, pane3), true);
  assert.equal(afterUrlUpdate.streamingKeys.has(devicePaneKey(pane2)), false);
});
