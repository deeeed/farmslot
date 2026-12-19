import assert from 'node:assert/strict';
import test from 'node:test';

import type { DeviceControlSession, FleetDevice, FleetDeviceLease } from '@farmslot/protocol';

import type { PaintedFrame } from '../stream-feed/painted-frame.js';

import {
  controlBlock,
  deviceBinding,
  deviceHolderRun,
  deviceLeaseBadge,
  inputBlock,
  streamBlock,
} from './device-control-model.js';
import { deviceRefusal, refusalEndsControl } from './device-refusals.js';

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
  assert.match(streamBlock(foreign) ?? '', /another principal/);
  assert.match(controlBlock(foreign) ?? '', /another principal/);
});

test('control is offered for a dedicated device with an open window, and for private ones', () => {
  assert.equal(controlBlock(device({ lease: runLease })), null);
  assert.equal(controlBlock(device({ shared: undefined })), null);
  assert.match(controlBlock(device()) ?? '', /no open run window/);
  assert.match(
    controlBlock(
      device({
        lease: runLease,
        shared: { sharedId: 's', physicalId: 'p', dedicated: false },
      }),
    ) ?? '',
    /Not marked as dedicated/,
  );
  assert.match(
    controlBlock(device({ lease: { ...runLease, state: 'quarantined' } })) ?? '',
    /Quarantined/,
  );
  assert.equal(
    controlBlock(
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
  const painted: PaintedFrame = {
    captureGeneration: 1,
    geometryGeneration: 1,
    geometryTrusted: true,
    width: 10,
    height: 20,
  };
  assert.equal(inputBlock(session, painted), null);
  assert.match(inputBlock(session, null) ?? '', /Waiting for a live picture/);
  assert.match(inputBlock(session, { ...painted, geometryTrusted: false }) ?? '', /wrong place/);
  assert.equal(
    inputBlock(
      { ...session, inputCapability: 'blocked-oem-security', inputDetail: 'Enable it' },
      painted,
    ),
    'Enable it',
  );
});

test('refusals are read from the code or the message, and say what to do', () => {
  const byCode = Object.assign(new Error('TAKEOVER_QUIESCE_FAILED: worker alive'), {
    code: 'TAKEOVER_QUIESCE_FAILED',
  });
  assert.deepEqual(deviceRefusal(byCode), {
    code: 'TAKEOVER_QUIESCE_FAILED',
    message:
      'The run did not stop in time, so you were not given control. The run still owns the device. (worker alive)',
  });
  assert.equal(deviceRefusal(new Error('CONTROL_NOT_HELD: no session')).code, 'CONTROL_NOT_HELD');
  assert.deepEqual(deviceRefusal(new Error('socket: closed')), {
    code: null,
    message: 'socket: closed',
  });
  assert.equal(refusalEndsControl('CONTROL_NOT_HELD'), true);
  assert.equal(refusalEndsControl('STALE_CONTROL_EPOCH'), false);
});
