import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { TMUX_FIELD_SEPARATOR } from '../core/tmux-fields.js';

import {
  buildPrepareWindowGroupReapCommand,
  isConfirmedMissingTmuxSession,
} from './prepare-window-reap.js';

/** True when at least one non-zombie member of `pgid` is still running. */
function hasLiveGroupMember(pgid: number): boolean {
  const result = spawnSync('ps', ['-A', '-o', 'pgid=', '-o', 'stat='], {
    encoding: 'utf-8',
    timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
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
  test(`reaps a kept-alive preflight pane group with its farmslot-prepare-scope sentinel (${invoker.label})`, (t) => {
    const scope = '2c5a81bd516945679c66bae5c0e634dd';
    const panePgid = ownGroup(
      t,
      spawn(
        '/bin/sh',
        [
          '-c',
          `nohup /bin/sh -c 'while :; do sleep 86400; done' farmslot-prepare-scope ${scope} >/dev/null 2>&1 & exec /bin/sh -c 'while :; do sleep 86400; done'`,
        ],
        {
          detached: true,
          stdio: 'ignore',
        },
      ),
    );
    // An unrelated process outside this pane's PGID must never be touched.
    const bystanderPgid = ownGroup(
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
      hasLiveGroupMember(bystanderPgid),
      true,
      'fallback must not signal process groups outside the verified pane PGID',
    );
  });
}

test('re-verifies tmux pane ownership on the node and skips stale or mismatched PIDs', (t) => {
  const binDir = mkdtempSync(path.join(os.tmpdir(), 'prepare-window-tmux-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const livePgid = ownGroup(
    t,
    spawn('/bin/sh', ['-c', 'while :; do sleep 86400; done'], {
      detached: true,
      stdio: 'ignore',
    }),
  );
  const stalePgid = ownGroup(
    t,
    spawn('/bin/sh', ['-c', 'while :; do sleep 86400; done'], {
      detached: true,
      stdio: 'ignore',
    }),
  );
  const fakeTmux = path.join(binDir, 'tmux');
  const expectedRow = ['prepare-b9ed7475-preflight', '%1716', String(livePgid)].join(
    TMUX_FIELD_SEPARATOR,
  );
  writeFileSync(fakeTmux, `#!/bin/sh\nprintf '%s\\n' '${expectedRow}'\n`);
  chmodSync(fakeTmux, 0o755);

  spawnSync('/bin/sh', ['-c', 'sleep 0.1']);
  const cmd = buildPrepareWindowGroupReapCommand([String(livePgid), String(stalePgid)], {
    tmuxOwnership: {
      session: 'slot-5',
      windowName: 'prepare-b9ed7475-preflight',
      panes: [
        { paneId: '%1716', panePid: String(livePgid) },
        { paneId: '%9999', panePid: String(stalePgid) },
      ],
    },
  });
  const result = spawnSync('/bin/sh', ['-c', cmd], {
    encoding: 'utf-8',
    timeout: 15_000,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /killed verified preflight window group/);
  assert.equal(hasLiveGroupMember(livePgid), false, 'tmux-verified pane group must be reaped');
  assert.equal(hasLiveGroupMember(stalePgid), true, 'unmatched pane PID must not be signalled');
});

test('refuses to signal a pane group containing any non-holder process', (t) => {
  const pgid = ownGroup(
    t,
    spawn(
      '/bin/sh',
      [
        '-c',
        `${process.execPath} -e 'setInterval(() => {}, 60000)' & exec /bin/sh -c 'while :; do sleep 86400; done'`,
      ],
      {
        detached: true,
        stdio: 'ignore',
      },
    ),
  );
  spawnSync('/bin/sh', ['-c', 'sleep 0.15']);
  const result = spawnSync('/bin/sh', ['-c', buildPrepareWindowGroupReapCommand([String(pgid)])], {
    encoding: 'utf-8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '');
  assert.equal(
    hasLiveGroupMember(pgid),
    true,
    'pane group with non-holder process must not be signalled',
  );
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

let tmuxSockets = 0;

/** Inventory stderr from a private tmux server, never the operator's default socket or config. */
function privateTmuxListPanes(t: TestContext, session: string, serverUp: boolean): string {
  // A short absolute path: the runner's TMUX_TMPDIR exceeds the socket path limit.
  const socket = `/tmp/fs-reap-${process.pid}-${(tmuxSockets += 1)}`;
  const tmux = (...args: string[]) =>
    spawnSync('tmux', ['-f', '/dev/null', '-S', socket, ...args], {
      encoding: 'utf-8',
      timeout: 20_000,
    });
  t.after(() => {
    tmux('kill-server');
    rmSync(socket, { force: true });
  });
  if (serverUp) {
    const started = tmux('new-session', '-d', '-s', 'other', 'sleep 30');
    assert.equal(started.status, 0, started.stderr || String(started.error));
  }
  const listed = tmux('list-panes', '-s', '-t', session);
  assert.equal(listed.error, undefined);
  assert.notEqual(listed.status, 0);
  return listed.stderr;
}

const hasTmux = spawnSync('tmux', ['-V'], { timeout: 5_000 }).status === 0;

test(
  'a missing tmux session counts as nothing to reap, whichever way tmux names it',
  { skip: !hasTmux },
  (t) => {
    // A live server names a missing `list-panes -s` target "can't find window: core-1".
    assert.ok(isConfirmedMissingTmuxSession(privateTmuxListPanes(t, 'core-1', true)));
    assert.ok(isConfirmedMissingTmuxSession(privateTmuxListPanes(t, 'core-1', false)));
  },
);

test('an unexplained inventory failure still blocks teardown', () => {
  for (const stderr of ['tmux not found', 'Permission denied', 'exit 255', ''])
    assert.equal(isConfirmedMissingTmuxSession(stderr), false, stderr);
});
