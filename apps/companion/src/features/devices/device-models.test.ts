import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEVICE_FOCUS_FIELD,
  DEVICE_MODE_FIELD,
  type DeviceInventoryFleetResult,
  deviceStateText,
  type DeviceTouchPhase,
  type FleetDevice,
  type FleetDeviceMachine,
  focusedDevice,
} from '@farmslot/protocol';
import { companionRouteFromViewRoute } from '@farmslot/protocol/surfaces/view-links';

import { controlRefusalText } from './device-control-refusal';
import {
  deviceBadges,
  deviceRefusal,
  deviceSections,
  holderLabel,
  quarantineReason,
  streamTier,
} from './device-fleet-model';
import { DeviceGesture, type DeviceInputPacket } from './device-gesture';
import {
  activeFilterCount,
  buildDeviceList,
  DEVICE_LIST_FIELDS,
  type DeviceFilters,
  deviceKind,
  type DeviceListItem,
  hostFoldId,
  idleFoldId,
  sortDevices,
} from './device-list-model';
import { FrameGate } from './device-live-session';
import type { PaintedFrame } from './device-player-html';
import { DEVICE_TOOL_FORMS } from './device-tools-model';
import { runSnapshotLoop } from './snapshot-loop';

const device: FleetDevice = {
  id: 'mini:ios:A1',
  machine: 'mini',
  platform: 'ios',
  canonicalId: 'ios:A1',
  name: 'iPhone 17',
  state: 'Booted',
  running: true,
  slots: [
    { slotId: 'app-1', resourceId: 'ios-sim' },
    { slotId: 'app-2', resourceId: 'shared-sim' },
  ],
};
const host: FleetDeviceMachine = {
  machine: 'mini',
  online: true,
  collectedAt: '2026-12-19T00:00:00.000Z',
  sources: [{ tool: 'simctl', ok: true }],
};
const painted: PaintedFrame = {
  captureGen: 4,
  geomGen: 2,
  geometryTrusted: true,
  width: 360,
  height: 780,
};

test('hosts that are offline or lost a tool keep a section that says so', () => {
  const fleet: DeviceInventoryFleetResult = {
    devices: [device],
    generatedAt: '2026-12-19T00:00:00.000Z',
    machines: [
      host,
      { machine: 'pro', online: false, collectedAt: null, sources: [], detail: 'Node not seen' },
      {
        ...host,
        machine: 'work',
        sources: [
          { tool: 'adb', ok: false, detail: 'device offline' },
          {
            tool: 'emulator',
            ok: false,
            notInstalled: true,
            detail: 'zsh:1: command not found: emulator',
          },
        ],
      },
    ],
  };
  assert.deepEqual(
    deviceSections(fleet, []).map(({ machine, problems, data }) => [
      machine.machine,
      problems,
      data.length,
    ]),
    [
      ['mini', [], 1],
      ['pro', ['Host offline', 'Node not seen'], 0],
      ['work', ['adb failed: device offline', 'emulator is not installed on this host'], 0],
    ],
  );
  assert.deepEqual(
    deviceSections(fleet, ['work']).map(({ machine }) => machine.machine),
    ['work'],
  );
});

test('a foreign holder is only "another principal"; a visible one names its slot', () => {
  const foreign: FleetDevice = {
    ...device,
    lease: {
      state: 'quarantined',
      since: '2026-12-19T00:00:00.000Z',
      holder: { redacted: true, label: 'another principal' },
      waiters: 2,
    },
  };
  assert.ok(foreign.lease);
  assert.equal(holderLabel(foreign.lease), 'another principal');
  assert.deepEqual(
    deviceBadges(foreign).map(({ label }) => label),
    ['Quarantined', 'Held by another principal', '2 waiting', '2 slots'],
  );
  assert.equal(quarantineReason(foreign), 'The gateway gave no reason.');

  const visible: FleetDevice = {
    ...device,
    lease: {
      ...foreign.lease,
      state: 'ready',
      holder: { label: 'Arthur', runId: 'run-1', slotId: 'app-2' },
    },
  };
  assert.ok(visible.lease);
  assert.equal(holderLabel(visible.lease), 'Arthur · app-2');
  assert.deepEqual(
    deviceBadges(visible).map(({ label }) => label),
    ['Held by Arthur · app-2', '2 waiting', '2 slots'],
  );
  assert.equal(quarantineReason(visible), null);
  assert.deepEqual(
    deviceBadges({ ...device, name: 'app-1', slots: device.slots.slice(0, 1) }),
    [],
    'a device named after its slot does not repeat it',
  );
  assert.deepEqual(deviceBadges({ ...device, slots: [] }), []);
});

