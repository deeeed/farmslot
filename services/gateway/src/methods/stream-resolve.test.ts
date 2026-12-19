import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

type MockSlotEntry = {
  id: string;
  repo: string;
  project?: string;
  resources?: Record<string, Record<string, unknown>>;
};

type MockPool = {
  machine: string;
  project: string;
  slots: MockSlotEntry[];
};

let mockPoolBySlot = new Map<string, Array<{ file: string; pool: MockPool }>>();
let mockFleet: { slots: Array<{ slot: string; deviceName?: string }> } | null = null;

function setMockPools(pools: MockPool[]): void {
  const bySlot = new Map<string, Array<{ file: string; pool: MockPool }>>();
  for (const pool of pools) {
    for (const slot of pool.slots) {
      bySlot.set(slot.id, [{ file: `${pool.machine}.json`, pool }]);
    }
  }
  mockPoolBySlot = bySlot;
}

const realSnapshot = await import('../fleet/machine-pool-snapshot.js');
mock.module('../fleet/machine-pool-snapshot.js', {
  namedExports: {
    ...realSnapshot,
    readMachinePoolSnapshot: () => ({
      pools: [],
      entriesByMachine: new Map(),
      resolvedByMachine: new Map(),
      localMachines: [],
      firstSlotByMachine: new Map(),
      poolBySlot: mockPoolBySlot,
    }),
  },
});

const realState = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: {
    ...realState,
    getCachedFleet: () => mockFleet,
  },
});

const { resolveAndroidSerialFromResources, resolveSlotStreamAsync } =
  await import('./stream-resolve.js');

test('resolveAndroidSerialFromResources strictly matches explicit resourceId and falls back only when omitted', () => {
  assert.equal(
    resolveAndroidSerialFromResources({ 'android-device': { adb_serial: 'PIXEL6SERIAL' } }),
    'PIXEL6SERIAL',
  );
  assert.equal(
    resolveAndroidSerialFromResources({ 'android-emu': { adb_serial: 'emulator-5554' } }),
    'emulator-5554',
  );
  assert.equal(
    resolveAndroidSerialFromResources(
      {
        'android-emu': { adb_serial: 'emulator-5554' },
        'android-device': { adb_serial: 'PIXEL6SERIAL' },
      },
      'android-device',
    ),
    'PIXEL6SERIAL',
  );
  assert.equal(
    resolveAndroidSerialFromResources(
      {
        'android-emu': { adb_serial: 'emulator-5554' },
        'android-device': { adb_serial: 'PIXEL6SERIAL' },
      },
      'android-emu',
    ),
    'emulator-5554',
  );
  // Strict explicit resourceId: never silently cross over to the other Android resource.
  assert.equal(
    resolveAndroidSerialFromResources(
      { 'android-emu': { adb_serial: 'emulator-5554' } },
      'android-device',
    ),
    '',
  );
  assert.equal(
    resolveAndroidSerialFromResources(
      { 'android-device': { adb_serial: 'PIXEL6SERIAL' } },
      'android-emu',
    ),
    '',
  );
  // Omitted resourceId falls back android-emu -> android-device.
  assert.equal(
    resolveAndroidSerialFromResources({
      'android-emu': { adb_serial: 'emulator-5554' },
      'android-device': { adb_serial: 'PIXEL6SERIAL' },
    }),
    'emulator-5554',
  );
  assert.equal(resolveAndroidSerialFromResources(undefined), '');
});

test('resolveSlotStreamAsync uses watched pool snapshot and reflects live pool reassignments', async (t) => {
  t.after(() => {
    setMockPools([]);
    mockFleet = null;
  });

  mockFleet = { slots: [{ slot: 'macpro-mm-pixel6' }] };
  setMockPools([
    {
      machine: 'macpro',
      project: 'metamask-mobile-farm',
      slots: [
        {
          id: 'macpro-mm-pixel6',
          repo: '/tmp/pixel6',
          resources: {
            'android-device': { adb_serial: '1A051FDF600ABC' },
          },
        },
      ],
    },
  ]);

  const resolved = await resolveSlotStreamAsync('macpro-mm-pixel6', 'android-device');
  assert.equal(resolved.androidSerial, '1A051FDF600ABC');

  const resolvedWithoutResourceId = await resolveSlotStreamAsync('macpro-mm-pixel6');
  assert.equal(resolvedWithoutResourceId.androidSerial, '1A051FDF600ABC');

  // Reassigning the physical device in pool config takes effect immediately without gateway restart.
  setMockPools([
    {
      machine: 'macpro',
      project: 'metamask-mobile-farm',
      slots: [
        {
          id: 'macpro-mm-pixel6',
          repo: '/tmp/pixel6',
          resources: {
            'android-device': { adb_serial: '29071JEGR99999' },
          },
        },
      ],
    },
  ]);
  const reassigned = await resolveSlotStreamAsync('macpro-mm-pixel6', 'android-device');
  assert.equal(reassigned.androidSerial, '29071JEGR99999');
});

