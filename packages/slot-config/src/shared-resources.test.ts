// ADR-080 Part B Lean V1 (LV1-6): `$shared` config load gates, through the real
// loadSlotVars over pool and project files on disk.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { invalidateProjectVarsCache, loadSlotVars } from './config.js';

const POLICY = {
  requiresDedicated: true,
  outgoing: [
    { step: 'clear-app-data', bundleIds: ['io.test.app'] },
    { step: 'uninstall-app', bundleIds: ['io.test.app'] },
    { step: 'remove-port-mappings' },
  ],
  postconditions: [
    { check: 'apps-absent', bundleIds: ['io.test.app'] },
    { check: 'stores-empty' },
    { check: 'no-lease-port-mappings' },
    { check: 'device-healthy' },
  ],
  incoming: [
    { check: 'trusted-preflight' },
    { check: 'marker-absent' },
    { check: 'marker-written' },
    { check: 'endpoint-bound', expect: 'borrower-metro-port' },
  ],
};

const SIM = {
  identity: { simulator: 'SIM-UDID-1' },
  meta: { kind: 'simulator', platform: 'ios', dedicated: true },
  isolation: 'wallet',
};

interface FarmInput {
  shared?: Record<string, unknown>;
  slots?: object[];
  policies?: Record<string, unknown>;
}

function farm(t: test.TestContext, input: FarmInput = {}): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'slot-config-shared-')));
  const pools = path.join(root, 'pool');
  const projects = path.join(root, 'projects');
  mkdirSync(pools);
  mkdirSync(path.join(projects, 'pack'), { recursive: true });
  const previous = [process.env.FARMSLOT_POOL_DIR, process.env.FARMSLOT_PROJECTS_DIR];
  process.env.FARMSLOT_POOL_DIR = pools;
  process.env.FARMSLOT_PROJECTS_DIR = projects;
  invalidateProjectVarsCache();
  t.after(() => {
    for (const [key, value] of [
      ['FARMSLOT_POOL_DIR', previous[0]],
      ['FARMSLOT_PROJECTS_DIR', previous[1]],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateProjectVarsCache();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    path.join(pools, 'm.json'),
    JSON.stringify({
      machine: 'm',
      host: 'localhost',
      ssh_user: 'u',
      platform: 'ios',
      project: 'pack',
      shared_resources: input.shared ?? { 'ios-sim-1': SIM },
      slots: input.slots ?? [
        {
          id: 'a',
          repo: '/tmp/a',
          session: 'a',
          resources: {
            'ios-sim': { $shared: 'ios-sim-1', headless: true },
            'dev-server': { port: 8085, metro_port: 8086 },
          },
        },
        {
          id: 'b',
          repo: '/tmp/b',
          session: 'b',
          resources: {
            'ios-sim': { $shared: 'ios-sim-1' },
            'dev-server': { port: 8105, metro_port: 8106 },
          },
        },
        { id: 'plain', repo: '/tmp/p', session: 'p', resources: { 'ios-sim': { simulator: 'x' } } },
      ],
    }),
  );
  writeFileSync(
    path.join(projects, 'pack', 'project.json'),
    JSON.stringify({
      name: 'pack',
      task_dir: 'temp/tasks',
      isolation_policies: input.policies ?? { wallet: POLICY },
    }),
  );
}

test('a $shared reference flattens to the physical identity and one claim', async (t) => {
  farm(t);
  const a = await loadSlotVars('a');
  const b = await loadSlotVars('b');
  assert.equal(a.resourceVars.simulator, 'SIM-UDID-1');
  assert.equal(a.resourceVars.headless, 'true');
  assert.equal('$shared' in a.resourceVars, false, 'the alias never reaches hook variables');
  assert.equal('dedicated' in a.resourceVars, false, 'meta never reaches hook variables');
  assert.equal(a.sharedDevices?.[0]?.physicalId, 'device:m:ios-simulator:SIM-UDID-1');
  assert.equal(a.sharedDevices?.[0]?.physicalId, b.sharedDevices?.[0]?.physicalId);
  assert.equal((await loadSlotVars('plain')).sharedDevices, undefined);
});

test('a non-dedicated $shared device fails config load with dedicated-device-required', async (t) => {
  farm(t, { shared: { 'ios-sim-1': { ...SIM, meta: { ...SIM.meta, dedicated: false } } } });
  await assert.rejects(loadSlotVars('a'), /dedicated-device-required/);
  // A slot that borrows nothing is not held hostage by a broken shared entry.
  assert.equal((await loadSlotVars('plain')).resourceVars.simulator, 'x');
});

test('an unsupported device class fails config load', async (t) => {
  farm(t, { shared: { 'ios-sim-1': { ...SIM, meta: { ...SIM.meta, kind: 'device' } } } });
  await assert.rejects(loadSlotVars('a'), /unsupported-resource-class/);
});

test('an Android emulator without adb_serial fails config load', async (t) => {
  const avd = {
    identity: { avd: 'Pixel_8' },
    meta: { kind: 'emulator', platform: 'android', dedicated: true },
    isolation: 'wallet',
  };
  farm(t, { shared: { 'ios-sim-1': avd } });
  await assert.rejects(loadSlotVars('a'), /android-avd\) needs adb_serial/);
});

test('two emulators on one adb serial fail config load; the claim is the serial', async (t) => {
  const emulator = (avd: string, adb_serial: string) => ({
    identity: { avd, adb_serial },
    meta: { kind: 'emulator', platform: 'android', dedicated: true },
    isolation: 'wallet',
  });
  const slots = [
    {
      id: 'a',
      repo: '/tmp/a',
      session: 'a',
      platform: 'android',
      resources: { 'android-emu': { $shared: 'emu-1' } },
    },
  ];
  farm(t, {
    shared: {
      'emu-1': emulator('Pixel_8', 'emulator-5554'),
      'emu-2': emulator('Pixel_9', 'emulator-5554'),
    },
    slots,
  });
  await assert.rejects(loadSlotVars('a'), /shared-identity-duplicate/);
  farm(t, { shared: { 'emu-1': emulator('Pixel_8', 'emulator-5554') }, slots });
  assert.equal(
    (await loadSlotVars('a')).sharedDevices?.[0]?.physicalId,
    'device:m:android-serial:emulator-5554',
  );
});

test('empty, untyped and weaker-than-floor policies fail config load', async (t) => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['empty outgoing', { ...POLICY, outgoing: [] }, /non-empty outgoing/],
    [
      'empty bundle list',
      { ...POLICY, outgoing: [{ step: 'uninstall-app', bundleIds: [] }] },
      /bundleIds/,
    ],
    [
      'untyped receipt',
      {
        ...POLICY,
        postconditions: [...POLICY.postconditions, { check: 'slot-action', actionId: 'x' }],
      },
      /isolation-receipt-v1/,
    ],
    [
      'missing preflight',
      { ...POLICY, incoming: [{ check: 'marker-written' }] },
      /trusted-preflight/,
    ],
    [
      'wipe without opt-in',
      { ...POLICY, outgoing: [...POLICY.outgoing, { step: 'erase-device' }] },
      /allowDeviceWipe/,
    ],
  ];
  for (const [label, policy, pattern] of cases) {
    await t.test(label, async (st) => {
      farm(st, { policies: { wallet: policy } });
      await assert.rejects(loadSlotVars('a'), pattern);
    });
  }
});