test('auto takes a 60 FPS seat only while driving', () => {
  assert.deepEqual(
    [streamTier('auto', false), streamTier('auto', true), streamTier('15', true)],
    ['grid', 'focus', 'grid'],
  );
});

test('a refused touch says how to fix the untrusted picture, and other refusals keep their words', () => {
  const refusal = (code: string, details?: object) =>
    controlRefusalText(Object.assign(new Error(`${code}: not cropped`), { code, details }));
  assert.match(
    refusal('GEOMETRY_UNTRUSTED', { untrustedReason: 'accessibility_not_trusted' }),
    /System Settings → Privacy & Security → Accessibility.*\(accessibility_not_trusted: not cropped\)$/,
  );
  assert.match(
    refusal('GEOMETRY_UNTRUSTED', { untrustedReason: 'orientation_mismatch' }),
    /wrong place\. \(orientation_mismatch: not cropped\)$/,
  );
  assert.match(refusal('GEOMETRY_UNTRUSTED'), /wrong place\. \(not cropped\)$/);
  assert.equal(refusal('INPUT_INVALID'), 'INPUT_INVALID: not cropped');
});

test('only an authorization refusal is shown as one', () => {
  const error = { code: 'AUTH_FORBIDDEN', message: 'Denied: device.inventory.fleet' };
  assert.match(deviceRefusal({ status: 'error', error }) ?? '', /administrator.*Denied/);
  assert.equal(deviceRefusal({ status: 'error', error: { ...error, code: 'TIMEOUT' } }), null);
});

test('many slots are one count with the run on them, not one pill each', () => {
  const pixel6: FleetDevice = {
    ...device,
    slots: ['a', 'b', 'c', 'd'].map((slotId) => ({ slotId, resourceId: 'android' })),
    activeRuns: [],
  };
  const labels = (over: Partial<FleetDevice>) =>
    deviceBadges({ ...pixel6, ...over }).map(({ label }) => label);
  const run = (slotId: string) => ({ label: `Fix ${slotId}`, runId: `run-${slotId}`, slotId });
  assert.deepEqual(labels({}), ['4 slots · idle']);
  assert.deepEqual(labels({ activeRuns: [run('b')] }), ['Fix b · b', '4 slots']);
  assert.deepEqual(labels({ activeRuns: [run('b'), run('c')] }), ['2 active runs', '4 slots']);
  assert.deepEqual(labels({ activeRuns: undefined }), ['4 slots'], 'an older gateway says nothing');
  assert.deepEqual(
    labels({ slots: [], direct: { slotId: 'direct@mini', resourceId: 'udid=A1' } }),
    ['Unmanaged'],
  );
});

function phases(packets: DeviceInputPacket[]): Array<[DeviceTouchPhase, number]> {
  return packets.flatMap(({ event }) => (event.type === 'touch' ? [[event.phase, event.u]] : []));
}
const unexpected = () => assert.fail();
const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a drag keeps its order, collapses waiting moves and names the painted frame', async () => {
  const sent: DeviceInputPacket[] = [];
  const gesture = new DeviceGesture(async (packet) => {
    sent.push(packet);
    await settled();
  }, unexpected);
  gesture.down(painted, { u: 0.1, v: 0.5 });
  gesture.move(painted, { u: 0.2, v: 0.5 });
  gesture.move(painted, { u: 0.3, v: 0.5 });
  gesture.move(painted, null);
  gesture.up(painted, null);
  while (sent.length < 3) await settled();
  await settled();
  assert.deepEqual(phases(sent), [
    ['down', 0.1],
    ['move', 0.3],
    ['up', 0.3],
  ]);
  assert.equal(sent[0]?.captureGeneration, 4);
  assert.equal(sent[0]?.geometryGeneration, 2);
});

