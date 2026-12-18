// ADR-080 Part B Lean V1 (LV1-7): `slot.action.run` (execute and copy, incl.
// command_env domains) and resource control refuse a `$shared` device without
// the slot's ready window, while device-free actions keep working. Real pool
// and project files, real expansion, real local shell: no module mocks.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { invalidateProjectVarsCache } from '@farmslot/slot-config';

import { executeResourceControl } from '../../fleet/resource-manager.js';
import { slotActionRun } from '../../methods/slot-actions.js';
import { registerRuntimeCapabilityRegistry } from '../registry-handle.js';

import { acquireShared, sharedFixture } from './fixture.test-support.js';

const POLICY = {
  requiresDedicated: true,
  outgoing: [
    { step: 'clear-app-data', bundleIds: ['io.test.app'] },
    { step: 'uninstall-app', bundleIds: ['io.test.app'] },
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
  ],
};

function farm(t: test.TestContext): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shared-action-guard-')));
  const pools = path.join(root, 'pool');
  mkdirSync(pools);
  mkdirSync(path.join(root, 'projects', 'pack'), { recursive: true });
  mkdirSync(path.join(root, 'a'));
  mkdirSync(path.join(root, 'b'));
  const previous = [process.env.FARMSLOT_POOL_DIR, process.env.FARMSLOT_PROJECTS_DIR];
  process.env.FARMSLOT_POOL_DIR = pools;
  process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
  invalidateProjectVarsCache();
  t.after(() => {
    if (previous[0] === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = previous[0];
    if (previous[1] === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous[1];
    invalidateProjectVarsCache();
    rmSync(root, { recursive: true, force: true });
  });
  const slot = (id: string, port: number, domain: string) => ({
    id: `slot-${id}`,
    domain,
    repo: path.join(root, id),
    session: id,
    resources: { 'ios-sim': { $shared: 'ios-sim-1' }, worker: { port } },
  });
  writeFileSync(
    path.join(pools, 'm.json'),
    JSON.stringify({
      machine: 'm',
      host: 'localhost',
      ssh_user: 'u',
      platform: 'ios',
      project: 'pack',
      shared_resources: {
        'ios-sim-1': {
          identity: { simulator: 'SIM-1' },
          meta: { kind: 'simulator', platform: 'ios', dedicated: true },
          isolation: 'wallet',
        },
      },
      slots: [slot('a', 9990, 'device-ops'), slot('b', 9991, 'wallet')],
    }),
  );
  writeFileSync(
    path.join(root, 'projects', 'pack', 'project.json'),
    JSON.stringify({
      name: 'pack',
      task_dir: 'temp/tasks',
      default_domain: 'wallet',
      isolation_policies: { wallet: POLICY },
      command_env: { domains: { 'device-ops': { set: { TARGET: '{{simulator}}' } } } },
      slot_actions: {
        hello: { label: 'Hello', command: 'echo hello' },
        launch: { label: 'Launch', command: 'echo launch {{simulator}}' },
        'launch-copy': { label: 'Copy launch', command: 'echo {{SIMULATOR}}', mode: 'copy' },
        'env-target': { label: 'Env target', command: 'echo "target=$TARGET"' },
        'plain-copy': { label: 'Copy', command: 'echo plain', mode: 'copy' },
      },
      resources: {
        'ios-sim': { type: 'device', label: 'Sim', hooks: { boot: 'echo boot {{simulator}}' } },
        worker: { type: 'dev-server', label: 'Worker', hooks: { boot: 'echo up' } },
      },
    }),
  );
}

const run = (slotId: string, action: string) =>
  slotActionRun({ slotId, actionId: `slot:${action}` });

test('LV1-7: device actions are refused without a window; device-free actions still run', async (t) => {
  farm(t);
  // slot-b's domain exports nothing about the device: a device-free action runs.
  const hello = await run('slot-b', 'hello');
  assert.equal(hello.ok, true, hello.detail);
  assert.equal(hello.detail, 'hello');
  const plainCopy = await run('slot-b', 'plain-copy');
  assert.equal(plainCopy.command?.includes('echo plain'), true);
  const worker = await executeResourceControl('slot-b', 'worker', 'boot');
  assert.equal(worker.ok, true, worker.detail);

  for (const [slotId, action] of [
    ['slot-b', 'launch'], // template `{{simulator}}`
    ['slot-a', 'env-target'], // command_env domain `TARGET='{{simulator}}'`
    // slot-a's domain hands the device to EVERY command through its env, so
    // even `echo hello` there is refused: nothing proves it ignores $TARGET.
    ['slot-a', 'hello'],
  ] as const) {
    const refused = await run(slotId, action);
    assert.equal(refused.ok, false, `${slotId} ${action}`);
    assert.match(refused.detail ?? '', /^shared-resource-held-elsewhere/, `${slotId} ${action}`);
  }
  const copy = await run('slot-b', 'launch-copy');
  assert.equal(copy.ok, false);
  assert.match(copy.detail ?? '', /^shared-action-copy-refused/);
  assert.equal(copy.command, undefined, 'a refused copy returns no command');

  const boot = await executeResourceControl('slot-b', 'ios-sim', 'boot');
  assert.equal(boot.ok, false);
  assert.match(boot.detail ?? '', /^shared-resource-held-elsewhere/);
});

test('LV1-7: the slot holding the ready window may drive it; the other slot may not', async (t) => {
  farm(t);
  const fx = await sharedFixture(t);
  const registry = fx.open(undefined, {
    sharedDevices: {
      adapter: fx.device.adapter(),
      slotEpochFor: () => 0,
      authorityForRun: () => ({ kind: 'principal', principalId: 'p', principalGeneration: 1 }),
    },
  });
  registerRuntimeCapabilityRegistry(registry);
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);

  const launch = await run('slot-a', 'launch');
  assert.equal(launch.ok, true, launch.detail);
  assert.equal(launch.detail, 'launch SIM-1');
  const target = await run('slot-a', 'env-target');
  assert.equal(target.detail, 'target=SIM-1', 'command_env domain value reaches the device');
  assert.equal((await executeResourceControl('slot-a', 'ios-sim', 'boot')).ok, true);
  // Copy stays refused even for the holder: a pasted command has no fence.
  assert.match((await run('slot-a', 'launch-copy')).detail ?? '', /^shared-action-copy-refused/);

  const other = await run('slot-b', 'launch');
  assert.equal(other.ok, false);
  assert.match(other.detail ?? '', /^shared-resource-held-elsewhere/);
  assert.match(
    (await executeResourceControl('slot-b', 'ios-sim', 'boot')).detail ?? '',
    /^shared-resource-held-elsewhere/,
  );
});