test('a missing isolation policy fails config load', async (t) => {
  farm(t, { policies: {} });
  await assert.rejects(loadSlotVars('a'), /does not define/);
});

test('duplicate identities and inline mixtures fail config load', async (t) => {
  await t.test('two shared entries name one device', async (st) => {
    farm(st, { shared: { 'ios-sim-1': SIM, 'ios-sim-2': { ...SIM } } });
    await assert.rejects(loadSlotVars('a'), /shared-identity-duplicate/);
  });
  await t.test('an inline slot names the shared device', async (st) => {
    farm(st, {
      slots: [
        { id: 'a', repo: '/a', session: 'a', resources: { 'ios-sim': { $shared: 'ios-sim-1' } } },
        {
          id: 'c',
          repo: '/c',
          session: 'c',
          resources: { 'ios-sim': { simulator: 'SIM-UDID-1' } },
        },
      ],
    });
    await assert.rejects(loadSlotVars('a'), /shared-identity-duplicate/);
  });
});

test('slots sharing one device with a colliding Metro port fail config load', async (t) => {
  farm(t, {
    slots: [
      {
        id: 'a',
        repo: '/a',
        session: 'a',
        resources: { 'ios-sim': { $shared: 'ios-sim-1' }, 'dev-server': { metro_port: 8086 } },
      },
      {
        id: 'b',
        repo: '/b',
        session: 'b',
        resources: { 'ios-sim': { $shared: 'ios-sim-1' }, 'dev-server': { metro_port: 8086 } },
      },
    ],
  });
  await assert.rejects(loadSlotVars('a'), /shared-port-collision/);
});
