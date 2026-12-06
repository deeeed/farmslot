import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';

import { buildPrepareWindowGroupReapCommand } from './prepare-window-reap.js';

/** True when at least one non-zombie member of `pgid` is still running. */
function hasLiveGroupMember(pgid: number): boolean {
  const result = spawnSync('ps', ['-A', '-o', 'pgid=', '-o', 'stat='], {
    encoding: 'utf-8',
    timeout: 5_000,
  });
  if (result.status !== 0) return false;
  return result.stdout.split('\n').some((line) => {
    const [group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && Boolean(stat) && !stat.startsWith('Z');
  });
}

function forceKillGroup(pgid: number | undefined): void {
  if (!pgid || pgid <= 1) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

const INVOKERS: Array<{ label: string; bin: string; args: string[] }> = [
  { label: '/bin/sh', bin: '/bin/sh', args: ['-c'] },
  { label: '/bin/dash', bin: '/bin/dash', args: ['-c'] },
  { label: '/bin/zsh -f', bin: '/bin/zsh', args: ['-f', '-c'] },
].filter((invoker) => existsSync(invoker.bin));

for (const invoker of INVOKERS) {
  test(`reaps kept-alive preflight and detached scoped service groups (${invoker.label})`, () => {
    const scope = '2c5a81bd516945679c66bae5c0e634dd';
    // Model a kept-alive preflight window leader carrying the farmslot-prepare-scope
    // sentinel alongside a separate detached service group in the same prepare scope.
    const paneGroup = spawn(
      '/bin/sh',
      [
        '-c',
        `nohup /bin/sh -c 'while :; do sleep 60; done' farmslot-prepare-scope ${scope} >/dev/null 2>&1 & exec /bin/sh -c 'while :; do sleep 86400; done'`,
      ],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
      },
    );
    const serviceGroup = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
    });
    assert.ok(paneGroup.pid && paneGroup.pid > 1);
    assert.ok(serviceGroup.pid && serviceGroup.pid > 1);
    paneGroup.unref();
    serviceGroup.unref();
    try {
      spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
      const result = spawnSync(
        invoker.bin,
        [...invoker.args, buildPrepareWindowGroupReapCommand([String(paneGroup.pid)])],
        { encoding: 'utf-8', timeout: 15_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /killed verified preflight window group/);
      assert.equal(hasLiveGroupMember(paneGroup.pid), false, 'preflight pane group must be reaped');
      assert.equal(
        hasLiveGroupMember(serviceGroup.pid),
        false,
        'detached scoped service group must also be reaped',
      );
    } finally {
      forceKillGroup(paneGroup.pid);
      forceKillGroup(serviceGroup.pid);
    }
  });
}

test('retains recovered scope to SIGKILL a detached service group that ignores SIGTERM', () => {
  const scope = '7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d';
  const paneGroup = spawn(
    '/bin/sh',
    [
      '-c',
      `nohup /bin/sh -c 'while :; do sleep 60; done' farmslot-prepare-scope ${scope} >/dev/null 2>&1 & exec /bin/sh -c 'while :; do sleep 86400; done'`,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
    },
  );
  // Detached service ignores SIGTERM so pane + sentinel exit first and SIGKILL
  // escalation must rely on the scope token captured before SIGTERM.
  const stubbornService = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000)'],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
    },
  );
  assert.ok(paneGroup.pid && paneGroup.pid > 1);
  assert.ok(stubbornService.pid && stubbornService.pid > 1);
  paneGroup.unref();
  stubbornService.unref();
  try {
    spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
    const result = spawnSync(
      '/bin/sh',
      ['-c', buildPrepareWindowGroupReapCommand([String(paneGroup.pid)], { termGraceSeconds: 1 })],
      { encoding: 'utf-8', timeout: 15_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /killed verified preflight window group/);
    assert.equal(hasLiveGroupMember(paneGroup.pid), false, 'preflight pane group must be reaped');
    assert.equal(
      hasLiveGroupMember(stubbornService.pid),
      false,
      'SIGTERM-ignoring detached service must be stopped by SIGKILL escalation',
    );
  } finally {
    forceKillGroup(paneGroup.pid);
    forceKillGroup(stubbornService.pid);
  }
});

test('reaps a bare preflight keepalive holder with only sleep children', () => {
  const group = spawn('/bin/sh', ['-c', 'while :; do sleep 86400; done'], {
    detached: true,
    stdio: 'ignore',
  });
  assert.ok(group.pid && group.pid > 1);
  group.unref();
  try {
    spawnSync('/bin/sh', ['-c', 'sleep 0.1']);
    const result = spawnSync(
      '/bin/sh',
      ['-c', buildPrepareWindowGroupReapCommand([String(group.pid)])],
      { encoding: 'utf-8', timeout: 15_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /killed verified preflight window group/);
    assert.equal(hasLiveGroupMember(group.pid), false, 'bare keepalive holder must be reaped');
  } finally {
    forceKillGroup(group.pid);
  }
});

test('refuses to signal an unrelated process group', () => {
  const group = spawn('/bin/sh', ['-c', 'sleep 60'], {
    detached: true,
    stdio: 'ignore',
  });
  assert.ok(group.pid && group.pid > 1);
  group.unref();
  try {
    spawnSync('/bin/sh', ['-c', 'sleep 0.1']);
    const result = spawnSync(
      '/bin/sh',
      ['-c', buildPrepareWindowGroupReapCommand([String(group.pid)])],
      { encoding: 'utf-8', timeout: 10_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');
    assert.equal(
      hasLiveGroupMember(group.pid),
      true,
      'unrelated process group must not be signalled',
    );
  } finally {
    forceKillGroup(group.pid);
  }
});