test('a touch on a letterbox bar sends nothing, and a refusal ends the gesture', async () => {
  const sent: DeviceInputPacket[] = [];
  const refusals: unknown[] = [];
  const gesture = new DeviceGesture(
    async (packet) => {
      sent.push(packet);
      throw new Error('STALE_DEVICE_GENERATION');
    },
    (error) => refusals.push(error),
  );
  gesture.down(painted, null);
  gesture.move(painted, { u: 0.5, v: 0.5 });
  gesture.up(painted, { u: 0.5, v: 0.5 });
  assert.equal(sent.length, 0);
  gesture.down(painted, { u: 0.5, v: 0.5 });
  gesture.move(painted, { u: 0.6, v: 0.5 });
  await settled();
  gesture.up(painted, { u: 0.6, v: 0.5 });
  await settled();
  assert.deepEqual(phases(sent), [['down', 0.5]]);
  assert.equal(refusals.length, 1);
});

test('a finger lifts from the picture it touched when another one replaces it', async () => {
  const point = { u: 0.5, v: 0.5 };
  // Nothing rendered in between, so only the gesture can notice.
  for (const next of [
    { ...painted, captureGen: painted.captureGen + 1 },
    { ...painted, geometryTrusted: false },
  ]) {
    const sent: DeviceInputPacket[] = [];
    const gesture = new DeviceGesture(async (packet) => void sent.push(packet), unexpected);
    gesture.down(painted, point);
    gesture.move(next, { u: 0.6, v: 0.5 });
    gesture.up(next, { u: 0.7, v: 0.5 });
    await settled();
    assert.deepEqual(phases(sent), [
      ['down', 0.5],
      ['cancel', 0.5],
    ]);
    assert.ok(sent.every(({ captureGeneration }) => captureGeneration === painted.captureGen));
  }
});

test('a stalled player stops receiving, then resumes on a keyframe', () => {
  const gate = new FrameGate();
  for (let frame = 0; frame < 30; frame++) assert.equal(gate.admit(frame === 0), 'send');
  assert.equal(gate.admit(false), 'drop');
  assert.equal(gate.admit(true), 'drop');
  gate.acknowledge(20);
  assert.equal(gate.admit(false), 'ask-keyframe');
  assert.equal(gate.admit(true), 'send');
  assert.equal(gate.admit(false), 'send');
});

test('snapshots never overlap, keep the interval and stop on abort', async () => {
  const stop = new AbortController();
  let open = 0;
  let captures = 0;
  const starts: number[] = [];
  const shown: number[] = [];
  await runSnapshotLoop(
    async () => {
      assert.equal(++open, 1);
      starts.push(Date.now());
      await settled();
      open--;
      return ++captures;
    },
    (capture) => {
      shown.push(capture);
      if (capture === 3) stop.abort();
    },
    stop.signal,
    20,
  );
  assert.deepEqual(shown, [1, 2, 3]);
  assert.ok((starts[2] ?? 0) - (starts[0] ?? 0) >= 36);
});

