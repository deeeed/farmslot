import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { DeviceInventorySource } from '@farmslot/protocol';

// Real pool files and real shell commands: PATH holds only bash and the tools a test installs, so
// a tool that is not there fails exactly as it does on a host without it.
const root = mkdtempSync(path.join(tmpdir(), 'farmslot-device-fleet-'));
const bin = path.join(root, 'bin');
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects/app', 'bin'])
  mkdirSync(path.join(root, dir), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Test root\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
writeFileSync(
  path.join(root, 'projects/app/project.json'),
  JSON.stringify({ name: 'app', platform: 'mobile' }),
);
const SLOTS = {
  ios: { 'ios-sim': { simulator: 'sim-1' } },
  avd: { android: { avd: 'pixel-avd' } },
  'emulator-serial': { android: { adb_serial: 'emulator-5554' } },
  phone: { android: { adb_serial: '1A2B3C4D5E' } },
};
writeFileSync(
  path.join(root, 'pool/fixture.json'),
  JSON.stringify({
    schema_version: 2,
    machine: 'fixture',
    project: 'app',
    platform: 'mobile',
    os: 'darwin',
    host: 'localhost',
    slots: Object.entries(SLOTS).map(([id, resources]) => ({
      id,
      enabled: true,
      repo: root,
      resources,
    })),
  }),
);
symlinkSync('/bin/bash', path.join(bin, 'bash'));
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
process.env.HOME = root;
process.env.PATH = bin;
delete process.env.ANDROID_HOME;
delete process.env.ANDROID_SDK_ROOT;

const { readDeviceReach, readMachine } = await import('./device-fleet-inventory.js');
const { directSlotDevice } = await import('../device-control/slot-devices.js');
const { assertTargetInInventory, readDeviceInventory } = await import('./device-inventory.js');
// The production registry; its store is a file of this test process, and holds no lease.
await import('../methods/runtime-capabilities.js');
after(() => rmSync(root, { recursive: true, force: true }));

function install(binary: string, script: string): void {
  writeFileSync(path.join(bin, binary), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}
const installXcrun = (script: string) => install('xcrun', script);
async function machineSources(...slotIds: Array<keyof typeof SLOTS>) {
  const { machine } = await readMachine('fixture', slotIds, true);
  assert.equal(machine.detail, undefined);
  return machine.sources;
}
const missing = (tool: DeviceInventorySource['tool']): DeviceInventorySource => ({
  tool,
  ok: false,
  notInstalled: true,
  detail: `${tool} is not installed on this host`,
});
const SIMCTL_OK: DeviceInventorySource = { tool: 'simctl', ok: true };
const DEVICECTL_OK: DeviceInventorySource = { tool: 'devicectl', ok: true };

test('an iOS-only host does not report the Android tools it lacks', async () => {
  installXcrun(`echo '{"devices":{}}'`);
  assert.deepEqual(await machineSources('ios'), [SIMCTL_OK, DEVICECTL_OK]);

  // The inventory itself still records them, so nothing reads a missing tool as an empty machine.
  const { sources } = await readDeviceInventory('ios', { refresh: true });
  assert.deepEqual(
    sources.map(({ tool, ok, notInstalled }) => ({ tool, ok, notInstalled })),
    [
      { tool: 'simctl', ok: true, notInstalled: undefined },
      { tool: 'devicectl', ok: true, notInstalled: undefined },
      { tool: 'adb', ok: false, notInstalled: true },
      { tool: 'emulator', ok: false, notInstalled: true },
    ],
  );
  assert.match(sources[2]?.detail ?? '', /adb: command not found/);
});

test('a host with a configured emulator reports the missing tools in plain words', async () => {
  installXcrun(`echo '{"devices":{}}'`);
  const expected = [SIMCTL_OK, DEVICECTL_OK, missing('adb'), missing('emulator')];
  assert.deepEqual(await machineSources('avd'), expected);
  assert.deepEqual(await machineSources('ios', 'emulator-serial'), expected);
});

test('a host with only a physical Android phone needs adb but not the emulator', async () => {
  installXcrun(`echo '{"devices":{}}'`);
  assert.deepEqual(await machineSources('phone'), [SIMCTL_OK, DEVICECTL_OK, missing('adb')]);
});

test('a tool that is installed but fails is always reported, with its own words', async () => {
  installXcrun('echo "CoreSimulatorService connection became invalid" >&2; exit 1');
  const broken = (['simctl', 'devicectl'] as const).map((tool) => ({
    tool,
    ok: false,
    detail: 'CoreSimulatorService connection became invalid',
  }));
  assert.deepEqual(await machineSources('ios'), broken);
  assert.deepEqual(await machineSources('phone'), [...broken, missing('adb')]);
});

test('xcrun without simctl counts as simctl not being installed', async () => {
  installXcrun(
    `echo "xcrun: error: unable to find utility \\"$1\\", not a developer tool or in PATH" >&2; exit 72`,
  );
  assert.deepEqual(await machineSources('ios'), [missing('simctl')]);
  assert.deepEqual(await machineSources('phone'), [missing('adb')]);
});

test('an installed tool that exits 127 over its own missing dependency is still reported', async (t) => {
  installXcrun(`echo '{"devices":{}}'`);
  install('adb', 'farmslot-missing-dependency');
  t.after(() => rmSync(path.join(bin, 'adb')));
  const [, , adb, ...rest] = await machineSources('ios');
  assert.deepEqual(rest, []);
  assert.equal(adb?.tool, 'adb');
  assert.equal(adb.notInstalled, undefined);
  assert.match(adb.detail ?? '', /farmslot-missing-dependency.*not found/);
});

test('every shell and spawn wording for a missing binary counts, and a missing directory does not', async () => {
  const missingAdb = async (stderr: string) => {
    const exec = async () => ({ stdout: '', stderr, exitCode: 1 });
    const { sources } = await readDeviceInventory('ios', { refresh: true, deps: { exec } });
    return sources.find(({ tool }) => tool === 'adb')?.notInstalled === true;
  };
  for (const stderr of [
    'zsh:1: command not found: adb',
    'bash: line 1: adb: command not found',
    'sh: 1: adb: not found',
    'spawn error: spawn adb ENOENT',
  ])
    assert.equal(await missingAdb(stderr), true, stderr);
  for (const stderr of ['spawn error: spawn bash ENOENT', 'zsh:1: command not found: adb-helper'])
    assert.equal(await missingAdb(stderr), false, stderr);
});

test('a phone has the name and state devicectl gives it, and a simulator is listed once', async () => {
  const phone = '00008130-001A2B3C4D5E6F70';
  const hardware = { udid: phone, reality: 'physical', platform: 'iOS' };
  const devices = [
    { properties: { hardware, connection: { state: 'connected' }, state: { name: 'My iPhone' } } },
    // The dictionaries of an older Xcode.
    {
      hardwareProperties: { ...hardware, udid: 'a'.repeat(40), marketingName: 'iPhone 8' },
      connectionProperties: { tunnelState: 'unavailable' },
    },
    { properties: { hardware: { udid: 'SIM-1', reality: 'simulated', platform: 'iOS' } } },
    {
      properties: { hardware: { udid: 'WATCH', reality: 'physical', platform: 'watchOS' } },
    },
  ];
  installXcrun(
    `case "$1" in devicectl) echo '${JSON.stringify({ result: { devices } })}';; *) echo '{"devices":{}}';; esac`,
  );
  const { devices: listed } = await readMachine('fixture', ['phone'], true);
  assert.deepEqual(
    listed
      .filter(({ device }) => device.platform === 'ios')
      .map(({ device }) => [device.name, device.state, device.running, device.direct]),
    [
      ['iPhone 8', 'unavailable', false, undefined],
      ['My iPhone', 'connected', true, undefined],
    ],
  );
  // A run cannot be sent to a phone, so neither the picker nor its check may accept one.
  const inventory = await readDeviceInventory('phone', { refresh: true });
  assert.equal(inventory.phones?.length, 2);
  assert.deepEqual(
    inventory.devices.filter(({ platform }) => platform === 'ios'),
    [],
  );
  assert.equal((await assertTargetInInventory('phone', { udid: phone }))?.identity, phone);
});

test('a slot keeps its fence over its device; only a free one is reached directly', async () => {
  const simulators = [
    { udid: 'OWNED', name: 'sim-1', state: 'Booted' },
    { udid: 'FREE', name: 'spare', state: 'Booted' },
  ];
  installXcrun(`echo '${JSON.stringify({ devices: { runtime: simulators } })}'`);
  const direct = (udid: string) =>
    directSlotDevice({ slotId: 'direct@fixture', resourceId: `udid=${udid}` })!;
  const reach = await readDeviceReach(direct('FREE'));
  assert.deepEqual([reach.deviceKey, reach.slotIds], ['fixture:FREE', []]);
  await assert.rejects(readDeviceReach(direct('OWNED')), /STALE_CONTROL_EPOCH: .*belongs to ios/);
  await assert.rejects(
    readDeviceReach(direct('GONE')),
    /INPUT_UNAVAILABLE: .*lists no device GONE/,
  );
  // The slots above have no status row: the pool alone is enough to own a device.
  const { devices } = await readMachine('fixture', ['phone'], true);
  assert.deepEqual(
    devices.flatMap(({ device }) => (device.direct ? [device.canonicalId] : [])),
    ['FREE'],
  );
});
