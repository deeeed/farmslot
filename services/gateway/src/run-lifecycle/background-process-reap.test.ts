import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type { MachineParkRecord } from '@farmslot/protocol';

import { withSlotCommandExecutor } from '../core/exec-scope.js';
import { shellQuote } from '../core/tmux.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

import { reapRunBackgroundProcesses } from './background-process-reap.js';
import { parseLsofNames, parseProcessCensus } from './process-census.js';

// The cold continuation's launch is real; delivering the node support bundle is not under test.
const support = await import('../node-support/ensure.js');
mock.module('../node-support/ensure.js', {
  namedExports: { ...support, ensureNodeSupportBundle: async () => null },
});
const { launchColdContinuationWorker } = await import('../machine-parking/cold-continuation.js');

// Real processes and the real census commands: only the slot's values are fixtures.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'background-reap-')));
const repo = path.join(root, 'slot');
const elsewhere = path.join(root, 'elsewhere');
for (const dir of [repo, elsewhere]) mkdirSync(dir);
const adb = path.join(root, 'adb');
symlinkSync(process.execPath, adb);

after(async () => {
  await stopFixtures();
  rmSync(root, { recursive: true, force: true });
});

const vars = makeVars({
  slotId: 'background-reap',
  machine: 'local',
  platform: 'cli',
  host: 'localhost',
  repo,
  remoteRepo: repo,
  session: 'background-reap',
});
// Unique to this test process: the census reads every process on the host.
const run = makeRun({ id: `background-reap-${process.pid}`, slotId: vars.slotId });

// Every fixture process carries the test's own directory in its arguments, so cleanup finds it
// however far the test that started it got.
const IDLE = `setInterval(() => {}, 1e6) // ${root}`;
function fixtures(): string[] {
  const ps = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  return ps.stdout.split('\n').flatMap((line) => {
    const pid = /^\s*(\d+)\s/.exec(line)?.[1];
    return pid && line.includes(root) ? [pid] : [];
  });
}
async function stopFixtures(): Promise<void> {
  for (let left = fixtures(), tries = 0; left.length > 0; left = fixtures(), tries += 1) {
    assert.ok(tries < 50, `fixture processes ${left.join(', ')} outlived their cleanup`);
    spawnSync('kill', ['-KILL', ...left]);
    await sleep(20);
  }
}
afterEach(stopFixtures);
const alive = (pid: string) => spawnSync('kill', ['-0', pid]).status === 0;

