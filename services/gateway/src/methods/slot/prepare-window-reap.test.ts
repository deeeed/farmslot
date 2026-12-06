import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';

import { buildPrepareWindowGroupReapCommand } from './prepare-window-reap.js';

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKillGroup(pgid: number | undefined): void {
  if (!pgid || pgid <= 1) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

for (const shell of ['/bin/sh', '/bin/dash'].filter((candidate) => existsSync(candidate))) {
  test(`reaps a kept-alive preflight group carrying a farmslot-prepare-scope sentinel (${shell})`, () => {
    const scope = '2c5a81bd516945679c66bae5c0e634dd';
    // Model a kept-alive preflight window leader that spawned the nohup
    // farmslot-prepare-scope sentinel in its own process group.
    const group = spawn(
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
    assert.ok(group.pid && group.pid > 1);
    group.unref();
    try {
      // Wait briefly for the background sentinel to exec.
      spawnSync(shell, ['-c', 'sleep 0.15']);
      const result = spawnSync(
        shell,
        ['-c', buildPrepareWindowGroupReapCommand([String(group.pid)])],
        { encoding: 'utf-8', timeout: 15_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /killed verified preflight window group/);
      assert.equal(isGroupAlive(group.pid), false, 'preflight window group must be reaped');
    } finally {
      forceKillGroup(group.pid);
    }
  });

  test(`reaps a bare preflight keepalive holder with only sleep children (${shell})`, () => {
    const group = spawn('/bin/sh', ['-c', 'while :; do sleep 86400; done'], {
      detached: true,
      stdio: 'ignore',
    });
    assert.ok(group.pid && group.pid > 1);
    group.unref();
    try {
      spawnSync(shell, ['-c', 'sleep 0.1']);
      const result = spawnSync(
        shell,
        ['-c', buildPrepareWindowGroupReapCommand([String(group.pid)])],
        { encoding: 'utf-8', timeout: 15_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /killed verified preflight window group/);
      assert.equal(isGroupAlive(group.pid), false, 'bare keepalive holder must be reaped');
    } finally {
      forceKillGroup(group.pid);
    }
  });

  test(`refuses to signal an unrelated process group (${shell})`, () => {
    const group = spawn('/bin/sh', ['-c', 'sleep 60'], {
      detached: true,
      stdio: 'ignore',
    });
    assert.ok(group.pid && group.pid > 1);
    group.unref();
    try {
      spawnSync(shell, ['-c', 'sleep 0.1']);
      const result = spawnSync(
        shell,
        ['-c', buildPrepareWindowGroupReapCommand([String(group.pid)])],
        { encoding: 'utf-8', timeout: 10_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), '');
      assert.equal(isGroupAlive(group.pid), true, 'unrelated process group must not be signalled');
    } finally {
      forceKillGroup(group.pid);
    }
  });
}
