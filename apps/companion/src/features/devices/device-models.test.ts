import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  DeviceInventoryFleetResult,
  DeviceTouchPhase,
  FleetDevice,
  FleetDeviceMachine,
} from '@farmslot/protocol';

import {
  deviceBadges,
  deviceRefusal,
  deviceSections,
  deviceTarget,
  holderLabel,
  quarantineReason,
  streamTier,
} from './device-fleet-model';
import { DeviceGesture, type DeviceInputPacket } from './device-gesture';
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
        sources: [{ tool: 'adb', ok: false, detail: 'command not found' }],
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
      ['work', ['adb failed: command not found'], 0],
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
    ['Booted', 'Quarantined', '2 waiting'],
  );
  assert.equal(quarantineReason(foreign), 'The gateway gave no reason.');
  assert.equal(deviceTarget(foreign)?.slotId, 'app-1');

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
  assert.equal(deviceTarget(visible)?.resourceId, 'shared-sim');
  assert.equal(quarantineReason(visible), null);
});

test('auto takes a 60 FPS seat only while driving', () => {
  assert.deepEqual(
    [streamTier('auto', false), streamTier('auto', true), streamTier('15', true)],
    ['grid', 'focus', 'grid'],
  );
});

test('only an authorization refusal is shown as one', () => {
  const error = { code: 'AUTH_FORBIDDEN', message: 'Denied: device.inventory.fleet' };
  assert.match(deviceRefusal({ status: 'error', error }) ?? '', /administrator.*Denied/);
  assert.equal(deviceRefusal({ status: 'error', error: { ...error, code: 'TIMEOUT' } }), null);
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
  const build = (id: string, values: Record<string, string>) => {
    const form = DEVICE_TOOL_FORMS.find((candidate) => candidate.id === id);
    assert.ok(form);
    return form.build(values);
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
});
