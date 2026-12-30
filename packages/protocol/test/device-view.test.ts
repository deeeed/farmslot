import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canBootSimulator,
  deepLinkAction,
  deviceBinding,
  deviceControlBlock,
  type DeviceControlSession,
  deviceHolderRun,
  deviceInputBlock,
  deviceLeaseBadge,
  deviceNeedsTakeOverConsent,
  deviceStateText,
  deviceStreamBlock,
  directDeviceBinding,
  type FleetDevice,
  type FleetDeviceLease,
  focusedDevice,
  installBuildAction,
  locationAction,
  parseDirectDevice,
  permissionAction,
  untrustedGeometryText,
} from '../src/index.js';

const since = '2026-12-19T00:00:00.000Z';
const runLease: FleetDeviceLease = {
  state: 'ready',
  since,
  holder: { label: 'run r-1', runId: 'r-1', slotId: 'slot-2' },
  waiters: 0,
};
const foreignLease: FleetDeviceLease = {
  state: 'ready',
  since,
  holder: { redacted: true, label: 'another principal' },
  waiters: 1,
};

function device(overrides: Partial<FleetDevice> = {}): FleetDevice {
  return {
    id: 'node-a:phone',
    machine: 'node-a',
    platform: 'ios',
    canonicalId: 'phone',
    name: 'Phone',
    state: 'Booted',
    running: true,
    slots: [
      { slotId: 'slot-1', resourceId: 'ios' },
      { slotId: 'slot-2', resourceId: 'ios' },
    ],
    shared: { sharedId: 's', physicalId: 'device:node-a:ios-simulator:phone', dedicated: true },
    ...overrides,
  };
}

test('the stream and takeover use the holder slot when it may be named', () => {
  assert.equal(deviceBinding(device({ lease: runLease }))?.slotId, 'slot-2');
  assert.equal(deviceBinding(device({ lease: foreignLease }))?.slotId, 'slot-1');
  assert.equal(deviceBinding(device({ slots: [] })), null);
});

test('a foreign holder is never named, streamed or controlled', () => {
  const foreign = device({ lease: foreignLease });
  assert.deepEqual(deviceLeaseBadge(foreign), { tone: 'foreign', text: 'another principal' });
  assert.equal(deviceHolderRun(foreign), null);
  assert.match(deviceStreamBlock(foreign) ?? '', /another principal/);
  assert.match(deviceControlBlock(foreign) ?? '', /another principal/);
});

test('control is offered for a dedicated device with an open window, and for private ones', () => {
  assert.equal(deviceControlBlock(device({ lease: runLease })), null);
  assert.equal(deviceControlBlock(device({ shared: undefined })), null);
  assert.match(deviceControlBlock(device()) ?? '', /no open run window/);
  assert.match(
    deviceControlBlock(
      device({
        lease: runLease,
        shared: { sharedId: 's', physicalId: 'p', dedicated: false },
      }),
    ) ?? '',
    /Not marked as dedicated/,
  );
  assert.match(
    deviceControlBlock(device({ lease: { ...runLease, state: 'quarantined' } })) ?? '',
    /Quarantined/,
  );
  assert.equal(
    deviceControlBlock(
      device({ lease: runLease, control: { label: 'Sam', mine: false, takenAt: since } }),
    ),
    'Controlled by Sam.',
  );
});

test('badges show control over the lease and quarantine over both', () => {
  const control = { label: 'you', mine: true, takenAt: since };
  assert.equal(deviceLeaseBadge(device()).text, 'free');
  assert.equal(deviceLeaseBadge(device({ lease: runLease })).text, 'run r-1');
  assert.equal(deviceLeaseBadge(device({ lease: runLease, control })).text, 'you control it');
  assert.equal(
    deviceLeaseBadge(device({ lease: { ...runLease, state: 'quarantined' }, control })).text,
    'quarantined',
  );
});

test('input needs a painted frame with trusted geometry and a ready backend', () => {
  const session: DeviceControlSession = {
    controlId: 'c',
    target: {
      machine: 'node-a',
      platform: 'ios',
      physicalId: 'p',
      deviceIdentity: { key: 'udid', value: 'phone' },
      slotId: 'slot-1',
      slotEpoch: 1,
      resourceId: 'ios',
      shared: false,
      handoffEpoch: 0,
      authority: { principalId: 'solo', principalGeneration: '1' },
    },
    inputCapability: 'ready',
    takenAt: since,
  };
  const painted = { geometryTrusted: true };
  assert.equal(deviceInputBlock(session, painted), null);
  assert.match(deviceInputBlock(session, null) ?? '', /Waiting for a live picture/);
  assert.match(deviceInputBlock(session, { geometryTrusted: false }) ?? '', /wrong place/);
  assert.match(untrustedGeometryText('accessibility_not_trusted'), /Security → Accessibility/);
  assert.match(untrustedGeometryText('a_newer_reason'), /wrong place\. \(a_newer_reason\)$/);
  assert.match(untrustedGeometryText('why', 'It turned.'), /\(why: It turned\.\)$/);
  assert.match(untrustedGeometryText('why', 'It says why.'), /\(It says why\.\)$/);
  assert.match(untrustedGeometryText(undefined), /wrong place\.$/);
  assert.equal(
    deviceInputBlock(
      { ...session, inputCapability: 'blocked-oem-security', inputDetail: 'Enable it' },
      painted,
    ),
    'Enable it',
  );
});

