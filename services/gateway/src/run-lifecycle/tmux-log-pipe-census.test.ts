// A real tmux server started in a checkout, logging another slot's pane, read with the real census.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ensureTmuxWindow } from '../core/tmux.js';
import { makeVars } from '../runners/test-fixtures.js';

import { processInSlotRepoReason } from './cleanup-hold.js';
import {
  checkoutlessArgsPids,
  checkoutlessPids,
  parseLsofNames,
  parseProcessCensus,
} from './process-census.js';
import { runlessCensusOccupant } from './slot-teardown.js';

const read = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const cwdOf = (pid: string) => read('lsof', '-a', '-d', 'cwd', '-Fpn', '-p', pid);

const tmuxSandbox = process.env.FARMSLOT_TMUX_SANDBOX;
const skip = !tmuxSandbox && 'needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)';

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A checkout, and commands to this file's own tmux server run from inside it. */
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tmux-log-pipe-')));
  const repo = path.join(root, 'slot');
  mkdirSync(repo);
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', tmuxSandbox!, ...args], { cwd: repo, encoding: 'utf8' }).trim();
  t.after(async () => {
    // The server ends with its last session. The next test starts its own, somewhere else.
    const server = Number(tmux('display-message', '-p', '#{pid}'));
    for (const session of tmux('list-sessions', '-F', '#{session_name}').split('\n'))
      tmux('kill-session', '-t', session);
    for (let i = 0; i < 100 && running(server); i += 1) await delay(20);
    rmSync(root, { recursive: true, force: true });
    assert.equal(running(server), false, 'the tmux server ended');
  });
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

test('a tmux command that reads a file beside its log still occupies its checkout', async () => {
  const at = 'Mon Dec 28 10:00:00 2026';
  const census = async (shell: string, cat: string) => {
    const args = new Map([
      ['10', 'tmux new-session -d'],
      ['11', shell],
      ['12', cat],
    ]);
    const rows = (command: (pid: string) => string) =>
      parseProcessCensus(
        [
          `10 1 10 ${at} ${command('10')}`,
          `11 10 11 ${at} ${command('11')}`,
          `12 11 11 ${at} ${command('12')}`,
        ].join('\n'),
      );
    const full = checkoutlessArgsPids(rows((pid) => args.get(pid)!));
    const comm = await checkoutlessPids(
      rows((pid) => args.get(pid)!.split(' ')[0]!),
      async (pids) => pids.map((pid) => `${pid} ${args.get(pid)}`).join('\n'),
    );
    assert.deepEqual([...comm].sort(), [...full].sort(), 'both censuses agree');
    return full.has('11') || full.has('12');
  };
  const quoted = `sh -c cat >> '/logs/it'\\''s here/prepare.log'`;
  assert.equal(await census(quoted, 'cat'), true);
  assert.equal(await census('sh -c cat >> /logs/prepare.log', '/bin/cat'), true);
  assert.equal(await census('sh -c cat >> output.txt input.fifo', 'cat input.fifo'), false);
  assert.equal(await census(`sh -c cat >> 'output.txt' 'input.fifo'`, 'cat input.fifo'), false);
  assert.equal(await census('sh -c cat >> output.txt', 'cat input.fifo'), false);
  assert.equal(await census('sh -c cat >> "$(make)"', 'cat'), false);
});
