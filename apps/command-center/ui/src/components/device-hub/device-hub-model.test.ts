import assert from 'node:assert/strict';
import test from 'node:test';

import type { FleetDevice, FleetDeviceMachine } from '@farmslot/protocol';

import {
  closePane,
  focusedDevice,
  layoutColumns,
  machineGroups,
  MAX_WALL_STREAMS,
  parsePaneKey,
  pauseAllPanes,
  pausePane,
  startPane,
  streamAllPanes,
  wallTiles,
} from './device-hub-model.js';

function device(name: string, overrides: Partial<FleetDevice> = {}): FleetDevice {
  return {
    id: `node-a:${name}`,
    machine: 'node-a',
    platform: 'android',
    canonicalId: name,
    name,
    state: 'device',
    running: true,
    slots: [{ slotId: name, resourceId: 'android' }],
    ...overrides,
  };
}
const quarantined = device('bad', {
  lease: {
    state: 'quarantined',
    since: '2026-12-19T00:00:00.000Z',
    holder: { label: 'run r-1', runId: 'r-1', slotId: 'bad' },
    waiters: 0,
  },
});
const none = { panes: [], paused: [] };

test('start, pause and close keep both URL lists in step', () => {
  const open = startPane(startPane(none, 'a:x'), 'b:x');
  const paused = pausePane(open, 'a:x');
  assert.deepEqual(paused, { panes: ['a:x', 'b:x'], paused: ['a:x'] });
  assert.deepEqual(startPane(paused, 'a:x'), { panes: ['a:x', 'b:x'], paused: [] });
  assert.deepEqual(closePane(paused, 'a:x'), { panes: ['b:x'], paused: [] });
  assert.deepEqual(pauseAllPanes(open).paused, open.panes);
});

test('stream all keeps open panes first and stops at the connection limit', () => {
  const devices = Array.from({ length: 10 }, (_, index) => device(`d${index}`));
  const state = streamAllPanes({ panes: ['d9:android'], paused: ['d9:android'] }, devices);
  assert.equal(state.panes.length, 10);
  assert.equal(state.panes[0], 'd9:android');
  assert.equal(state.paused.length, 10 - MAX_WALL_STREAMS);
  assert.equal(state.paused.includes('d9:android'), false);
});

test('stream all skips devices that have no picture to show', () => {
  const state = streamAllPanes(none, [
    quarantined,
    device('off', { running: false }),
    device('ok'),
  ]);
  assert.deepEqual(state.panes, ['ok:android']);
});

test('linked panes come first, unknown ones stay visible, the rest is on standby', () => {
  const tiles = wallTiles(
    { panes: ['b:android', 'web-1:browser', 'broken'], paused: ['web-1:browser'] },
    [device('a'), device('b')],
    'auto',
  );
  assert.deepEqual(
    tiles.map((tile) => [tile.key, tile.device?.name, tile.state]),
    [
      ['b:android', 'b', 'live'],
      ['web-1:browser', undefined, 'paused'],
      ['node-a:a', 'a', 'standby'],
    ],
  );
  assert.equal(wallTiles(none, [device('a'), device('b')], '1x1').length, 1);
  assert.equal(layoutColumns('3x2'), 3);
  assert.equal(layoutColumns('auto'), null);
});

test('devices that are off and belong to no slot stay off the wall', () => {
  const extra = device('extra', { running: false, slots: [] });
  const off = device('off', { running: false });
  const tiles = wallTiles(none, [extra, off, device('on', { slots: [] })], 'auto');
  assert.deepEqual(
    tiles.map((tile) => tile.device?.name),
    ['off', 'on'],
  );
});

test('a link with more live panes than one connection carries pauses the extra ones', () => {
  const panes = Array.from({ length: 9 }, (_, index) => `d${index}:android`);
  const tiles = wallTiles({ panes, paused: [] }, [], 'auto');
  assert.deepEqual(
    tiles.map((tile) => tile.state),
    [...Array.from({ length: 8 }, () => 'live'), 'paused'],
  );
});

test('pane keys keep colons of the resource id', () => {
  assert.deepEqual(parsePaneKey('slot:a:b'), { slotId: 'slot', resourceId: 'a:b' });
  assert.equal(parsePaneKey('slot:'), null);
});

test('an offline machine without devices stays listed', () => {
  const machine = (name: string, online: boolean): FleetDeviceMachine => ({
    machine: name,
    online,
    collectedAt: null,
    sources: [],
  });
  const machines = [machine('node-a', true), machine('node-b', false)];
  assert.deepEqual(
    machineGroups(machines, [device('a')], []).map((group) => group.devices.length),
    [1, 0],
  );
  assert.equal(machineGroups(machines, [device('a')], ['node-b']).length, 1);
});

test('focus without a link picks a device with a picture; an unknown link picks nothing', () => {
  const ok = device('ok');
  assert.equal(focusedDevice([quarantined, ok], ''), ok);
  assert.equal(focusedDevice([quarantined, ok], quarantined.id), quarantined);
  assert.equal(focusedDevice([quarantined, ok], 'node-a:gone'), undefined);
});
