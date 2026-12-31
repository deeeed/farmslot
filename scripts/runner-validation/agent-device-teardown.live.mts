// Real-runtime canary for the slot's agent-device teardown: real daemons on one idle simulator,
// freed through the gateway's own releaseSlotDeviceClaims. It refuses a simulator that is booted or
// claimed, touches no other one, and leaves it shut down. The daemons hand their XCTest runner off
// when they stop, so it also proves that no xcodebuild outlives the teardown. The sibling-device guard is proven with
// real processes in packages/agent-runtime/test/agent-device-claims.test.mjs.
//
//   AGENT_DEVICE_CANARY_UDID=<idle simulator> \
//   AGENT_DEVICE_PROVIDER_ROOT=<package root with agent-device >=0.21.45> \
//     node --import tsx scripts/runner-validation/agent-device-teardown.live.mts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  daemonStopRefusal,
  type DeviceClaim,
  readDeviceClaims,
  stopDaemon,
} from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';

const run = promisify(execFile);
const providerRoot = process.env.AGENT_DEVICE_PROVIDER_ROOT;
const udid = process.env.AGENT_DEVICE_CANARY_UDID;
assert(providerRoot && udid, 'Set AGENT_DEVICE_PROVIDER_ROOT and AGENT_DEVICE_CANARY_UDID');
const cli = path.join(providerRoot, 'node_modules/agent-device/bin/agent-device.mjs');
const home = await mkdtemp(path.join(os.tmpdir(), 'agent-device-teardown-'));
// A farm of its own, so nothing here reads or writes the host's.
const SLOT = 'agent-device-canary';
const machine = os.hostname().split('.')[0]!;
for (const dir of ['projects/canary', 'pool', 'home', 'runs'])
  await mkdir(path.join(home, dir), { recursive: true });
