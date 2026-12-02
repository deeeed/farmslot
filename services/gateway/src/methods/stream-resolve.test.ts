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

test('resolveSlotStreamAsync resolves physical android-device serial and reflects live pool reassignments', async (t) => {
  t.after(() => {
    mockPools = [];
    mockFleet = null;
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

  const resolved = await resolveSlotStreamAsync('macpro-mm-pixel6', 'android-device');
  assert.equal(resolved.androidSerial, '1A051FDF600ABC');

  const resolvedWithoutResourceId = await resolveSlotStreamAsync('macpro-mm-pixel6');
  assert.equal(resolvedWithoutResourceId.androidSerial, '1A051FDF600ABC');

  // Reassigning the physical device in pool config takes effect immediately without gateway restart.
  mockPools = [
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
  ];
  const reassigned = await resolveSlotStreamAsync('macpro-mm-pixel6', 'android-device');
  assert.equal(reassigned.androidSerial, '29071JEGR99999');
});

test('resolveSlotStreamAsync selects exact resource serial and does not fall back to wrong resource or fleet deviceName', async (t) => {
  t.after(() => {
    mockPools = [];
    mockFleet = null;
  });

  mockFleet = {
    slots: [
      { slot: 'macpro-dual-1', deviceName: 'emulator-5560' },
      { slot: 'macpro-emu-only', deviceName: 'emulator-5562' },
    ],
  };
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
        {
          id: 'macpro-emu-only',
          repo: '/tmp/emu-only',
          resources: {
            'android-emu': { avd: 'emu-only', adb_serial: 'emulator-5562' },
          },
        },
      ],
    },
  ];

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
});
