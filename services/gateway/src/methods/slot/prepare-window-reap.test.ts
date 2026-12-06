import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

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

/** Register process-group cleanup immediately after spawn so later throws cannot leak. */
function ownGroup(t: TestContext, child: ChildProcess): number {
  const pid = child.pid;
  t.after(() => forceKillGroup(pid));
  assert.ok(pid && pid > 1);
  child.unref();
  return pid;
}

const INVOKERS: Array<{ label: string; bin: string; args: string[] }> = [
  { label: '/bin/sh', bin: '/bin/sh', args: ['-c'] },
  { label: '/bin/dash', bin: '/bin/dash', args: ['-c'] },
  { label: '/bin/zsh -f', bin: '/bin/zsh', args: ['-f', '-c'] },
].filter((invoker) => existsSync(invoker.bin));

for (const invoker of INVOKERS) {
  test(`reaps kept-alive preflight and detached scoped service groups (${invoker.label})`, (t) => {
    const scope = '2c5a81bd516945679c66bae5c0e634dd';
    // Model a kept-alive preflight window leader carrying the farmslot-prepare-scope
    // sentinel alongside a separate detached service group in the same prepare scope.
    const panePgid = ownGroup(
      t,
      spawn(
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
      ),
    );
    const servicePgid = ownGroup(
      t,
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
      }),
    );
    spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
    const result = spawnSync(
      invoker.bin,
      [...invoker.args, buildPrepareWindowGroupReapCommand([String(panePgid)])],
      { encoding: 'utf-8', timeout: 15_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /killed verified preflight window group/);
    assert.equal(hasLiveGroupMember(panePgid), false, 'preflight pane group must be reaped');
    assert.equal(
      hasLiveGroupMember(servicePgid),
      false,
      'detached scoped service group must also be reaped',
    );
  });
}

test('retains recovered scope to SIGKILL a detached service group that ignores SIGTERM', (t) => {
  const scope = '7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d';
  const panePgid = ownGroup(
    t,
    spawn(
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
    ),
  );
  // Detached service ignores SIGTERM so pane + sentinel exit first and SIGKILL
  // escalation must rely on the scope token captured before SIGTERM.
  const stubbornPgid = ownGroup(
    t,
    spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000)'],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
      },
    ),
  );
  spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
  const result = spawnSync(
    '/bin/sh',
    ['-c', buildPrepareWindowGroupReapCommand([String(panePgid)], { termGraceSeconds: 1 })],
    { encoding: 'utf-8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /killed verified preflight window group/);
  assert.equal(hasLiveGroupMember(panePgid), false, 'preflight pane group must be reaped');
  assert.equal(
    hasLiveGroupMember(stubbornPgid),
    false,
    'SIGTERM-ignoring detached service must be stopped by SIGKILL escalation',
  );
});

test('re-sweeps a replacement detached scoped group spawned in response to SIGTERM', (t) => {
  const scope = '9f8e7d6c5b4a39281716253443526170';
  const panePgid = ownGroup(
    t,
    spawn(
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
    ),
  );
  // On SIGTERM, spawn a new detached replacement process in the same prepare scope,
  // print its PID to stdout (for cleanup registration if needed), and exit.
  const spawner = spawn(
    process.execPath,
    [
      '-e',
      `const { spawn } = require('node:child_process');
       process.on('SIGTERM', () => {
         const rep = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
           detached: true,
           stdio: 'ignore',
           env: process.env,
         });
         rep.unref();
         process.stdout.write(String(rep.pid) + '\\n');
         process.exit(0);
       });
       setInterval(() => {}, 60000);`,
    ],
    {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, FARMSLOT_PREPARE_SCOPE: scope },
    },
  );
  const spawnerPgid = ownGroup(t, spawner);
  let replacementPid: number | undefined;
  spawner.stdout?.on('data', (chunk: Buffer) => {
    const parsed = Number.parseInt(chunk.toString('utf-8').trim(), 10);
    if (Number.isFinite(parsed) && parsed > 1) replacementPid = parsed;
  });
  t.after(() => forceKillGroup(replacementPid));

  spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
  const result = spawnSync(
    '/bin/sh',
    ['-c', buildPrepareWindowGroupReapCommand([String(panePgid)], { termGraceSeconds: 1 })],
    { encoding: 'utf-8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /killed verified preflight window group started during cleanup/);
  assert.equal(hasLiveGroupMember(panePgid), false);
  assert.equal(hasLiveGroupMember(spawnerPgid), false);
  if (replacementPid) {
    assert.equal(
      hasLiveGroupMember(replacementPid),
      false,
      'replacement scoped group spawned on SIGTERM must be re-swept',
    );
  }
});

test('reaps a bare preflight keepalive holder with only sleep children', (t) => {
  const pgid = ownGroup(
    t,
    spawn('/bin/sh', ['-c', 'while :; do sleep 86400; done'], {
      detached: true,
      stdio: 'ignore',
    }),
  );
  spawnSync('/bin/sh', ['-c', 'sleep 0.1']);
  const result = spawnSync('/bin/sh', ['-c', buildPrepareWindowGroupReapCommand([String(pgid)])], {
    encoding: 'utf-8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /killed verified preflight window group/);
  assert.equal(hasLiveGroupMember(pgid), false, 'bare keepalive holder must be reaped');
});

test('refuses to signal an unrelated process group', (t) => {
  const pgid = ownGroup(
    t,
    spawn('/bin/sh', ['-c', 'sleep 60'], {
      detached: true,
      stdio: 'ignore',
    }),
  );
  spawnSync('/bin/sh', ['-c', 'sleep 0.1']);
  const result = spawnSync('/bin/sh', ['-c', buildPrepareWindowGroupReapCommand([String(pgid)])], {
    encoding: 'utf-8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '');
  assert.equal(hasLiveGroupMember(pgid), true, 'unrelated process group must not be signalled');
});
