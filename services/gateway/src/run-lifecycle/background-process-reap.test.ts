import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';

import { reapRunBackgroundProcesses } from './background-process-reap.js';
import { parseLsofNames, parseProcessCensus } from './process-census.js';

// Real processes and the real census commands: only the slot's values are fixtures.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'background-reap-')));
const repo = path.join(root, 'slot');
const elsewhere = path.join(root, 'elsewhere');
for (const dir of [repo, elsewhere]) mkdirSync(dir);
const adb = path.join(root, 'adb');
symlinkSync(process.execPath, adb);

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs), which is
// also the one the code under test resolves.
const sandbox = process.env.FARMSLOT_TMUX_SANDBOX;
const isolated =
  !process.env.TMUX &&
  sandbox === `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default` &&
  spawnSync('tmux', ['-V']).status === 0;
const tmux = (socket: string, ...args: string[]) =>
  execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' }).trim();
/** Start a server on the socket; returns the `TMUX` value its panes get. */
function startServer(socket: string): string {
  tmux(socket, 'new-session', '-d', '-s', 'fixture', '-c', root, '/bin/cat');
  return tmux(socket, 'display-message', '-p', '#{socket_path},#{pid},0');
}
const TMUX = isolated && sandbox ? startServer(sandbox) : '';
after(() => {
  if (TMUX && sandbox) tmux(sandbox, 'kill-server');
  rmSync(root, { recursive: true, force: true });
});

const vars: SlotVars = {
  slotId: 'background-reap',
  machine: 'local',
  platform: 'cli',
  host: 'localhost',
  sshUser: 'fixture',
  osType: 'macos',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo,
  remoteRepo: repo,
  session: 'background-reap',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: 'localhost',
  projectName: 'fixture',
  resourceVars: {},
};
// Pane ids no tmux server on this host has reached, unique to this test process.
const PANE = `%9${process.pid}1`;
const OTHER_PANE = `%9${process.pid}2`;
const run: Pick<Run, 'slotId' | 'agentContexts' | 'createdAt'> = {
  slotId: vars.slotId,
  createdAt: new Date().toISOString(),
  agentContexts: [
    {
      id: 'worker',
      runId: 'run-fixture',
      slotId: vars.slotId,
      role: 'dev',
      label: 'Worker',
      status: 'complete',
      target: { session: 'background-reap', target: 'background-reap:worker', paneId: PANE },
    },
  ],
};

const groups = new Set<number>();
afterEach(() => {
  for (const group of groups) spawnSync('kill', ['-KILL', '--', `-${group}`]);
  groups.clear();
});
const IDLE = 'setInterval(() => {}, 1e6)';
const alive = (pid: string) => spawnSync('kill', ['-0', pid]).status === 0;

/** Run a worker's shell command in its own process group; it prints the pids it left behind. */
async function leftBehind(
  script: string,
  { pane = PANE, server = TMUX, cwd = repo, bin = process.execPath } = {},
): Promise<string[]> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMUX_PANE;
  if (pane) Object.assign(env, { TMUX: server, TMUX_PANE: pane });
  const shell = spawn('/bin/bash', ['-c', script, 'worker', bin, IDLE, elsewhere], {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.ok(shell.pid);
  groups.add(shell.pid);
  let printed = '';
  shell.stdout.on('data', (chunk) => (printed += String(chunk)));
  await new Promise((resolve) => shell.once('close', resolve));
  const pids = printed.trim().split('\n');
  for (const pid of pids) assert.ok(/^\d+$/.test(pid) && alive(pid), `left ${pid} running`);
  return pids;
}
const SERVER = '"$1" -e "$2" </dev/null >/dev/null 2>&1 & echo $!';
// The shape of the incident: a background subshell whose child is the server.
const SUBSHELL_SERVER =
  '("$1" -e "$2" </dev/null >/dev/null 2>&1 3>&- & echo $! >&3; exec 3>&-; wait) 3>&1 >/dev/null 2>&1 & echo $!';

function census() {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,comm='], { encoding: 'utf8' });
  const rows = parseProcessCensus(ps.stdout);
  const pids = rows.filter((row) => groups.has(row.group)).map((row) => row.pid);
  const cwds = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], {
    encoding: 'utf8',
  });
  const occupants = parseLsofNames(cwds.stdout).flatMap(([pid, cwd]) =>
    cwd === repo ? [pid] : [],
  );
  return {
    rows,
    occupants,
    residents: new Set<string>(),
    leases: [] as Parameters<typeof reapRunBackgroundProcesses>[2]['leases'],
    stillOwned: async () => true,
  };
}