test('tool forms build typed actions and refuse unusable values', () => {
  const build = (id: string, values: Record<string, string>, shared = false) => {
    const form = DEVICE_TOOL_FORMS.find((candidate) => candidate.id === id);
    assert.ok(form);
    return form.build(values, shared);
  };
  assert.deepEqual(build('location', { lat: '48.85', lon: '-2.3' }), {
    via: 'ui',
    action: { tool: 'mock-location', lat: 48.85, lon: -2.3 },
  });
  assert.deepEqual(build('text', { text: ' a ' }), {
    via: 'input',
    event: { type: 'text', text: ' a ' },
  });
  assert.throws(() => build('location', { lat: '91', lon: '0' }), /Latitude/);
  assert.throws(() => build('grant', { service: 'root', appId: 'a.b' }), /Use one of/);
  assert.throws(() => build('install', { path: '/a.apk', sha256: 'abc' }), /64 hexadecimal/);
  assert.throws(() => build('install', { path: '/a.apk' }, true), /needs the SHA-256/);
});

test('a Focus link opens the same device in both clients, named or not', () => {
  const broken: FleetDevice = {
    ...device,
    id: 'mini:ios:Q',
    lease: {
      state: 'quarantined',
      since: '2026-12-19T00:00:00.000Z',
      holder: { label: 'Arthur', runId: 'run-1', slotId: 'app-1' },
      waiters: 0,
    },
  };
  const opened = (hash: string) => {
    const route = companionRouteFromViewRoute(hash);
    assert.ok(route);
    assert.match(route, /^\/devices\?/);
    const params = new URL(route, 'http://companion').searchParams;
    assert.equal(DEVICE_MODE_FIELD.read(params), 'focus');
    return focusedDevice([broken, device], DEVICE_FOCUS_FIELD.read(params))?.id;
  };
  assert.equal(opened('#devices?deviceMode=focus'), device.id);
  assert.equal(opened(`#devices?deviceMode=focus&deviceFocus=${broken.id}`), broken.id);
});

const IPAD_A = '1B0E6C1A-0000-4000-8000-00000000000A';
const IPAD_B = '1B0E6C1A-0000-4000-8000-00000000000B';
const PHONE_UDID = '00008130-001A2B3C4D5E6F70';
function fleetDevice(machine: string, canonicalId: string, over: Partial<FleetDevice> = {}) {
  const base: FleetDevice = {
    id: `${machine}:${canonicalId}`,
    machine,
    platform: 'ios',
    canonicalId,
    name: canonicalId,
    state: 'Shutdown',
    running: false,
    slots: [],
  };
  return { ...base, ...over };
}
const held = (state: 'ready' | 'quarantined') => ({
  state,
  since: '2026-12-19T00:00:00.000Z',
  holder: { label: 'Arthur', runId: 'run-1', slotId: 'web-7' },
  waiters: 0,
});
const iPadA = fleetDevice('biggy', IPAD_A, { name: 'iPad (A16)' });
const iPadB = fleetDevice('biggy', IPAD_B, { name: 'iPad (A16)' });
const slotSim = (n: number) =>
  fleetDevice('biggy', `sim-${n}`, {
    name: `biggy-mm-${n}`,
    slots: [{ slotId: `mm-${n}`, resourceId: 'ios-sim' }],
  });
const booted = fleetDevice('biggy', 'sim-b', { name: 'zz booted', state: 'Booted', running: true });
const leased = fleetDevice('biggy', 'sim-l', { name: 'zz leased', lease: held('ready') });
const broken = fleetDevice('biggy', 'sim-q', { name: 'zz broken', lease: held('quarantined') });
const iPhone = fleetDevice('pro', PHONE_UDID, { name: 'Test iPhone', state: null });
const pixel = fleetDevice('pro', '1A2B3C4D5E', {
  name: 'Pixel_9',
  platform: 'android',
  state: 'device',
  running: true,
});
const biggyDevices = [iPadB, slotSim(10), slotSim(2), iPadA, booted, leased, broken];
const listSections = () =>
  deviceSections(
    {
      devices: [...biggyDevices, iPhone, pixel],
      generatedAt: '2026-12-19T00:00:00.000Z',
      machines: [
        { ...host, machine: 'biggy' },
        { ...host, machine: 'pro' },
        { ...host, machine: 'away', online: false, sources: [] },
      ],
    },
    [],
  );
