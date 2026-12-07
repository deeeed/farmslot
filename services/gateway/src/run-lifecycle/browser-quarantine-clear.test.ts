import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import {
  BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME,
  BROWSER_VALIDATION_QUARANTINE_PREFIX,
} from '@farmslot/protocol/node/farm-paths';

import type { execOnSlot } from '../core/exec.js';
import { makeVars } from '../runners/test-fixtures.js';

import { clearStaleBrowserQuarantineMarkers } from './browser-quarantine-clear.js';

const execFileAsync = promisify(execFile);

const localExec: typeof execOnSlot = async (_vars, command) => {
  try {
    const result = await execFileAsync('/bin/sh', ['-c', command], {
      env: { ...process.env, FARMSLOT_NODE_BIN: process.execPath },
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    if (!(error instanceof Error) || !('stdout' in error) || !('stderr' in error)) throw error;
    return { stdout: String(error.stdout), stderr: String(error.stderr), exitCode: 1 };
  }
};

async function reserveEphemeralPort(): Promise<{ port: number; server: net.Server }> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected numeric port');
  return { port: address.port, server };
}

async function freeEphemeralPort(): Promise<number> {
  const { port, server } = await reserveEphemeralPort();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function writeQuarantineMarkers(
  quarantineRoot: string,
  port: number,
  profile: string,
  lease?: string,
): Promise<{
  portMarker: string;
  profileMarker: string;
}> {
  await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
  await chmod(quarantineRoot, 0o700);
  const portMarker = path.join(quarantineRoot, `port-${port}.json`);
  await writeFile(
    portMarker,
    `${JSON.stringify({
      schemaVersion: 1,
      port,
      profile: path.resolve(profile),
      reason: 'stale detached launch test',
      ...(lease ? { lease } : {}),
    })}\n`,
    { mode: 0o600 },
  );
  await chmod(portMarker, 0o600);
  await mkdir(profile, { recursive: true });
  const profileMarker = path.join(profile, BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME);
  await writeFile(profileMarker, 'stale detached launch test\n', { mode: 0o600 });
  return { portMarker, profileMarker };
}

test('clears stale browser quarantine markers when no live process holds the port or profile', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-clear-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-test-1',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.equal(cleared.length, 2);
  assert.equal(existsSync(portMarker), false);
  assert.equal(existsSync(profileMarker), false);
});

test('keeps browser quarantine markers while a live process listens on the CDP port', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-port-busy-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const { port, server } = await reserveEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });

  const vars = makeVars({
    slotId: 'bq-test-2',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('keeps browser quarantine markers while a live process holds the profile directory', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-profile-busy-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  const holder = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profile}`],
    { stdio: 'ignore' },
  );
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) {
      const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      holder.kill('SIGKILL');
      await exited;
    }
    await rm(tmp, { recursive: true, force: true });
  });
  assert.equal(holder.exitCode, null, 'holder process must be running');

  const vars = makeVars({
    slotId: 'bq-test-3',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('skips clearing quarantine markers when an active browser lease exists', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-lease-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-test-4',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => true,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('keeps browser quarantine markers when profile path contains spaces and a process holds it', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-spaces-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser profile with spaces');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  const holder = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profile}`],
    { stdio: 'ignore' },
  );
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) {
      const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      holder.kill('SIGKILL');
      await exited;
    }
    await rm(tmp, { recursive: true, force: true });
  });
  assert.equal(holder.exitCode, null);

  const vars = makeVars({
    slotId: 'bq-test-5',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('preserves fresh non-lease direct-launch quarantine markers within the grace window', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-fresh-direct-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-test-6',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 30_000,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('preserves fresh lease-bearing port reservation markers during in-flight browser startup', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-fresh-lease-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(
    quarantineRoot,
    port,
    profile,
    'a'.repeat(64),
  );
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-test-7',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('fails closed and keeps malformed port quarantine markers', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-malformed-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
  const portMarker = path.join(quarantineRoot, `port-${port}.json`);
  await writeFile(portMarker, '{not valid json', { mode: 0o600 });
  await mkdir(profile, { recursive: true });
  const profileMarker = path.join(profile, BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME);
  await writeFile(profileMarker, 'stale detached launch test\n', { mode: 0o600 });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-test-8',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true);
  assert.equal(existsSync(profileMarker), true);
});

