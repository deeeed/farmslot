// Real processes and the real census commands, shaped the way an agent's shell tool leaves them.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseLsofNames, parseProcessCensus } from '../run-lifecycle/process-census.js';

import { cwdCandidates, leftoverCommands } from './leftover-work.js';

const MARK = `leftover-${process.pid}`;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), `${MARK}-`)));
const repo = path.join(root, 'slot');
const other = path.join(root, 'other');
for (const dir of [repo, other]) mkdirSync(dir);
// An agent is recognized by how its runner is started, so the stand-in has that name.
const agent = path.join(root, 'claude');

function census() {
  const read = (command: string, args: string[]) =>
    execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const rows = parseProcessCensus(read('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,args=']));
  const listed = read('sh', [
    '-c',
    `lsof -a -d cwd -Fpn -p ${cwdCandidates(rows).join(',')} 2>/dev/null || true`,
  ]);
  return { repo, rows, cwds: new Map(parseLsofNames(listed)) };
}

test('work an idle agent left running is found, and nothing else in the checkout is', async (t) => {
  const started: number[] = [];
  t.after(() => {
    for (const pid of started) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  // The agent holds one background command (a shell in its own group) and one plain child.
  writeFileSync(
    agent,
    `
    const { spawn } = require('node:child_process');
    const job = spawn('/bin/sh', ['-c', 'cd /; while :; do sleep 301; done'], { detached: true, stdio: 'ignore' });
    const server = spawn('sleep', ['302'], { stdio: 'ignore' });
    process.stdout.write(job.pid + ' ' + server.pid + '\\n');
    setInterval(() => {}, 1e6);`,
  );
  const worker = spawn(process.execPath, [agent], { cwd: repo, detached: true });
  started.push(worker.pid!);
  const line = await Promise.race([
    once(worker.stdout, 'data').then(([data]) => data as Buffer),
    once(worker, 'exit').then(([code]) => assert.fail(`the stand-in agent exited (${code})`)),
  ]);
  started.push(Number(String(line).split(' ')[0]));
  // Detached ones: their shell is gone, so their parent is init.
  const detach = (cwd: string, seconds: number) => {
    const out = execFileSync('/bin/sh', ['-c', `sleep ${seconds} >/dev/null 2>&1 & echo $!`], {
      cwd,
      detached: true,
      encoding: 'utf8',
    } as Parameters<typeof execFileSync>[2]);
    const pid = Number(out);
    t.after(() => process.kill(pid, 'SIGKILL'));
    return pid;
  };
  const orphan = detach(repo, 303);
  const service = detach(repo, 304);
  detach(other, 305);

  const left = leftoverCommands({ ...census(), residents: new Set([service]) });
  assert.deepEqual(
    left.map(({ program }) => program),
    ['sleep', 'sleep'],
  );
  assert.ok(left.some(({ pid }) => pid === orphan));
  assert.ok(left.every(({ pid }) => pid !== service));
});

test('shapes that cannot act on a device do not block a person', () => {
  const at = 'Sat Dec 19 08:00:00 2026';
  const rows = parseProcessCensus(
    [
      `10 1 10 ${at} tmux new-session -d -s slot claude`,
      `11 10 11 ${at} -zsh`,
      `12 11 12 ${at} /opt/bin/claude --model opus`,
      // Its standing repository helper, and a server it started without a shell.
      `13 12 13 ${at} /bin/sh -c exec 3<&0; "$@" & wait sh git cat-file --batch`,
      `14 13 13 ${at} /opt/homebrew/bin/git cat-file --batch`,
      `15 12 12 ${at} npm exec some-mcp-server`,
      `16 15 12 ${at} sh -c some-mcp-server`,
      // The device the slot booted, a daemon every slot shares, a person's shell.
      `20 1 20 ${at} /sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd pixel`,
      `21 1 21 ${at} /sdk/platform-tools/adb -L tcp:5037 fork-server server`,
      `22 1 22 ${at} /bin/zsh -il`,
    ].join('\n'),
  );
  const cwds = new Map(rows.map(({ pid }) => [pid, '/slot']));
  const left = (extra: string[] = []) =>
    leftoverCommands({
      repo: '/slot',
      rows: [...rows, ...parseProcessCensus(extra.join('\n'))],
      cwds,
      residents: new Set(),
    });
  assert.deepEqual(left(), []);
  // The same agent with one real command under it.
  assert.deepEqual(left([`30 12 30 ${at} /bin/zsh -c eval`, `31 30 30 ${at} node tap.mjs`]), [
    { pid: 31, program: 'node' },
  ]);
});