const ALL: DeviceFilters = { query: '', state: 'all', kind: null, platform: null, host: '' };
const listWith = (filters: Partial<DeviceFilters>, folds: Record<string, boolean> = {}) =>
  buildDeviceList(listSections(), { ...ALL, ...filters }, folds);
const row = (item: DeviceListItem): string => {
  switch (item.type) {
    case 'host':
      return `# ${item.machine.machine}${item.collapsed ? ' (closed)' : ''}`;
    case 'device':
      return item.device.name;
    case 'idle':
      return `${item.expanded ? 'hide' : 'show'} ${item.count}${item.allShutDown ? '' : ' idle'}`;
    case 'no-match':
      return 'no match';
  }
};
const rows = (...args: Parameters<typeof listWith>) => listWith(...args).items.map(row);

test('phones and simulators are told apart by what each tool can name', () => {
  const android = (canonicalId: string, state: string | null) =>
    deviceKind(fleetDevice('m', canonicalId, { platform: 'android', state }));
  assert.equal(deviceKind(iPhone), 'physical');
  assert.equal(deviceKind(fleetDevice('m', 'a'.repeat(40), { state: null })), 'physical');
  assert.equal(deviceKind(iPadA), 'simulator');
  assert.equal(deviceKind(fleetDevice('m', 'my sim', { state: null })), 'simulator');
  assert.equal(android('emulator-5554', 'device'), 'simulator');
  assert.equal(android('Pixel_9_API_36', 'available'), 'simulator');
  assert.equal(android('Pixel_9_API_36', null), null);
  assert.equal(android('PHONE-1', null), null);
  assert.equal(android('Pixel9Pro', null), null);
  for (const serial of ['1A2B3C4D5E', '192.168.1.5:5555', 'adb-1A2B-x._adb-tls-connect._tcp'])
    assert.equal(android(serial, null), 'physical', serial);
  assert.equal(android('1A2B3C4D5E', 'unauthorized'), 'physical');
});

test('devices sort by need, then use, then hardware, then slot', () => {
  const offPhone = fleetDevice('biggy', PHONE_UDID, { name: 'zz phone', state: null });
  const driven = fleetDevice('biggy', 'sim-c', {
    name: 'zz driven',
    control: { label: 'Arthur', mine: true, takenAt: '' },
  });
  assert.deepEqual(
    sortDevices([...biggyDevices, offPhone, driven]).map(({ id }) => id.slice('biggy:'.length)),
    ['sim-q', 'sim-c', 'sim-l', 'sim-b', PHONE_UDID, 'sim-2', 'sim-10', IPAD_A, IPAD_B],
  );
});

test('shut-down simulators fold behind one row per host, phones never do', () => {
  const closed = ['# biggy', 'zz broken', 'zz leased', 'zz booted', 'show 4'];
  const others = ['# pro', 'Pixel_9', 'Test iPhone', '# away'];
  assert.deepEqual(rows({}), [...closed, ...others]);
  assert.deepEqual(rows({}, { [idleFoldId('biggy')]: true }), [
    ...closed.slice(0, -1),
    ...['hide 4', 'biggy-mm-2', 'biggy-mm-10', 'iPad (A16)', 'iPad (A16)'],
    ...others,
  ]);
  assert.deepEqual(rows({}, { [hostFoldId('biggy')]: true }), ['# biggy (closed)', ...others]);
  // Narrowing to simulators does not bring the pile back; a search shows every match.
  assert.deepEqual(rows({ kind: 'simulator' }), [...closed, '# away']);
  assert.deepEqual(rows({ query: 'ipad' }, { [hostFoldId('biggy')]: true }), [
    '# biggy',
    'iPad (A16)',
    'iPad (A16)',
    '# away',
  ]);
  const unknown = fleetDevice('biggy', 'gone', { state: null });
  assert.equal(deviceStateText(unknown), 'Not detected');
  const [section] = listSections();
  assert.ok(section);
  assert.deepEqual(buildDeviceList([{ ...section, data: [unknown] }], ALL, {}).items.map(row), [
    '# biggy',
    'gone',
  ]);
});

