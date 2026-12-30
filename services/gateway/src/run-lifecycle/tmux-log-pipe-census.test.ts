// A real tmux server started in a checkout, logging another slot's pane, read with the real census.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ensureTmuxWindow } from '../core/tmux.js';
import { makeVars } from '../runners/test-fixtures.js';

import { processInSlotRepoReason } from './cleanup-hold.js';
import { checkoutlessPids, parseLsofNames, parseProcessCensus } from './process-census.js';
import { runlessCensusOccupant } from './slot-teardown.js';

const read = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const cwdOf = (pid: string) => read('lsof', '-a', '-d', 'cwd', '-Fpn', '-p', pid);

const sandbox = process.env.FARMSLOT_TMUX_SANDBOX;
const skip = !sandbox && 'needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)';

/** A checkout, and commands to this file's own tmux server run from inside it. */
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tmux-log-pipe-')));
  const repo = path.join(root, 'slot');
  mkdirSync(repo);
  t.after(() => {
    spawnSync('tmux', ['-S', sandbox!, 'kill-server'], { stdio: 'ignore' });
    rmSync(root, { recursive: true, force: true });
  });
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', sandbox!, ...args], { cwd: repo, encoding: 'utf8' }).trim();
  return { root, repo, tmux };
}

test(
  "another slot's log pipe does not hold the checkout its tmux server started in",
  { skip },
  async (t) => {
    const { root, repo, tmux } = fixture(t);
    const other = path.join(root, 'other');
    const fifo = path.join(root, 'input');
    mkdirSync(other);
    execFileSync('mkfifo', [fifo]);
    // The other slot's pane runs `cat` too, but on a file: a command somebody started.
    tmux('new-session', '-d', '-s', 'other', '-c', other, 'cat', fifo);
    // The exact command a slot prepare logs its window with.
    tmux('pipe-pane', '-t', 'other', '-O', `cat >> '${path.join(root, 'prepare.log')}'`);
    const server = tmux('display-message', '-p', '#{pid}');
    const paneCat = tmux('display-message', '-p', '-t', 'other', '#{pane_pid}');

    let processes = '';
    let pids: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      processes = read('ps', '-ww', '-axo', 'pid=,ppid=,pgid=,lstart=,args=');
      const rows = parseProcessCensus(processes);
      const forked = rows.filter((row) => row.parent === server && row.pid !== paneCat);
      const members = rows.filter(
        (row) => forked.includes(row) || forked.some((parent) => parent.pid === row.parent),
      );
      pids = members.map((row) => row.pid);
      if (members.some((row) => /^(\S*\/)?cat$/.test(row.command))) break;
      await delay(20);
    }
    assert.ok(pids.length, 'the log pipe runs');
    const cwds = pids.map(cwdOf).join('');
    assert.deepEqual(new Set(parseLsofNames(cwds).map(([, cwd]) => cwd)), new Set([repo]));

    // Neither census takes it for work in the checkout.
    const runless = { repo, panes: [], residentPids: [], processes };
    assert.equal(runlessCensusOccupant({ ...runless, cwds }), null);
    const comm = parseProcessCensus(read('ps', '-axo', 'pid=,ppid=,pgid=,lstart=,comm='));
    const exempt = await checkoutlessPids(comm, async (candidates) =>
      read('ps', '-ww', '-o', 'pid=,args=', '-p', candidates.join(',')),
    );
    for (const pid of pids) assert.ok(exempt.has(pid), `${pid} is a log pipe`);

    // A pane's own `cat <file>` in the checkout still occupies it.
    assert.equal(exempt.has(paneCat), false);
    assert.equal(
      runlessCensusOccupant({ ...runless, cwds: `p${paneCat}\nn${repo}\n` }),
      processInSlotRepoReason(paneCat),
    );
  },
);

test(
  'a tmux server the gateway starts for a slot does not run in its checkout',
  { skip },
  async (t) => {
    const { repo, tmux } = fixture(t);
    const vars = { ...makeVars(), host: 'localhost', machine: 'localhost', remoteRepo: repo };
    await ensureTmuxWindow(vars, 'slot', 'worker');
    const server = tmux('display-message', '-p', '#{pid}');
    assert.deepEqual(parseLsofNames(cwdOf(server)), [[server, '/']]);
    assert.equal(tmux('display-message', '-p', '-t', 'slot', '#{session_path}'), repo);
  },
);