const [probe] = await leftBehind(SERVER);
const detachedToInit =
  spawnSync('ps', ['-o', 'ppid=', '-p', probe!], { encoding: 'utf8' }).stdout.trim() === '1';
spawnSync('kill', ['-KILL', probe!]);
const skip =
  (!detachedToInit && 'orphans reparent to a subreaper on this host') ||
  (!isolated && 'needs the private tmux server of the test runner');

test(
  'a server a worker left behind its exited shell is stopped with its subshell',
  { skip },
  async () => {
    const left = await leftBehind(SUBSHELL_SERVER);
    assert.equal(left.length, 2);
    const found = census();
    assert.deepEqual([...found.occupants].sort(), [...left].sort());
    assert.equal(await reapRunBackgroundProcesses(vars, run, found), true);
    assert.deepEqual(left.map(alive), [false, false]);
  },
);

test('a member of the group that moved out of the checkout goes with it', { skip }, async () => {
  const left = await leftBehind(
    `${SERVER}; cd "$3"; "$1" -e "$2" </dev/null >/dev/null 2>&1 & echo $!`,
  );
  const found = census();
  assert.ok(found.occupants.length < found.rows.filter((row) => groups.has(row.group)).length);
  assert.equal(await reapRunBackgroundProcesses(vars, run, found), true);
  assert.equal(alive(left[0]!), false);
  assert.ok(!census().rows.some((row) => groups.has(row.group)), 'nothing of the group is left');
});