/** Run a worker's shell command in its own process group; it prints the pids it left behind. */
async function leftBehind(
  script: string,
  { launchedBy = run.id, bin = process.execPath } = {},
): Promise<string[]> {
  const shell = spawn('/bin/bash', ['-c', script, 'worker', bin, IDLE, elsewhere], {
    cwd: repo,
    env: { ...process.env, FARMSLOT_WORKER_RUN_ID: launchedBy },
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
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
  const cwds = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', fixtures().join(',')], {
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
await stopFixtures();
const skip = !detachedToInit && 'orphans reparent to a subreaper on this host';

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
  assert.ok(found.occupants.length < fixtures().length);
  assert.equal(await reapRunBackgroundProcesses(vars, run, found), true);
  assert.equal(alive(left[0]!), false);
  assert.deepEqual(fixtures(), [], 'nothing of the group is left');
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
        env: { ...process.env, FARMSLOT_WORKER_RUN_ID: run.id },
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    assert.ok(shell.pid);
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

test('only a worker this run launched or took over ties a process to it', { skip }, async () => {
  for (const launchedBy of ['', 'another-run', `${run.id}0`]) {
    const [pid] = await leftBehind(SERVER, { launchedBy });
    assert.equal(await reapRunBackgroundProcesses(vars, run, census()), false, launchedBy);
    assert.ok(alive(pid!));
    spawnSync('kill', ['-KILL', pid!]);
  }
  const [pid] = await leftBehind(SERVER, { launchedBy: `${run.id}-parent` });
  const takenOver = {
    id: run.id,
    agentContexts: [
      {
        id: 'dev',
        runId: run.id,
        slotId: vars.slotId,
        role: 'dev' as const,
        label: 'Worker',
        status: 'complete' as const,
        workerLaunchRunIds: [`${run.id}-parent`],
      },
    ],
  };
  assert.equal(await reapRunBackgroundProcesses(vars, takenOver, census()), true);
  assert.equal(alive(pid!), false);
});

// The host rebooted since the run was created and its pane recorded: the continuation's pane
// is another one, on a server younger than the run.
const parked = makeRun({
  ...run,
  createdAt: new Date(0).toISOString(),
  agentContexts: [
    {
      id: 'dev',
      runId: run.id,
      slotId: vars.slotId,
      role: 'dev',
      label: 'Worker',
      status: 'working',
      target: { session: vars.session, target: `${vars.session}:dev`, paneId: '%7' },
    },
  ],
});

/**
 * Run the launch script a cold continuation writes, with `worker` as its runner, then type
 * `operator` into the pane's shell. Each prints the pid of the server it starts to its own file.
 */
async function coldContinuation(worker: string, operator: string): Promise<string[]> {
  const files = ['worker', 'operator'].map((name) => path.join(root, `${name}.pid`));
  for (const file of files) rmSync(file, { force: true });
  const runner = path.join(root, 'runner.sh');
  writeFileSync(runner, `${worker} >"${files[0]}"\n`);
  const target = { session: vars.session, target: `${vars.session}:dev`, paneId: '%1' };
  const handle = {
    version: 1 as const,
    runnerId: 'pi',
    contextId: 'dev',
    sessionId: 'lost',
    sessionPath: '/sessions/lost.jsonl',
    target,
    model: 'fixture',
    capturedAt: new Date(0).toISOString(),
  };
  const parkRecord: MachineParkRecord = {
    version: 1,
    operationId: 'operation',
    previewId: 'preview',
    runId: run.id,
    generation: 0,
    machine: vars.machine,
    slotId: vars.slotId,
    mode: 'release',
    phase: 'runner-reloading',
    prePauseStatus: 'monitoring',
    prePauseCurrentStep: null,
    resourceManifest: { capturedAt: handle.capturedAt, capabilityLeases: [], resources: [] },
    recoveryHandle: handle,
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: handle.capturedAt,
    updatedAt: handle.capturedAt,
  };
  const commands: string[] = [];
  await withSlotCommandExecutor(
    async (_vars, command) => {
      commands.push(command);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    () =>
      launchColdContinuationWorker({
        run: parked,
        record: parkRecord,
        handle,
        continuationPrompt: 'Continue',
        vars: { ...vars, piPath: `/bin/bash ${shellQuote(runner)}` },
      }),
  );
  const script = /(\/[^']+\.sh)/.exec(commands.find((c) => c.includes('respawn-pane')) ?? '')?.[1];
  assert.ok(script, 'the continuation published its launch script');

  // What tmux runs in the pane; its input is what the operator types once the worker is gone.
  const pane = spawn('/bin/bash', [script, root], {
    cwd: repo,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      SHELL: '/bin/bash',
      TMUX: '/tmp/fixture/default,1,0',
      TMUX_PANE: target.paneId,
    },
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  pane.stdin.end(`${operator} >"${files[1]}"\n`);
  await once(pane, 'close');
  return files.map((file) => readFileSync(file, 'utf8').trim());
}
const JOB = `"${process.execPath}" -e "${IDLE}" </dev/null >/dev/null 2>&1 & echo $!`;

for (const [shell, job] of [
  ['with job control', `set -m; ${JOB}`],
  // Both servers stay in the process group of the pane's shell.
  ['without job control', JOB],
] as const)
  test(
    `a cold continuation's leftover is stopped, a daemon started later in its pane is not (${shell})`,
    { skip },
    async () => {
      const [worker, operator] = await coldContinuation(job, job);
      const found = census();
      assert.deepEqual([...found.occupants].sort(), [worker!, operator!].sort());
      const groupOf = (pid: string) => found.rows.find((row) => row.pid === pid)!.group;
      assert.equal(groupOf(worker!) === groupOf(operator!), job === JOB);

      assert.equal(await reapRunBackgroundProcesses(vars, parked, found), true);
      assert.deepEqual([worker!, operator!].map(alive), [false, true]);
      assert.equal(await reapRunBackgroundProcesses(vars, parked, census()), false);
      assert.ok(alive(operator!));
    },
  );

test('a launch that leaves no worker pid still has its fixtures cleaned up', { skip }, async () => {
  await assert.rejects(coldContinuation('exit 1;', `set -m; ${JOB}`), /ENOENT.*worker\.pid/);
  assert.equal(fixtures().length, 1, "the operator's server is running");
  await stopFixtures();
  assert.deepEqual(fixtures(), []);
});

test('a process still attached to its parent is left running', async () => {
  const child = spawn(process.execPath, ['-e', IDLE], {
    cwd: repo,
    env: { ...process.env, FARMSLOT_WORKER_RUN_ID: run.id },
    detached: true,
    stdio: 'ignore',
  });
  assert.ok(child.pid);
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