test('a link to Focus without a device means the first one with a picture, in every client', () => {
  const broken = device({ id: 'q', lease: { ...runLease, state: 'quarantined' } });
  const foreign = device({ id: 'f', lease: foreignLease });
  const shown = device({ id: 'ok' });
  assert.equal(focusedDevice([broken, foreign, shown], '')?.id, 'ok');
  assert.equal(focusedDevice([broken, foreign], '')?.id, 'q');
  assert.equal(focusedDevice([broken, shown], 'q')?.id, 'q');
  assert.equal(focusedDevice([shown], 'gone'), undefined);
});

test('a shared device installs only a build with its SHA-256', () => {
  const path = ' /builds/app.apk ';
  assert.ok('problem' in installBuildAction(path, '', true));
  assert.deepEqual(installBuildAction(path, '', false), {
    action: { tool: 'install-build', path: '/builds/app.apk' },
  });
  assert.deepEqual(installBuildAction(path, 'AB'.repeat(32), true), {
    action: { tool: 'install-build', path: '/builds/app.apk', sha256: 'ab'.repeat(32) },
  });
  assert.ok('problem' in installBuildAction(path, 'abc', false));
  assert.ok('problem' in installBuildAction('app.apk', '', false));
});

test('links, app ids and coordinates are checked before anything is sent', () => {
  assert.deepEqual(deepLinkAction(' myapp://home '), {
    action: { tool: 'deep-link', url: 'myapp://home' },
  });
  assert.ok('problem' in deepLinkAction('home'));
  assert.deepEqual(permissionAction('revoke', 'camera', 'com.example.app'), {
    action: { tool: 'permissions', op: 'revoke', service: 'camera', appId: 'com.example.app' },
  });
  assert.ok('problem' in permissionAction('grant', 'camera', '--all'));
  assert.ok('problem' in permissionAction('grant', 'root', 'com.example.app'));
  assert.deepEqual(locationAction('22.3', '114.2'), {
    action: { tool: 'mock-location', lat: 22.3, lon: 114.2 },
  });
  assert.ok('problem' in locationAction('', '1'));
  assert.ok('problem' in locationAction('91', '1'));
});

test('a device no slot has is used through its own binding, when the gateway gives one', () => {
  const direct = directDeviceBinding('node-a', { key: 'adb_serial', value: '10.0.0.5:5555' });
  assert.deepEqual(parseDirectDevice(direct.slotId, direct.resourceId), {
    machine: 'node-a',
    platform: 'android',
    identity: { key: 'adb_serial', value: '10.0.0.5:5555' },
  });
  assert.equal(parseDirectDevice('slot-1', 'udid=A'), null);
  assert.equal(parseDirectDevice(direct.slotId, 'avd=pixel'), null);
  const free = device({ slots: [], shared: undefined, direct, activeRuns: [] });
  assert.deepEqual(deviceBinding(free), direct);
  assert.equal(deviceStreamBlock(free), null);
  assert.equal(deviceControlBlock(free), null);
  assert.equal(deviceLeaseBadge(free).text, 'unmanaged');
  const unaddressed = device({ slots: [], shared: undefined });
  assert.match(deviceStreamBlock(unaddressed) ?? '', /No slot uses/);
  assert.match(deviceControlBlock(unaddressed) ?? '', /No slot uses/);
});

test('taking control asks first unless the gateway says nothing runs there', () => {
  const run = { label: 'Fix it', runId: 'r-1', slotId: 'slot-1' };
  const idle = device({ shared: undefined, activeRuns: [] });
  assert.equal(deviceNeedsTakeOverConsent(idle), false);
  assert.equal(deviceNeedsTakeOverConsent(device({ activeRuns: [run] })), true);
  assert.equal(deviceNeedsTakeOverConsent(device({ activeRuns: [], lease: runLease })), true);
  assert.equal(deviceNeedsTakeOverConsent(device({ activeRuns: undefined })), true);
  assert.equal(deviceHolderRun(device({ activeRuns: [run] })), 'Fix it');

  const off = { ...idle, running: false, state: 'Shutdown' };
  assert.equal(canBootSimulator(off), true);
  assert.equal(canBootSimulator({ ...off, activeRuns: [run] }), false);
  assert.equal(canBootSimulator({ ...off, slots: [] }), false);
  assert.equal(canBootSimulator(idle), false);
});

test('a physical iPhone shows whether it is online and says why it has no picture', () => {
  const canonicalId = '00008130-001A2B3C4D5E6F70';
  const phone = device({ canonicalId, state: 'connected', shared: undefined, activeRuns: [] });
  assert.equal(deviceStateText(phone), 'Online');
  assert.equal(deviceStateText({ ...phone, running: false, state: 'unavailable' }), 'Offline');
  assert.equal(deviceStateText({ ...phone, running: false, state: null }), 'Not detected');
  assert.match(deviceStreamBlock(phone) ?? '', /not with a physical iPhone/);
  assert.match(deviceControlBlock(phone) ?? '', /not with a physical iPhone/);
});