test(
  "a server in the group of the pane's live shell is stopped, and the shell is not",
  { skip },
  async () => {
    // A script's `&` without job control: the server keeps the group of the shell that ran it.
    const shell = spawn(
      '/bin/bash',
      ['-c', `(${SERVER}); read -r`, 'pane', process.execPath, IDLE],
      {
        cwd: repo,
        env: { ...process.env, TMUX, TMUX_PANE: PANE },
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    assert.ok(shell.pid);
    groups.add(shell.pid);
    const [printed] = await once(shell.stdout, 'data');
    const server = String(printed).trim();
    const found = { ...census(), residents: new Set([String(shell.pid)]) };
    found.occupants = found.occupants.filter((pid) => pid !== String(shell.pid));
    assert.deepEqual(found.occupants, [server]);
    assert.equal(await reapRunBackgroundProcesses(vars, run, found), true);
    assert.deepEqual([server, String(shell.pid)].map(alive), [false, true]);
  },
);

test(
  'a detached process outside the checkout keeps the child it has inside',
  { skip },
  async () => {
    const [, child] = await leftBehind(
      `(cd "$3"; (cd "$OLDPWD" && exec "$1" -e "$2") </dev/null >/dev/null 2>&1 3>&- & echo $! >&3; exec 3>&-; wait) 3>&1 >/dev/null 2>&1 & echo $!`,
    );
    const found = census();
    assert.equal(found.occupants.length, 1, 'only the child is in the checkout');
    assert.equal(await reapRunBackgroundProcesses(vars, run, found), false);
    assert.ok(alive(child!));
  },
);

test('a process nothing ties to the run is left running', { skip }, async () => {
  for (const pane of ['', OTHER_PANE]) {
    const [pid] = await leftBehind(SERVER, { pane });
    assert.equal(await reapRunBackgroundProcesses(vars, run, census()), false);
    assert.ok(alive(pid!));
  }
  const [pid] = await leftBehind(SERVER);
  const otherSlot = { ...run, slotId: 'another-slot' };
  otherSlot.agentContexts = run.agentContexts?.map((context) => ({
    ...context,
    slotId: vars.slotId,
  }));
  assert.equal(await reapRunBackgroundProcesses(vars, otherSlot, census()), false);
  assert.ok(alive(pid!), 'a pane recorded on another host proves nothing here');
  for (const createdAt of [new Date(0).toISOString(), new Date(Date.now() + 60_000).toISOString()])
    assert.equal(
      await reapRunBackgroundProcesses(vars, { ...run, createdAt }, census()),
      false,
      'a server younger than the run, or a process older than it, proves nothing',
    );
  assert.ok(alive(pid!));
});

test('the same pane number on another tmux server is not the run', { skip }, async (t) => {
  // Beside the sandbox's own socket: a path under the test's root is too long for one.
  const otherSocket = path.join(path.dirname(sandbox!), 'other');
  t.after(() => spawnSync('tmux', ['-S', otherSocket, 'kill-server']));
  startServer(otherSocket);
  /** A job a real pane of the server leaves when its shell exits. */
  const leftInPane = async (socket: string) => {
    const file = path.join(root, `${path.basename(socket)}.pid`);
    // Job control gives the job its own group, so the closing pane does not hang it up.
    const job = `set -m; "${process.execPath}" -e "${IDLE}" </dev/null >/dev/null 2>&1 & echo $! >"${file}"`;
    const command = `exec /bin/bash -c '${job}'`;
    const pane = tmux(socket, 'new-window', '-dP', '-F', '#{pane_id}', '-c', repo, command);
    const parent = (pid: string) =>
      spawnSync('ps', ['-o', 'ppid=', '-p', pid], { encoding: 'utf8' }).stdout.trim();
    for (const end = Date.now() + 4_000; Date.now() < end; await delay(20)) {
      const pid = spawnSync('cat', [file], { encoding: 'utf8' }).stdout.trim();
      if (pid) groups.add(Number(pid));
      if (pid && parent(pid) === '1') return { pane, pid };
    }
    throw new Error(`the pane on ${socket} left no job`);
  };
  const own = await leftInPane(sandbox!);
  const foreign = await leftInPane(otherSocket);
  assert.equal(own.pane, foreign.pane, 'both servers number the pane alike');
  const [context] = run.agentContexts!;
  const target = { ...context!.target!, paneId: own.pane };
  const recorded = { ...run, agentContexts: [{ ...context!, target }] };
  const found = census();
  assert.deepEqual([...found.occupants].sort(), [own.pid, foreign.pid].sort());

  assert.equal(
    await reapRunBackgroundProcesses(vars, recorded, { ...found, occupants: [foreign.pid] }),
    false,
  );
  assert.equal(await reapRunBackgroundProcesses(vars, recorded, found), true);
  assert.deepEqual([own.pid, foreign.pid].map(alive), [false, true]);
});

test('a process still attached to its parent is left running', async () => {
  const child = spawn(process.execPath, ['-e', IDLE], {
    cwd: repo,
    env: { ...process.env, TMUX, TMUX_PANE: PANE },
    detached: true,
    stdio: 'ignore',
  });
  assert.ok(child.pid);
  groups.add(child.pid);
  const found = census();
  assert.deepEqual(found.occupants, [String(child.pid)]);
  assert.equal(await reapRunBackgroundProcesses(vars, run, found), false);
  assert.ok(alive(String(child.pid)));
});

test(
  'residents, leased providers and shared daemons keep their whole group',
  { skip },
  async () => {
    const left = await leftBehind(SUBSHELL_SERVER);
    const found = census();
    const group = found.rows.find((row) => row.pid === left[0])!.group;
    for (const kept of [
      { ...found, occupants: [left[0]!], residents: new Set([left[1]!]) },
      { ...found, leases: [{ providerProcesses: [{ pid: 1, group, identity: 'leader gone' }] }] },
      { ...found, stillOwned: async () => false },
    ])
      assert.equal(await reapRunBackgroundProcesses(vars, run, kept), false);
    const [shared] = await leftBehind(SERVER, { bin: adb });
    assert.equal(
      await reapRunBackgroundProcesses(vars, run, { ...census(), occupants: [shared!] }),
      false,
    );
    assert.deepEqual([...left, shared!].map(alive), [true, true, true]);
  },
);
