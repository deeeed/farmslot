// Real-runtime canary for the slot's agent-device teardown: real daemons on one idle simulator,
// freed through the gateway's own releaseSlotDeviceClaims. It refuses a simulator that is booted or
// claimed, touches no other one, and leaves it shut down. The sibling-device guard is proven with
// real processes in packages/agent-runtime/test/agent-device-claims.test.mjs.
//
//   AGENT_DEVICE_CANARY_UDID=<idle simulator> \
//   AGENT_DEVICE_PROVIDER_ROOT=<package root with agent-device >=0.21.45> \
//     node --import tsx scripts/runner-validation/agent-device-teardown.live.mts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  type DeviceClaim,
  readDeviceClaims,
} from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';

import type { SlotVars } from '../../services/gateway/src/core/config.js';

const run = promisify(execFile);
const providerRoot = process.env.AGENT_DEVICE_PROVIDER_ROOT;
const udid = process.env.AGENT_DEVICE_CANARY_UDID;
assert(providerRoot && udid, 'Set AGENT_DEVICE_PROVIDER_ROOT and AGENT_DEVICE_CANARY_UDID');
const cli = path.join(providerRoot, 'node_modules/agent-device/bin/agent-device.mjs');
const home = await mkdtemp(path.join(os.tmpdir(), 'agent-device-teardown-'));
await mkdir(path.join(home, 'projects/canary'), { recursive: true });
await writeFile(
  path.join(home, 'projects/canary/project.json'),
  JSON.stringify({
    name: 'canary',
    recipe: { provider: { module: 'canary', package: 'canary', root: { env: 'CANARY_ROOT' } } },
  }),
);
process.env.FARMSLOT_PROJECTS_DIR = path.join(home, 'projects');
const { releaseSlotDeviceClaims } =
  await import('../../services/gateway/src/fleet/slot-device-claims.js');

const simctl = async (...args: string[]) => (await run('xcrun', ['simctl', ...args])).stdout.trim();
const daemons = new Set<number>();
const startedAt = Date.now();
const log = (line: string) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${line}`);

async function state(): Promise<string | undefined> {
  const { devices } = JSON.parse(await simctl('list', 'devices', '-j')) as {
    devices: Record<string, { udid: string; state: string }[]>;
  };
  return Object.values(devices)
    .flat()
    .find((device) => device.udid === udid)?.state;
}

async function claim(): Promise<DeviceClaim | undefined> {
  const claims = await readDeviceClaims(cli);
  assert(claims?.every(Boolean), 'the claims are readable');
  return claims.find((entry) => entry?.deviceId === udid);
}

/** Open Settings from its own state directory, and return the daemon's claim. */
async function open(stateDir: string) {
  const target = ['--platform', 'ios', '--udid', udid!, '--session', 'teardown-canary'];
  await run(
    process.execPath,
    [cli, 'open', 'com.apple.Preferences', ...target, '--state-dir', stateDir, '--json'],
    { timeout: 120_000, cwd: home },
  );
  const taken = await claim();
  assert.equal(taken?.stateDir, stateDir, 'the canary daemon claimed the simulator');
  daemons.add(taken.pid);
  return taken;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

const slot = {
  slotId: 'agent-device-canary',
  projectName: 'canary',
  platform: 'ios',
  host: 'localhost',
  machine: os.hostname(),
  remoteRepo: home,
  resourceVars: { simulator: udid },
  machineEnv: { CANARY_ROOT: providerRoot },
} as SlotVars;

assert.equal(await state(), 'Shutdown', 'the simulator is idle');
assert.equal(await claim(), undefined, 'the simulator is unclaimed');
try {
  const live = await open(path.join(home, 'live'));
  assert.equal(live.classification, 'live');
  log(`daemon ${live.pid} holds a live claim`);
  assert.equal(await releaseSlotDeviceClaims(slot), null);
  assert(!alive(live.pid), 'the live owner was stopped');
  assert.equal(await claim(), undefined);
  assert.equal(await state(), 'Booted', 'the teardown leaves the simulator running');
  log('live-owner claim cleared');

  await open(path.join(home, 'gone'));
  await rm(path.join(home, 'gone'), { recursive: true });
  const orphan = await claim();
  assert.equal(orphan?.classification, 'owner-state-dir-gone');
  log(`daemon ${orphan.pid} outlived its state directory`);
  assert.equal(await releaseSlotDeviceClaims(slot), null);
  assert(!alive(orphan.pid), 'the orphaned owner was stopped');
  assert.equal(await claim(), undefined);
  log('PASS: deleted-state-dir claim cleared');
} finally {
  for (const pid of daemons) if (alive(pid)) process.kill(pid, 'SIGTERM');
  for (let wait = 0; wait < 100 && [...daemons].some(alive); wait += 1)
    await new Promise((resolve) => setTimeout(resolve, 100));
  if ((await state()) !== 'Shutdown') await simctl('shutdown', udid);
  await rm(home, { recursive: true, force: true });
  assert.deepEqual([...daemons].filter(alive), [], 'no canary daemon is left');
  assert.equal(await state(), 'Shutdown');
  log('cleaned up: simulator shut down, no canary daemon left');
}
