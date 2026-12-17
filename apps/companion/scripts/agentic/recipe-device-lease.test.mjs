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
  parseProcessTable,
  runnersToStop,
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
  // Stand-ins whose command lines carry what the real daemon and XCTest runner carry. They are
  // started through a shell that exits, so like the real ones they are not this test's children.
  const detached = (...tags) => {
    const pid = Number(
      execFileSync(
        'bash',
        ['-c', '"$0" -e "$1" "${@:2}" >/dev/null 2>&1 & echo $!', process.execPath, idle, ...tags],
        { encoding: 'utf8' },
      ),
    );
    spawned.push(pid);
    return pid;
  };
  const daemon = () => {
    const pid = detached('agent-device', 'daemon');
    fs.writeFileSync(path.join(stateDir, 'daemon.json'), JSON.stringify({ pid }));
    return pid;
  };
  const runner = () => detached('xcodebuild', 'AgentDeviceRunner', `id=${simulator}`);
  const lease = path.join(root, `farmslot-recipe-lease-${simulator}.json`);
  return { root, simulator, env, stateDir, spawned, detached, daemon, runner, lease };
}

/** The wrapper around a stand-in recipe that starts a daemon and runner, then waits. */
function startRecipe(t, box, args) {
  const recipe = path.join(box.root, 'recipe.mjs');
  fs.writeFileSync(
    recipe,
    `#!${process.execPath}
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const start = (...tags) => { const c = spawn(process.execPath, ['-e', '${idle}', ...tags], { detached: true, stdio: 'ignore' }); c.unref(); return c.pid; };
const dry = process.argv.includes('--dry-run');
const daemon = dry ? null : start('agent-device', 'daemon');
if (daemon) writeFileSync(process.env.STAND_IN_STATE_DIR + '/daemon.json', JSON.stringify({ pid: daemon }));
const runner = dry ? null : start('xcodebuild', 'AgentDeviceRunner', 'id=' + process.env.IOS_SIMULATOR);
const leased = existsSync(process.env.STAND_IN_LEASE);
console.log(JSON.stringify({ daemon, runner, leased, args: process.argv.slice(2) }));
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

test('lease selection matches only this simulator, run-started runners and daemon', () => {
  const table = parseProcessTable(
    [
      '  101     1 /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=SIM-A',
      '  102     1 /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=SIM-B',
      '  103     1 /usr/bin/xcodebuild build -scheme Other id=SIM-A',
      '  104     1 /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=SIM-A',
      '  200     1 node /opt/agent-device/dist/src/daemon.js',
      '  300     1 node unrelated.js',
    ].join('\n'),
  );
  assert.deepEqual(simulatorRunnerPids(table, 'SIM-A'), [101, 104]);
  assert.deepEqual(runnersToStop(table, 'SIM-A', { runnerPidsBefore: [101] }), [104]);
  // A lease written before runners were recorded stops every runner on the simulator.
  assert.deepEqual(runnersToStop(table, 'SIM-A', {}), [101, 104]);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, 200), 200);
  // A daemon that predates the run may serve other sessions: it is left alone.
  assert.equal(daemonToStop(table, { daemonPidBefore: 200 }, 200), null);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, 300), null);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, null), null);
});

test('the lease uses the recipe runner state dir, explicit or under tmpdir', () => {
  const explicit = { FARMSLOT_AGENT_DEVICE_STATE_DIR: '/state/dir' };
  assert.equal(resolveAgentDeviceStateDir('SIM 1/a', explicit), '/state/dir');
  assert.equal(
    resolveAgentDeviceStateDir('SIM 1/a', {}),
    path.join(os.tmpdir(), 'farmslot-agent-device', 'SIM-1-a'),
  );
});

test('an interrupted run stops the daemon and runner it started, not a runner already there', async (t) => {
  const box = sandbox(t);
  const earlier = box.runner();
  const recipe = startRecipe(t, box, ['run', 'pair-via-deeplink']);
  const started = await recipe.started;
  box.spawned.push(started.daemon, started.runner);
  assert.equal(started.leased, true, recipe.stderr());
  assert.deepEqual(JSON.parse(fs.readFileSync(box.lease, 'utf8')).runnerPidsBefore, [earlier]);

  recipe.run.kill('SIGTERM');
  assert.notEqual(await recipe.exited, 0);
  assert.equal(alive(started.daemon), false, recipe.stderr());
  assert.equal(alive(started.runner), false, recipe.stderr());
  assert.equal(alive(earlier), true);
  assert.equal(fs.existsSync(box.lease), false);
});

test('a dry run takes no lease and leaves the simulator daemon and runner alone', async (t) => {
  const box = sandbox(t);
  const daemon = box.daemon();
  const runner = box.runner();
  const recipe = startRecipe(t, box, ['run', 'pair-via-deeplink', '--dry-run']);
  const started = await recipe.started;

  assert.equal(await recipe.exited, 0);
  assert.deepEqual(started.args, ['run', 'pair-via-deeplink', '--dry-run']);
  assert.equal(started.leased, false);
  assert.equal(fs.existsSync(box.lease), false);
  assert.ok(alive(daemon) && alive(runner));
});

test('preflight recovers a killed run lease and refuses one whose recipe still runs', (t) => {
  const box = sandbox(t, { explicitStateDir: true });
  const daemon = box.daemon();
  const runner = box.runner();
  const otherSimulator = box.detached('xcodebuild', 'AgentDeviceRunner', 'id=SIM-OTHER');
  const dead = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  fs.writeFileSync(box.lease, JSON.stringify({ recipePid: dead, daemonPidBefore: null }));
  const begin = () =>
    execFileSync(process.execPath, [leaseScript, 'begin', String(process.pid)], {
      env: box.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  const result = JSON.parse(begin());
  assert.deepEqual(result.recovered.sort(), [daemon, runner].sort());
  assert.equal(alive(daemon), false);
  assert.equal(alive(runner), false);
  assert.equal(alive(otherSimulator), true);
  // This test process now holds the lease and is alive: a second recipe must not take it.
  assert.throws(begin, /is leased by running recipe/u);
});