test('fails closed on wrong port marker permissions, malformed lease, pending write, or busy clear lock', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-strict-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const checkKept = async (
    label: string,
    setup: (qRoot: string, port: number, profile: string) => Promise<void>,
  ) => {
    const caseDir = path.join(tmp, label);
    const quarantineRoot = path.join(caseDir, 'quarantine');
    const port = await freeEphemeralPort();
    const profile = path.join(caseDir, 'temp/recipe/runtime/browser-profile');
    const { portMarker, profileMarker } = await writeQuarantineMarkers(
      quarantineRoot,
      port,
      profile,
    );
    await setup(quarantineRoot, port, profile);
    const vars = makeVars({
      slotId: `bq-strict-${label}`,
      remoteRepo: caseDir,
      repo: caseDir,
      resourceVars: { cdp_port: String(port) },
    });
    const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
      runtimeDir: 'temp/recipe/runtime',
      quarantineRoot,
      freshMarkerGraceMs: 0,
      exec: localExec,
      hasActiveLease: async () => false,
    });
    assert.deepEqual(cleared, [], `${label}: must fail closed`);
    assert.equal(existsSync(portMarker), true, `${label}: port marker kept`);
    assert.equal(existsSync(profileMarker), true, `${label}: profile marker kept`);
  };

  await checkKept('bad-mode', async (qRoot, port) => {
    await chmod(path.join(qRoot, `port-${port}.json`), 0o644);
  });

  await checkKept('malformed-lease', async (qRoot, port, profile) => {
    const portMarker = path.join(qRoot, `port-${port}.json`);
    await writeFile(
      portMarker,
      `${JSON.stringify({ schemaVersion: 1, port, profile: path.resolve(profile), lease: 'not-hex' })}\n`,
      { mode: 0o600 },
    );
    await chmod(portMarker, 0o600);
  });

  await checkKept('pending-reservation', async (qRoot, port) => {
    await writeFile(path.join(qRoot, `.port-${port}.999.abcd.pending`), '{}\n', { mode: 0o600 });
  });

  await checkKept('clear-lock-busy', async (qRoot, port) => {
    await writeFile(
      path.join(qRoot, `.port-${port}.clear.lock`),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n',
      { mode: 0o600 },
    );
  });
});

test('reclaims a stale clear lock owned by a dead pid and removes the lock after clearing', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-dead-lock-'));
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const profile = path.join(tmp, 'temp/recipe/runtime/browser-profile');
  const { portMarker, profileMarker } = await writeQuarantineMarkers(quarantineRoot, port, profile);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const ephemeral = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise<void>((resolve) => ephemeral.once('exit', () => resolve()));
  assert.ok(ephemeral.pid, 'ephemeral process must have had a pid');

  const lockPath = path.join(quarantineRoot, `.port-${port}.clear.lock`);
  await writeFile(lockPath, JSON.stringify({ pid: ephemeral.pid, createdAt: Date.now() }) + '\n', {
    mode: 0o600,
  });

  const vars = makeVars({
    slotId: 'bq-dead-lock',
    remoteRepo: tmp,
    repo: tmp,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.equal(cleared.length, 2);
  assert.equal(existsSync(portMarker), false);
  assert.equal(existsSync(profileMarker), false);
  assert.equal(existsSync(lockPath), false, 'clear lock must be removed on exit');
});

test('never removes profile markers reachable only through a symlink outside the owning slot', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-bq-boundary-'));
  const slotDir = path.join(tmp, 'slot-a');
  const otherSlotDir = path.join(tmp, 'slot-b');
  const quarantineRoot = path.join(tmp, 'quarantine');
  const port = await freeEphemeralPort();
  const foreignProfile = path.join(otherSlotDir, 'temp/recipe/runtime/browser-profile');
  const slotRuntime = path.join(slotDir, 'temp/recipe/runtime');
  await mkdir(slotRuntime, { recursive: true });
  await mkdir(foreignProfile, { recursive: true });
  await symlink(foreignProfile, path.join(slotRuntime, 'browser-profile'));
  const { portMarker, profileMarker } = await writeQuarantineMarkers(
    quarantineRoot,
    port,
    foreignProfile,
  );
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const vars = makeVars({
    slotId: 'bq-boundary-slot-a',
    remoteRepo: slotDir,
    repo: slotDir,
    resourceVars: { cdp_port: String(port) },
  });
  const cleared = await clearStaleBrowserQuarantineMarkers(vars, {
    runtimeDir: 'temp/recipe/runtime',
    quarantineRoot,
    freshMarkerGraceMs: 0,
    exec: localExec,
    hasActiveLease: async () => false,
  });

  assert.deepEqual(cleared, []);
  assert.equal(existsSync(portMarker), true, 'foreign-profile port marker must be kept');
  assert.equal(
    existsSync(profileMarker),
    true,
    'foreign slot profile marker must never be deleted',
  );
});

test('pins browser quarantine marker constants to adapter-web chrome-args literals', async () => {
  const chromeArgsPath = path.resolve(
    import.meta.dirname,
    '../../../../packages/adapter-web/src/chrome-args.cjs',
  );
  const source = await readFile(chromeArgsPath, 'utf8');
  assert.ok(
    source.includes(`'${BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME}'`),
    `chrome-args.cjs must declare ${BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME}`,
  );
  assert.ok(
    source.includes(BROWSER_VALIDATION_QUARANTINE_PREFIX),
    `chrome-args.cjs must use ${BROWSER_VALIDATION_QUARANTINE_PREFIX}`,
  );
});
