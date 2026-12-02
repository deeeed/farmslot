import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

type MockPool = {
  machine: string;
  project: string;
  slots: Array<{
    id: string;
    repo: string;
    project?: string;
    resources?: Record<string, Record<string, unknown>>;
  }>;
};

let mockPools: MockPool[] = [];
let mockFleet: { slots: Array<{ slot: string; deviceName?: string }> } | null = null;

const realState = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: {
    ...realState,
    getCachedFleet: () => mockFleet,
    loadPoolConfigs: async () => mockPools,
  },
});

const {
  resetStreamResolveCacheForTests,
  resolveAndroidSerialFromResources,
  resolveSlotStreamAsync,
} = await import('./stream-resolve.js');

test('resolveAndroidSerialFromResources resolves physical android-device and android-emu', () => {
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
  assert.equal(
    resolveAndroidSerialFromResources({
      'android-emu': { adb_serial: 'emulator-5554' },
      'android-device': { adb_serial: 'PIXEL6SERIAL' },
    }),
    'emulator-5554',
  );
  assert.equal(resolveAndroidSerialFromResources(undefined), '');
});

test('resolveSlotStreamAsync resolves physical android-device serial from pool resources', async (t) => {
  t.after(() => {
    mockPools = [];
    mockFleet = null;
    resetStreamResolveCacheForTests();
  });

  mockFleet = { slots: [{ slot: 'macpro-mm-pixel6' }] };
  mockPools = [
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
  ];
  resetStreamResolveCacheForTests();

  const resolved = await resolveSlotStreamAsync('macpro-mm-pixel6', 'android-device');
  assert.equal(resolved.androidSerial, '1A051FDF600ABC');

  const resolvedWithoutResourceId = await resolveSlotStreamAsync('macpro-mm-pixel6');
  assert.equal(resolvedWithoutResourceId.androidSerial, '1A051FDF600ABC');
});

test('resolveSlotStreamAsync selects matching serial when a slot has both android-emu and android-device', async (t) => {
  t.after(() => {
    mockPools = [];
    mockFleet = null;
    resetStreamResolveCacheForTests();
  });

  mockFleet = { slots: [{ slot: 'macpro-dual-1' }] };
  mockPools = [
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
      ],
    },
  ];
  resetStreamResolveCacheForTests();

  assert.equal(
    (await resolveSlotStreamAsync('macpro-dual-1', 'android-device')).androidSerial,
    '49011FDKD0012X',
  );
  assert.equal(
    (await resolveSlotStreamAsync('macpro-dual-1', 'android-emu')).androidSerial,
    'emulator-5560',
  );
  assert.equal((await resolveSlotStreamAsync('macpro-dual-1')).androidSerial, 'emulator-5560');
});