await writeFile(
  path.join(home, 'projects/canary/project.json'),
  JSON.stringify({
    name: 'canary',
    recipe: { provider: { module: 'canary', package: 'canary', root: { env: 'CANARY_ROOT' } } },
    resources: { 'ios-sim': { type: 'device', platform: 'ios', label: 'iOS' } },
  }),
);
await writeFile(
  path.join(home, `pool/${machine}.json`),
  JSON.stringify({
    schema_version: 2,
    machine,
    host: 'localhost',
    os: 'darwin',
    platform: 'ios',
    project: 'canary',
    env: { CANARY_ROOT: providerRoot },
    slots: [{ id: SLOT, repo: home, session: SLOT, resources: { 'ios-sim': { simulator: udid } } }],
  }),
);
process.env.FARMSLOT_HOME = path.join(home, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(home, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(home, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(home, 'projects');
const { releaseSlotDeviceClaims } =
  await import('../../services/gateway/src/fleet/slot-device-claims.js');

const simctl = async (...args: string[]) => (await run('xcrun', ['simctl', ...args])).stdout.trim();
const daemons = new Set<number>();
const runners = new Set<number>();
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

interface RunnerLease {
  ownerPid: number;
  ownerStateDir?: string;
  runnerPid: number | null;
  xctestrunPath: string;
}

/** The runner agent-device last recorded for the simulator, by any client. */
async function readLease(): Promise<RunnerLease | undefined> {
  const file = path.join(os.homedir(), '.agent-device/apple-runner/leases', `${udid}.json`);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as RunnerLease;
  } catch (error) {
    // No runner was recorded, or the daemon removed the record with its runner.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The live xcodebuild that `ownerPid` recorded for the simulator. */
async function runnerOf(ownerPid: number): Promise<number> {
  const lease = await readLease();
  assert(lease?.runnerPid, 'a runner is recorded');
  assert.equal(lease.ownerPid, ownerPid, 'the canary daemon owns the runner lease');
  const { stdout } = await run('ps', ['-ww', '-p', String(lease.runnerPid), '-o', 'command=']);
  assert.match(stdout, /xcodebuild test-without-building/, 'the runner is xcodebuild');
  runners.add(lease.runnerPid);
  return lease.runnerPid;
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
  // Reading the screen starts the XCTest runner.
  await run(process.execPath, [cli, 'snapshot', ...target, '--state-dir', stateDir, '--json'], {
    timeout: 300_000,
    cwd: home,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { ...taken, runnerPid: await runnerOf(taken.pid) };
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

/**
 * Stop what the clients with a state directory under `roots` left, and shut the simulator down.
 * When any other client holds the simulator it throws first, with nothing signalled.
 */
async function cleanUp(roots: string[]) {
  const ours = (dir?: string) => roots.some((root) => dir?.startsWith(`${root}${path.sep}`));
  // Also a daemon whose `open` failed after it claimed the simulator, found by its state directory.
  let claims = await readDeviceClaims(cli);
  for (let read = 1; !claims?.every(Boolean) && read < 10; read += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    claims = await readDeviceClaims(cli);
  }
  // Without them a leftover daemon could go unseen, so its state directory is kept to find it by.
  assert(
    claims?.every(Boolean),
    `the claims cannot be read; state directories: ${roots.join(', ')}`,
  );
  const held = claims.filter((entry) => entry?.deviceId === udid);
  const foreign = held.find((entry) => !ours(entry?.stateDir));
  assert(!foreign, `another client holds the simulator: daemon ${foreign?.pid}`);
  for (const left of held) {
    if (!left) continue;
    daemons.add(left.pid);
    const refusal = await daemonStopRefusal(claims, left);
    if (refusal) log(`left running: ${refusal}`);
    else await stopDaemon(left.pid);
  }
  // Also a runner whose `snapshot` failed after it started. Its xctestrun path is unique to it.
  const pid = (await readLease())?.runnerPid;
  if (pid && alive(pid)) {
    const { stdout } = await run('ps', ['-ww', '-p', String(pid), '-o', 'command=']);
    // Read last: a client that adopted the runner has rewritten the lease.
    const lease = await readLease();
    if (lease?.runnerPid === pid && stdout.includes(lease.xctestrunPath)) {
      assert(ours(lease.ownerStateDir), `another client owns runner ${pid}`);
      runners.add(pid);
      await stopDaemon(pid);
    }
  }
  if ((await state()) !== 'Shutdown') await simctl('shutdown', udid!);
  assert.deepEqual([...daemons, ...runners].filter(alive), [], 'no canary process is left');
  assert.equal(await state(), 'Shutdown');
}

const otherClient = await mkdtemp(path.join(os.tmpdir(), 'agent-device-other-client-'));
assert.equal(await state(), 'Shutdown', 'the simulator is idle');
assert.equal(await claim(), undefined, 'the simulator is unclaimed');
try {
  const live = await open(path.join(home, 'live'));
  assert.equal(live.classification, 'live');
  log(`daemon ${live.pid} holds a live claim`);
  assert.equal(await releaseSlotDeviceClaims(SLOT, null), null);
  assert(!alive(live.pid), 'the live owner was stopped');
  assert(!alive(live.runnerPid), 'its detached xcodebuild was stopped');
  assert.equal(await claim(), undefined);
  assert.equal(await state(), 'Booted', 'the teardown leaves the simulator running');
  log('live-owner claim cleared');

  const gone = await open(path.join(home, 'gone'));
  await rm(path.join(home, 'gone'), { recursive: true });
  const orphan = await claim();
  assert.equal(orphan?.classification, 'owner-state-dir-gone');
  log(`daemon ${orphan.pid} outlived its state directory`);
  assert.equal(await releaseSlotDeviceClaims(SLOT, null), null);
  assert(!alive(orphan.pid), 'the orphaned owner was stopped');
  assert(!alive(gone.runnerPid), 'its detached xcodebuild was stopped');
  assert.equal(await claim(), undefined);
  log('deleted-state-dir claim cleared');

  const other = await open(path.join(otherClient, 'live'));
  await assert.rejects(cleanUp([home]), /another client holds the simulator/);
  assert(alive(other.pid) && alive(other.runnerPid), "the other client's processes still run");
  assert.equal(await state(), 'Booted');
  log("PASS: cleanup leaves another client's simulator alone");
} finally {
  await cleanUp([home, otherClient]);
  for (const dir of [home, otherClient]) await rm(dir, { recursive: true, force: true });
  log('cleaned up: simulator shut down, no canary process left');
}
