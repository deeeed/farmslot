import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createCaptureHelperVideoRecorder } from '../src/recording/capture-helper.js';
import {
  inspectCaptureLockOnBusy,
  parseCaptureLockMarker,
  parsePsEtimeMs,
  preflightCaptureHelper,
} from '../src/recording/capture-helper-preflight.js';

async function spawnBrokerFixture(
  t: test.TestContext,
  socketPath: string,
  options: {
    startedAtUnixSeconds?: number;
    activeSessionCount?: number;
    stallHello?: boolean;
  },
): Promise<{ pid: number; kill: () => void }> {
  const readyFile = `${socketPath}.ready`;
  const script = `
const fs = require('node:fs');
const net = require('node:net');
const socketPath = process.argv[1];
const readyFile = process.argv[2];
const opts = JSON.parse(process.argv[3]);
const server = net.createServer((conn) => {
  if (opts.stallHello) return;
  const payload = Buffer.from(JSON.stringify({
    protocolVersion: 1,
    brokerVersion: '0.4.2',
    brokerPid: process.pid,
    ...(opts.startedAtUnixSeconds !== undefined ? { brokerStartedAtUnixSeconds: opts.startedAtUnixSeconds } : {}),
    ...(opts.activeSessionCount !== undefined ? { activeSessionCount: opts.activeSessionCount } : {}),
  }), 'utf8');
  const frame = Buffer.alloc(5 + payload.length);
  frame[0] = 0x13;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  conn.write(frame);
});
server.listen(socketPath, () => {
  fs.writeFileSync(readyFile, String(process.pid));
});
const shutdown = () => {
  server.close(() => {
    try { fs.unlinkSync(socketPath); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 100);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;
  const child = spawn(
    process.execPath,
    ['-e', script, socketPath, readyFile, JSON.stringify(options)],
    {
      stdio: 'ignore',
    },
  );
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  t.after(kill);
  const deadline = Date.now() + 3_000;
  while (!existsSync(readyFile)) {
    if (Date.now() > deadline) throw new Error('Broker fixture did not start listening in time.');
    await delay(20);
  }
  return { pid: child.pid!, kill };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('parses broker/direct lock markers and POSIX ps etime durations', () => {
  const broker = parseCaptureLockMarker(
    'broker pid=4242 started=1700000100 socket=/tmp/capture-helper-501.sock\n',
  );
  assert.deepEqual(broker, {
    kind: 'broker',
    pid: 4242,
    startedAtMs: 1_700_000_100_000,
    socketPath: '/tmp/capture-helper-501.sock',
  });

  const direct = parseCaptureLockMarker('direct pid=9001 command=stream started=1700000200\n');
  assert.deepEqual(direct, {
    kind: 'direct',
    pid: 9001,
    command: 'stream',
    startedAtMs: 1_700_000_200_000,
  });

  assert.equal(parsePsEtimeMs('05:30'), 330_000);
  assert.equal(parsePsEtimeMs('02:01:05'), ((2 * 60 + 1) * 60 + 5) * 1000);
  assert.equal(parsePsEtimeMs('1-03:00:00'), 27 * 3600 * 1000);
});

test('healthy fresh broker socket passes preflight without restarting', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-ok-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const nowSec = Math.floor(Date.now() / 1000);
  const broker = await spawnBrokerFixture(t, socketPath, {
    startedAtUnixSeconds: nowSec,
    activeSessionCount: 0,
  });
  await writeFile(lockPath, `broker pid=${broker.pid} started=${nowSec} socket=${socketPath}\n`);

  const result = await preflightCaptureHelper({
    lockPath,
    socketPath,
    maxDaemonAgeMs: 60_000,
    probeTimeoutMs: 1_000,
  });
  assert.deepEqual(result, { ok: true, state: 'healthy' });
  assert.equal(isPidAlive(broker.pid), true, 'fresh healthy broker must stay running');
});

test('dead daemon with orphaned socket leaves recovery to native flock and preserves lock inode', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-dead-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');

  const orphan = spawn(
    process.execPath,
    [
      '-e',
      `const net=require('node:net'),fs=require('node:fs');const s=net.createServer();s.listen(process.argv[1],()=>fs.writeFileSync(process.argv[2],'ok'));setInterval(()=>{},1000);`,
      socketPath,
      `${socketPath}.up`,
    ],
    { stdio: 'ignore' },
  );
  t.after(() => {
    if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill('SIGKILL');
  });
  const upDeadline = Date.now() + 2_000;
  while (!existsSync(`${socketPath}.up`)) {
    if (Date.now() > upDeadline) throw new Error('orphan socket fixture did not bind');
    await delay(15);
  }
  orphan.kill('SIGKILL');
  await new Promise((resolve) => orphan.once('exit', resolve));
  assert.equal(existsSync(socketPath), true, 'SIGKILL leaves orphaned Unix socket on disk');

  await writeFile(lockPath, `broker pid=${orphan.pid ?? 999_999_123} socket=${socketPath}\n`);
  const beforeLock = await stat(lockPath);

  const result = await preflightCaptureHelper({ lockPath, socketPath, probeTimeoutMs: 1_000 });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.state, 'clean');
  assert.equal(existsSync(socketPath), true, 'preflight does not unlink sockets outside flock');
  const afterLock = await stat(lockPath);
  assert.equal(afterLock.ino, beforeLock.ino, 'lock file inode must never be unlinked');
});

test('healthy long-lived idle broker daemon returns ok with age warning and does not block', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-idle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const oldSec = Math.floor((Date.now() - 5 * 3600_000) / 1000);
  const broker = await spawnBrokerFixture(t, socketPath, {
    startedAtUnixSeconds: oldSec,
    activeSessionCount: 0,
  });
  await writeFile(lockPath, `broker pid=${broker.pid} started=${oldSec} socket=${socketPath}\n`);

  const result = await preflightCaptureHelper({
    lockPath,
    socketPath,
    maxDaemonAgeMs: 4 * 60 * 60_000,
    probeTimeoutMs: 1_000,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.equal(result.state, 'healthy');
    assert.match(result.warning ?? '', /0 active session/);
    assert.match(result.warning ?? '', /advisory threshold 4h/);
  }
  assert.equal(isPidAlive(broker.pid), true, 'preflight must never SIGTERM a live broker');
});

test('configured CAPTURE_HELPER_SOCKET is authoritative over a foreign marker socket', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-auth-sock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const foreignSocket = path.join(dir, 'foreign-a.sock');
  const configuredSocket = path.join(dir, 'configured-b.sock');
  const oldSec = Math.floor((Date.now() - 5 * 3600_000) / 1000);
  const foreignBroker = await spawnBrokerFixture(t, foreignSocket, {
    startedAtUnixSeconds: oldSec,
    activeSessionCount: 0,
  });
  await writeFile(
    lockPath,
    `broker pid=${foreignBroker.pid} started=${oldSec} socket=${foreignSocket}\n`,
  );

  const result = await preflightCaptureHelper({
    lockPath,
    maxDaemonAgeMs: 60 * 60_000,
    probeTimeoutMs: 500,
    env: { ...process.env, CAPTURE_HELPER_SOCKET: configuredSocket },
  });
  assert.deepEqual(result, { ok: true, state: 'clean' });
  assert.equal(isPidAlive(foreignBroker.pid), true, 'foreign broker on socket A must stay alive');
  assert.equal(existsSync(foreignSocket), true, 'foreign socket A must not be unlinked');
});

test('healthy long-lived broker with active foreign session stays alive and returns ok with warning', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-busy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const oldSec = Math.floor((Date.now() - 5 * 3600_000) / 1000);
  const broker = await spawnBrokerFixture(t, socketPath, {
    startedAtUnixSeconds: oldSec,
    activeSessionCount: 1,
  });
  await writeFile(lockPath, `broker pid=${broker.pid} started=${oldSec} socket=${socketPath}\n`);

  const result = await preflightCaptureHelper({
    lockPath,
    socketPath,
    maxDaemonAgeMs: 4 * 60 * 60_000,
    probeTimeoutMs: 1_000,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.state, 'healthy');
    assert.match(result.warning ?? '', /1 active session/);
  }
  assert.equal(isPidAlive(broker.pid), true, 'active foreign broker lease must stay alive');
});

test('unresponsive wedged broker socket fails fast within probeTimeoutMs instead of waiting 600s', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-hang-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const broker = await spawnBrokerFixture(t, socketPath, { stallHello: true });
  await writeFile(lockPath, `broker pid=${broker.pid} socket=${socketPath}\n`);

  const startedAt = Date.now();
  const result = await preflightCaptureHelper({
    lockPath,
    socketPath,
    probeTimeoutMs: 250,
  });
  assert.ok(Date.now() - startedAt < 2_000, 'preflight must stay bounded');
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'capture_helper_unhealthy_daemon');
    assert.match(result.message, /timed out after 250ms/);
    assert.match(result.suggestedFix, /do not stop its process/);
    assert.doesNotMatch(result.suggestedFix, /\bkill\b/);
  }
});

test('persistent direct stream lock fails doctor and start immediately instead of waiting 600s', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => {
    if (holder.exitCode === null) holder.kill('SIGKILL');
  });
  const nowSec = Math.floor(Date.now() / 1000);
  await writeFile(lockPath, `direct pid=${holder.pid} command=stream started=${nowSec}\n`);

  const recorder = createCaptureHelperVideoRecorder({
    captureHelperPath: '/nonexistent-should-not-spawn',
    captureSlotWaitMs: 60_000,
    captureSlotPollMs: 50,
    platform: 'darwin',
    preflight: { lockPath, socketPath, probeTimeoutMs: 500 },
  });

  const startedAt = Date.now();
  const doctor = await recorder.doctor!();
  assert.ok(Date.now() - startedAt < 2_000, 'doctor must fail fast on persistent stream lock');
  assert.equal(doctor.ok, false);
  assert.equal(doctor.code, 'capture_busy');
  assert.match(doctor.message, /persistent capture-helper stream/);
  assert.match(doctor.message, new RegExp(String(holder.pid)));

  await assert.rejects(
    recorder.start({
      target: { kind: 'window-id', windowId: '1' },
      outputPath: path.join(dir, 'out.mp4'),
      nodeId: 'test',
      record: 'full_run',
    }),
    /capture_busy.*persistent capture-helper stream/,
  );
  assert.equal(isPidAlive(holder.pid!), true, 'foreign stream process must not be killed');
});

test('fresh finite direct record lock is respected as an active foreign lease', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => {
    if (holder.exitCode === null) holder.kill('SIGKILL');
  });
  const nowSec = Math.floor(Date.now() / 1000);
  await writeFile(lockPath, `direct pid=${holder.pid} command=record started=${nowSec}\n`);

  const result = await preflightCaptureHelper({
    lockPath,
    socketPath,
    maxForeignLockAgeMs: 15 * 60_000,
  });
  assert.deepEqual(result, { ok: true, state: 'clean' });
  assert.equal(isPidAlive(holder.pid!), true);
});

test('inspectCaptureLockOnBusy does not misclassify a broker lock as a stale direct lock', async (t) => {
  if (process.platform === 'win32') return t.skip('unix sockets');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-pre-broker-busy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'ch.lock');
  const socketPath = path.join(dir, 'ch.sock');
  const oldStartedSec = Math.floor((Date.now() - 45 * 60_000) / 1000);
  await writeFile(
    lockPath,
    `broker pid=${process.pid} started=${oldStartedSec} socket=${socketPath}\n`,
  );

  const diagnostic = await inspectCaptureLockOnBusy({
    lockPath,
    socketPath,
    maxForeignLockAgeMs: 15 * 60_000,
  });
  assert.equal(diagnostic, null);
});