test('a listed AVD is available, not shut down, since its tool cannot say whether it runs', () => {
  const avd = fleetDevice('biggy', 'Pixel_8_API_35', { platform: 'android', state: 'available' });
  assert.equal(deviceStateText(avd), 'Available');
  assert.equal(deviceStateText(iPadA), 'Shut down');
  const [section] = listSections();
  assert.ok(section);
  const list = buildDeviceList([{ ...section, data: [iPadA, avd] }], ALL, {});
  assert.deepEqual(list.items.map(row), ['# biggy', 'show 2 idle']);
});

test('search reads name, host, platform, holder and slot, and needs every word', () => {
  const found = (query: string) => rows({ query }).filter((text) => !text.startsWith('#'));
  assert.deepEqual(found('PIXEL'), ['Pixel_9']);
  assert.deepEqual(found('pro'), ['Pixel_9', 'Test iPhone']);
  assert.deepEqual(found('android'), ['Pixel_9']);
  assert.deepEqual(found('web-7'), ['zz broken', 'zz leased']);
  assert.deepEqual(found(' arthur  leased '), ['zz leased']);
  assert.deepEqual(found('mm-10'), ['biggy-mm-10']);
  assert.deepEqual(found('pixel biggy'), ['no match']);
  // The host that is offline may hold what was searched for, so its problem stays.
  assert.deepEqual(rows({ query: 'nothing' }), ['no match', '# away']);
});

test('filters combine, and counts say what is there and what each state would show', () => {
  assert.deepEqual(rows({ state: 'running' }), [
    ...['# biggy', 'zz booted', '# pro', 'Pixel_9', '# away'],
  ]);
  assert.deepEqual(rows({ state: 'busy', host: 'biggy' }), ['# biggy', 'zz leased']);
  assert.deepEqual(rows({ state: 'quarantined', host: 'biggy' }), ['# biggy', 'zz broken']);
  assert.deepEqual(rows({ kind: 'physical', platform: 'ios', host: 'pro' }), [
    '# pro',
    'Test iPhone',
  ]);
  const all = listWith({});
  assert.deepEqual(all.fleet, { running: 2, physical: 2, total: 9 });
  assert.deepEqual(all.hosts, ['biggy', 'pro', 'away']);
  assert.equal(all.filterCount, 0);
  const narrowed = listWith({ state: 'running', host: 'biggy' });
  assert.deepEqual(narrowed.fleet, all.fleet, 'the summary is the fleet, not the filter');
  assert.deepEqual(narrowed.stateCounts, { all: 7, running: 1, busy: 1, quarantined: 1 });
  const [biggy] = narrowed.items;
  assert.ok(biggy?.type === 'host');
  assert.deepEqual([biggy.running, biggy.total, biggy.matches], [1, 7, 1]);
  assert.deepEqual(narrowed.matches, [booted], 'what a Focus link without a device may open');
  assert.deepEqual(
    all.matches.map(({ id }) => id),
    [...biggyDevices, iPhone, pixel].map(({ id }) => id),
    'unfiltered, the order both clients share',
  );
  assert.equal(activeFilterCount({ ...ALL, query: '  ' }), 0);
  assert.equal(
    activeFilterCount({
      query: 'a',
      state: 'busy',
      kind: 'physical',
      platform: 'ios',
      host: 'pro',
    }),
    5,
  );
});

test('a Devices link with filters keeps them in Companion', () => {
  const route = companionRouteFromViewRoute('#devices?state=busy&kind=physical%2Cios&host=pro');
  assert.ok(route);
  const params = new URL(route, 'http://companion').searchParams;
  assert.equal(DEVICE_LIST_FIELDS.state.read(params), 'busy');
  assert.deepEqual(DEVICE_LIST_FIELDS.kinds.read(params), ['physical', 'ios']);
  assert.equal(DEVICE_LIST_FIELDS.host.read(params), 'pro');
});
