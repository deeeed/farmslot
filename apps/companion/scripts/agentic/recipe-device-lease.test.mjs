import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { daemonToStop, parseProcessTable, simulatorRunnerPids } from './recipe-device-lease.mjs';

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

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-lease-'));
  const stateDir = path.join(root, 'agent-device');
  fs.mkdirSync(stateDir);
  const simulator = `SIM-${process.pid}-${Date.now()}`;
  const spawned = [];
  t.after(() => {
    for (const pid of spawned) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    TMPDIR: root,
    AGENT_DEVICE_STATE_DIR: stateDir,
    IOS_SIMULATOR: simulator,
    FARMSLOT_SLOT_ID: '',
    METRO_PORT: '41234',
    GATEWAY_PORT: '41235',
  };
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
  return { root, stateDir, simulator, env, daemon, runner, detached, spawned };
}

test('lease selection matches only this simulator runner and a daemon the run started', () => {
  const table = parseProcessTable(
    [
      '  101     1 /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=SIM-A',
      '  102     1 /usr/bin/xcodebuild test -scheme AgentDeviceRunner -destination platform=iOS Simulator,id=SIM-B',
      '  103     1 /usr/bin/xcodebuild build -scheme Other id=SIM-A',
      '  200     1 node /opt/agent-device/dist/src/daemon.js',
      '  300     1 node unrelated.js',
    ].join('\n'),
  );
  assert.deepEqual(simulatorRunnerPids(table, 'SIM-A'), [101]);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, 200), 200);
  // A daemon that predates the run may serve other sessions: it is left alone.
  assert.equal(daemonToStop(table, { daemonPidBefore: 200 }, 200), null);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, 300), null);
  assert.equal(daemonToStop(table, { daemonPidBefore: null }, null), null);
});

test('an interrupted simulator recipe stops the daemon and runner it started', async (t) => {
  const box = sandbox(t);
  const recipe = path.join(box.root, 'recipe.mjs');
  fs.writeFileSync(
    recipe,
    `#!${process.execPath}
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const start = (...tags) => { const c = spawn(process.execPath, ['-e', '${idle}', ...tags], { detached: true, stdio: 'ignore' }); c.unref(); return c.pid; };
const daemon = start('agent-device', 'daemon');
writeFileSync(process.env.AGENT_DEVICE_STATE_DIR + '/daemon.json', JSON.stringify({ pid: daemon }));
const runner = start('xcodebuild', 'AgentDeviceRunner', 'id=' + process.env.IOS_SIMULATOR);
console.log(JSON.stringify({ daemon, runner }));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const run = spawn('bash', [wrapper, 'run', 'pair-via-deeplink'], {
    env: { ...box.env, COMPANION_ADAPTER_RN_BIN: recipe },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => run.exitCode === null && run.kill('SIGKILL'));
  let stderr = '';
  run.stderr.on('data', (chunk) => (stderr += chunk));
  const started = await new Promise((resolve) =>
    run.stdout.once('data', (chunk) => resolve(JSON.parse(String(chunk)))),
  );
  box.spawned.push(started.daemon, started.runner);
  const lease = path.join(box.root, `farmslot-recipe-lease-${box.simulator}.json`);
  assert.ok(fs.existsSync(lease), stderr);
  assert.ok(alive(started.daemon) && alive(started.runner));

  run.kill('SIGTERM');
  const code = await new Promise((resolve) => run.once('exit', (status) => resolve(status)));
  assert.notEqual(code, 0);
  assert.equal(alive(started.daemon), false, stderr);
  assert.equal(alive(started.runner), false, stderr);
  assert.equal(fs.existsSync(lease), false);
});

test('preflight recovers the lease a killed earlier run left on the simulator', (t) => {
  const box = sandbox(t);
  const daemon = box.daemon();
  const runner = box.runner();
  const otherSimulator = box.detached('xcodebuild', 'AgentDeviceRunner', 'id=SIM-OTHER');
  const dead = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  fs.writeFileSync(
    path.join(box.root, `farmslot-recipe-lease-${box.simulator}.json`),
    JSON.stringify({ recipePid: dead, daemonPidBefore: null }),
  );
  const result = JSON.parse(
    execFileSync(process.execPath, [leaseScript, 'begin', String(process.pid)], {
      env: box.env,
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(result.recovered.sort(), [daemon, runner].sort());
  assert.equal(alive(daemon), false);
  assert.equal(alive(runner), false);
  assert.equal(alive(otherSimulator), true);
});