test('resolveSlotStreamAsync selects exact resource serial and fails closed when explicit Android resource has no pool entry', async (t) => {
  t.after(() => {
    setMockPools([]);
    mockFleet = null;
  });

  mockFleet = {
    slots: [
      { slot: 'macpro-dual-1', deviceName: 'emulator-5560' },
      { slot: 'macpro-emu-only', deviceName: 'emulator-5562' },
      { slot: 'macpro-missing-pool', deviceName: '49011FDKD0012X' },
    ],
  };
  setMockPools([
    {
      machine: 'macpro',
      project: 'audiolab-farm',
      slots: [
        {
          id: 'macpro-dual-1',
          repo: '/tmp/dual',
          resources: {
            'android-emu': { avd: 'dual-1', adb_serial: 'emulator-5560' },
            'android-device': { adb_serial: '49011FDKD0012X' },
          },
        },
        {
          id: 'macpro-emu-only',
          repo: '/tmp/emu-only',
          resources: {
            'android-emu': { avd: 'emu-only', adb_serial: 'emulator-5562' },
          },
        },
      ],
    },
  ]);

  assert.equal(
    (await resolveSlotStreamAsync('macpro-dual-1', 'android-device')).androidSerial,
    '49011FDKD0012X',
  );
  assert.equal(
    (await resolveSlotStreamAsync('macpro-dual-1', 'android-emu')).androidSerial,
    'emulator-5560',
  );
  assert.equal((await resolveSlotStreamAsync('macpro-dual-1')).androidSerial, 'emulator-5560');

  // Requesting android-device on an emulator-only slot must not return the emulator serial.
  assert.equal(
    (await resolveSlotStreamAsync('macpro-emu-only', 'android-device')).androidSerial,
    '',
  );
  assert.equal(
    (await resolveSlotStreamAsync('macpro-emu-only', 'android-emu')).androidSerial,
    'emulator-5562',
  );

  // Explicit android-device / android-emu with no pool entry fails closed instead of inheriting stale fleet.deviceName.
  assert.equal(
    (await resolveSlotStreamAsync('macpro-missing-pool', 'android-device')).androidSerial,
    '',
  );
  assert.equal(
    (await resolveSlotStreamAsync('macpro-missing-pool', 'android-emu')).androidSerial,
    '',
  );
  // Legacy callers omitting resourceId still fall back to fleet.deviceName when pool entry is missing.
  assert.equal(
    (await resolveSlotStreamAsync('macpro-missing-pool')).androidSerial,
    '49011FDKD0012X',
  );
});

test('a named device streams the device control binds to, whatever the resource is called', async (t) => {
  t.after(() => setMockPools([]));
  const pool = {
    machine: 'm',
    project: 'p',
    shared_resources: {
      'ios-1': {
        identity: { udid: 'UDID-1' },
        meta: { kind: 'simulator', platform: 'ios', dedicated: true },
        isolation: 'wallet',
      },
    },
    slots: [
      {
        id: 'm-slot-1',
        repo: '/tmp/r',
        resources: {
          'ios-sim': { $shared: 'ios-1' },
          tablet: { adb_serial: 'emulator-5556' },
          'android-emu': { adb_serial: 'emulator-5554' },
        },
      },
    ],
  };
  setMockPools([pool]);
  const named = async (resourceId: string) => {
    const { iosWindowName, androidSerial } = await resolveSlotStreamAsync('m-slot-1', resourceId);
    return [iosWindowName, androidSerial];
  };
  assert.deepEqual(await named('ios-sim'), ['UDID-1', '']);
  assert.deepEqual(await named('tablet'), ['', 'emulator-5556']);
  assert.deepEqual(await named('android-emu'), ['', 'emulator-5554']);
});
