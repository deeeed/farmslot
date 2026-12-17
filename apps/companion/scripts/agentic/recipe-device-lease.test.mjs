import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveAgentDeviceStateDir } from '@farmslot/adapter-rn';

import {
  daemonToStop,
  ownedByLease,
  ownedRunnerPids,
  parseProcessTable,
  simulatorRunnerPids,
} from './recipe-device-lease.mjs';

const wrapper = fileURLToPath(new URL('./run-recipe.sh', import.meta.url));
const leaseScript = fileURLToPath(new URL('./recipe-device-lease.mjs', import.meta.url));
const idle = 'setInterval(() => {}, 1000)';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A substitute agent-device daemon: records itself in its state dir and starts its XCTest runner
// substitute as a child, so the runner's parent is the daemon as with the real one.
const DAEMON = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [stateDir, simulator, out] = process.argv.slice(4);
const runner = spawn(process.execPath, ['-e', '${idle}', 'xcodebuild', 'AgentDeviceRunner', 'id=' + simulator], { stdio: 'ignore' });
writeFileSync(stateDir + '/daemon.json', JSON.stringify({ pid: process.pid }));
writeFileSync(out, JSON.stringify({ daemon: process.pid, runner: runner.pid }));
setInterval(() => {}, 1000);
`;

/** Start a substitute daemon detached (not a child of the caller) and wait for its pids. */
function startDaemonCommand(daemonFile, stateDir, simulator, out) {
  return `"$0" "${daemonFile}" agent-device daemon "${stateDir}" "${simulator}" "${out}" >/dev/null 2>&1 &`;
}

/** A clean host; `explicitStateDir` sets FARMSLOT_AGENT_DEVICE_STATE_DIR, else the default. */
function sandbox(t, { explicitStateDir = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-lease-'));
  const simulator = `SIM-${process.pid}-${Date.now()}`;
  const spawned = [];
  t.after(() => {
    for (const pid of spawned) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    TMPDIR: root,
    IOS_SIMULATOR: simulator,
    PLATFORM: 'ios',
    FARMSLOT_SLOT_ID: '',
    METRO_PORT: '41234',
    GATEWAY_PORT: '41235',
  };
  delete env.FARMSLOT_AGENT_DEVICE_STATE_DIR;
  if (explicitStateDir) env.FARMSLOT_AGENT_DEVICE_STATE_DIR = path.join(root, 'explicit-state');
  // The default dir sits under the child's tmpdir: the sandbox root.
  const stateDir = explicitStateDir
    ? resolveAgentDeviceStateDir(simulator, env)
    : path.join(root, 'farmslot-agent-device', simulator);
  fs.mkdirSync(stateDir, { recursive: true });
  const daemonFile = path.join(root, 'daemon.mjs');
  fs.writeFileSync(daemonFile, DAEMON);
  let started = 0;
  /** A daemon with its runner child, in `dir` (default: this host's state dir). */
  const daemon = (dir = stateDir) => {
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(root, `daemon-${(started += 1)}.json`);
    execFileSync('bash', [
      '-c',
      startDaemonCommand(daemonFile, dir, simulator, out),
      process.execPath,
    ]);
    const deadline = Date.now() + 4000;
    while (!fs.existsSync(out) && Date.now() < deadline)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    const pids = JSON.parse(fs.readFileSync(out, 'utf8'));
    spawned.push(pids.daemon, pids.runner);
    return pids;
  };
  const lease = path.join(root, `farmslot-recipe-lease-${simulator}.json`);
  return { root, simulator, env, stateDir, spawned, daemon, daemonFile, lease };
}

/** The wrapper around a substitute recipe that starts a daemon (with its runner), then waits. */
function startRecipe(t, box, args) {
  const recipe = path.join(box.root, 'recipe.mjs');
  fs.writeFileSync(
    recipe,
    `#!${process.execPath}
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const dry = process.argv.includes('--dry-run');
const leased = existsSync(process.env.STAND_IN_LEASE);
let pids = {};
if (!dry) {
  execFileSync('bash', ['-c', ${JSON.stringify(startDaemonCommand(box.daemonFile, box.stateDir, box.simulator, path.join(box.root, 'recipe-daemon.json')))}, process.execPath]);
  while (!existsSync(${JSON.stringify(path.join(box.root, 'recipe-daemon.json'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  pids = JSON.parse(readFileSync(${JSON.stringify(path.join(box.root, 'recipe-daemon.json'))}, 'utf8'));
}
console.log(JSON.stringify({ ...pids, leased, args: process.argv.slice(2) }));
if (!dry) setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const run = spawn('bash', [wrapper, ...args], {
    env: {
      ...box.env,
      COMPANION_ADAPTER_RN_BIN: recipe,
      STAND_IN_STATE_DIR: box.stateDir,
      STAND_IN_LEASE: box.lease,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => run.exitCode === null && run.kill('SIGKILL'));
  let stderr = '';
  run.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => run.once('exit', (code) => resolve(code)));
  // An early exit or spawn error rejects at once instead of hanging the test.
  const started = new Promise((resolve, reject) => {
    run.stdout.once('data', (chunk) => resolve(JSON.parse(String(chunk))));
    exited.then((code) => reject(new Error(`recipe exited ${code} first: ${stderr}`)));
    run.once('error', reject);
  });
  return { run, started, exited, stderr: () => stderr };
}

const runner = (pid, ppid, simulator = 'SIM-A') =>
  `${pid} ${ppid} /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=${simulator}`;

test('only runners descended from the lease daemon or recipe are owned', () => {
  const table = parseProcessTable(
    [
      '  200     1 node /opt/agent-device/dist/src/daemon.js',
      '  210     1 node /opt/agent-device/dist/src/daemon.js',
      '  300     1 bash run-recipe.sh run x',
      runner(101, 200),
      runner(102, 210),
      runner(103, 200, 'SIM-B'),
      '  301   300 node recipe.mjs',
      runner(104, 301),
      runner(105, 1),
      '  106   200 /usr/bin/xcodebuild build -scheme Other id=SIM-A',
    ].join('\n'),
  );
  assert.deepEqual(simulatorRunnerPids(table, 'SIM-A'), [101, 102, 104, 105]);
  // 102 runs under another daemon; 105 is an orphan whose ownership cannot be proven.
  assert.deepEqual(ownedRunnerPids(table, 'SIM-A', [200, 300]), [101, 104]);
  const lease = { recipePid: 300, stateDir: '/state', daemonPidBefore: null };
  assert.deepEqual(ownedByLease(table, 'SIM-A', lease, 200), [200, 101, 104]);
  // A daemon that predates the run may serve other sessions: it and its runners stay.
  assert.deepEqual(ownedByLease(table, 'SIM-A', { ...lease, daemonPidBefore: 200 }, 200), [104]);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, 300), null);
  // A legacy lease that recorded no state dir proves no ownership: nothing is signaled.
  assert.deepEqual(
    ownedByLease(table, 'SIM-A', { recipePid: 300, daemonPidBefore: null }, 200),
    [],
  );
});

test('the lease uses the recipe runner state dir, explicit or under tmpdir', () => {
  const explicit = { FARMSLOT_AGENT_DEVICE_STATE_DIR: '/state/dir' };
  assert.equal(resolveAgentDeviceStateDir('SIM 1/a', explicit), '/state/dir');
  assert.equal(
    resolveAgentDeviceStateDir('SIM 1/a', {}),
    path.join(os.tmpdir(), 'farmslot-agent-device', 'SIM-1-a'),
  );
});

test('an interrupted run stops its own daemon and runner, never a concurrent one', async (t) => {
  const box = sandbox(t);
  const concurrent = box.daemon(path.join(box.root, 'other-invocation'));
  const recipe = startRecipe(t, box, ['run', 'pair-via-deeplink']);
  const started = await recipe.started;
  box.spawned.push(started.daemon, started.runner);
  assert.equal(started.leased, true, recipe.stderr());
  assert.equal(JSON.parse(fs.readFileSync(box.lease, 'utf8')).stateDir, box.stateDir);

  recipe.run.kill('SIGTERM');
  assert.notEqual(await recipe.exited, 0);
  assert.equal(alive(started.daemon), false, recipe.stderr());
  assert.equal(alive(started.runner), false, recipe.stderr());
  assert.ok(alive(concurrent.daemon) && alive(concurrent.runner));
  assert.equal(fs.existsSync(box.lease), false);
});

test('a dry run takes no lease and leaves the simulator daemon and runner alone', async (t) => {
  const box = sandbox(t);
  const existing = box.daemon();
  const recipe = startRecipe(t, box, ['run', 'pair-via-deeplink', '--dry-run']);
  const started = await recipe.started;

  assert.equal(await recipe.exited, 0);
  assert.deepEqual(started.args, ['run', 'pair-via-deeplink', '--dry-run']);
  assert.equal(started.leased, false);
  assert.equal(fs.existsSync(box.lease), false);
  assert.ok(alive(existing.daemon) && alive(existing.runner));
});

const deadPid = () =>
  Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
const begin = (box) =>
  execFileSync(process.execPath, [leaseScript, 'begin', String(process.pid)], {
    env: box.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

test('recovery reads the killed run lease state dir, even under a new state dir', (t) => {
  const box = sandbox(t, { explicitStateDir: true });
  const previousDir = path.join(box.root, 'previous-run-state');
  const previous = box.daemon(previousDir);
  const concurrent = box.daemon(path.join(box.root, 'other-invocation'));
  fs.writeFileSync(
    box.lease,
    JSON.stringify({ recipePid: deadPid(), stateDir: previousDir, daemonPidBefore: null }),
  );

  const result = JSON.parse(begin(box));
  assert.deepEqual(result.recovered.sort(), [previous.daemon, previous.runner].sort());
  assert.equal(alive(previous.daemon), false);
  assert.equal(alive(previous.runner), false);
  assert.ok(alive(concurrent.daemon) && alive(concurrent.runner));
  // This test process now holds the lease and is alive: a second recipe must not take it.
  assert.throws(() => begin(box), /is leased by running recipe/u);
});

test('a legacy lease without an ownership record leaves every process running', (t) => {
  const box = sandbox(t, { explicitStateDir: true });
  const existing = box.daemon();
  fs.writeFileSync(box.lease, JSON.stringify({ recipePid: deadPid(), daemonPidBefore: null }));

  assert.deepEqual(JSON.parse(begin(box)).recovered, []);
  assert.ok(alive(existing.daemon) && alive(existing.runner));
});
