#!/usr/bin/env tsx
// Live proof that a finished run's slot is freed when its worker left a server running with `&`,
// and that a server an operator started in the same pane afterwards is left alone.
// A scripted worker in a real tmux pane starts its server in its checkout and ends. The server
// moves to init and still uses the checkout, which used to hold the slot. The pane's shell then
// runs what the operator typed: a second detached server, which must hold the slot and be named
// until the operator stops it. The engine runs for real on an isolated gateway (own pool,
// projects, runs, home and private tmux server).
//
// Run: yarn tsx scripts/runner-validation/gateway/background-process-teardown.mts [evidence-dir]
// With --cancelled it starts that proof, kills it once the worker's server is up, as a cancelled
// recipe does, and checks that the reaper stops the server.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  alive,
  cleanupOnExit,
  installCheckoutCli,
  type IsolatedStackParts,
  linkCheckout,
  listProcesses,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeAtomic,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import type { Run } from '../../../packages/protocol/src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cancelled = process.argv[2] === '--cancelled';
const evidence = path.resolve(
  root,
  process.argv[cancelled ? 3 : 2] ?? `temp/background-process-teardown/${Date.now()}`,
);
await mkdir(evidence, { recursive: true });
if (cancelled) {
  await proveCancelledCleanup();
  process.exit(0);
}
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'background-teardown-')));
const tmuxDir = await mkdtemp('/tmp/bpt-');
const project = 'background-teardown';
const slotId = 'background-teardown-slot';
const session = path.basename(fixture);
const repo = path.join(fixture, 'repo');
const pidFile = path.join(fixture, 'left-behind');
const operatorPidFile = `${pidFile}-operator`;
// No key, profile or provider choice of the operator's reaches the gateway, so it calls no model.
const inherited = ['PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'];
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(inherited.map((name) => [name, process.env[name]])),
  HOME: path.join(fixture, 'user-home'),
  // The pane's shell after the worker: zsh would ask a new home to configure itself first.
  SHELL: '/bin/bash',
  FARMSLOT_CLI: path.join(fixture, 'installation/packages/cli/bin/farmslot.mjs'),
  TMUX_TMPDIR: tmuxDir,
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
// Named by socket: once its directory is gone, TMUX_TMPDIR falls back to the operator's server.
const tmux = ['-S', path.join(tmuxDir, `tmux-${userInfo().uid}`, 'default')];
const reaper = startReaper();
reaper.path(fixture);
reaper.path(tmuxDir);
reaper.command(['tmux', ...tmux, 'kill-server'], env);
// The worker's leftovers outlive the gateway and tmux, and their pids are not known yet. Both carry
// the pid file's path, which is unique to this fixture, in their arguments: a pid reused by another
// process never matches.
const stopLeftovers = ['pkill', '-KILL', '-f', pidFile];
reaper.command(stopLeftovers, env);
const parts: IsolatedStackParts = {};
/** The worker's leftovers: a subshell and the server it started. */
let left: number[] = [];
const cleanupErrors: unknown[] = [];
const cleanup = cleanupOnExit(async () => {
  const attempt = (step: () => Promise<unknown>) =>
    step().catch((error: unknown) => cleanupErrors.push(error));
  parts.connection?.close();
  await attempt(() => stopProcess(parts.gateway));
  spawnSync('tmux', [...tmux, 'kill-server'], { stdio: 'ignore', env });
  spawnSync(stopLeftovers[0]!, stopLeftovers.slice(1), { stdio: 'ignore' });
  await attempt(() =>
    rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );
  await attempt(() => rm(tmuxDir, { recursive: true, force: true }));
  reaper.done();
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    {
      cwd,
      stdio: 'pipe',
    },
  );

let failure: unknown;
let result: Record<string, unknown> | undefined;
try {
  await linkCheckout(root, fixture, 'Isolated background teardown fixture');
  assert.equal(await installCheckoutCli(root, fixture), env.FARMSLOT_CLI);
  await mkdir(env.HOME!, { recursive: true });
  // A small real checkout with an origin, so the finished run returns it to idle for real.
  const origin = path.join(fixture, 'origin');
  await mkdir(origin);
  git(origin, 'init', '-q', '-b', 'main');
  await writeFile(path.join(origin, '.gitignore'), '.agent/\n.task/\n');
  git(origin, 'add', '.');
  git(origin, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test: fixture');
  git(fixture, 'clone', '-q', origin, repo);

  const config = path.join(fixture, 'projects', project);
  await mkdir(path.join(config, 'templates/prompts'), { recursive: true });
  await mkdir(path.join(config, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(config, 'templates/prompts/worker-dispatch.md'),
    'Read {{TASK_FILE}} and run the configured command.\n',
  );
  await writeFile(
    path.join(config, 'templates/worker/dev.md'),
    '# Worker: dev\n\n- [ ] Run the configured command.\n',
  );
  const server = `'${process.execPath}' -e 'setInterval(() => {}, 1e6)' '${pidFile}'`;
  const typed = path.join(fixture, 'operator-typed');
  const work = [
    `(${server} & echo $! > '${pidFile}'; wait) </dev/null >/dev/null 2>&1 &`,
    `until [ -s '${pidFile}' ] && [ -e '${typed}' ]; do sleep 0.1; done`,
    'printf "# Background teardown proof\\n" > "$FARMSLOT_TASK_DIR/artifacts/pr-description.md"',
    'printf "# Learnings\\n\\n- Scripted proof worker.\\n" > "$FARMSLOT_TASK_DIR/artifacts/learnings.md"',
  ].join('\n');
  await json(path.join(config, 'project.json'), {
    name: project,
    repo_url: origin,
    default_branch: 'main',
    paths: { runtime_dir: '.agent', artifact_dir: '.task' },
    execution_templates: { sources: [] },
    review: { enabled: false },
    scripted: { commands: { serve: { command: work, timeout_ms: 60_000 } } },
    monitoring: { poll_interval_min: 0.02, total_timeout_min: 10 },
  });
  const machine = 'background-teardown-local';
  await json(path.join(fixture, 'pool', `${project}.json`), {
    machine,
    host: 'localhost',
    ssh_user: userInfo().username,
    project,
    platform: 'cli',
    os: process.platform,
    slots: [{ id: slotId, enabled: true, repo, session, resources: {} }],
  });
  const statusFile = path.join(fixture, '.farm-status.json');
  await json(statusFile, {
    checked_at: new Date().toISOString(),
    slots: [
      {
        slot: slotId,
        machine,
        project,
        platform: 'cli',
        repo,
        session,
        lifecycle: 'ready',
        phase: null,
        agent: 'idle',
        enabled: true,
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-' },
      },
    ],
  });
  // -S does not create the socket directory, unlike TMUX_TMPDIR.
  await mkdir(path.dirname(tmux[1]!), { mode: 0o700 });
  execFileSync('tmux', [...tmux, 'new-session', '-d', '-s', session, '-c', repo], {
    env,
  });
  const { connection: gw } = await startIsolatedStack(
    {
      root,
      evidence,
      env,
      fixture,
      reaper,
      // The held-slot pass, which retries a finished run's cleanup every minute, is orchestration.
      gatewayEnv: { FARMSLOT_DISABLE_ORCHESTRATION: '0' },
    },
    parts,
  );
  const { run: created } = await gw.call<{ run: Run }>('run.create', {
    project,
    flowType: 'dev',
    mode: 'interactive',
    devInteractiveProfile: 'reviewed',
    ticketOrPr: 'background teardown proof',
    initialContext: 'Background teardown validation run. Leaves a server running.',
    slotId,
    runner: 'scripted',
    model: 'scripted',
    scripted: { mode: 'command', commandRef: 'serve' },
    skipPrepare: true,
    completionPolicy: 'artifact-only',
    pipelineReview: 'none',
  });
  const readPid = async (file: string) => {
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return Number(text.trim()) || undefined;
  };
  const serverPid = await poll('the worker to leave its server', () => readPid(pidFile), 180_000);
  const processes = listProcesses();
  const parent = processes.find(({ pid }) => pid === serverPid)?.ppid;
  left = [serverPid, ...(parent && parent !== 1 ? [parent] : [])];
  for (const { pid, command } of processes)
    if (left.includes(pid)) assert.ok(command.includes(pidFile), `cleanup can identify ${pid}`);
  await writeAtomic(path.join(evidence, 'left.json'), JSON.stringify({ fixture, tmuxDir, left }));
  // Typed while the worker still runs, so its pane's shell reads the line once the worker is gone.
  const { run: working } = await gw.call<{ run: Run }>('run.get', { runId: created.id });
  const pane = working.agentContexts?.[0]?.target?.target;
  assert.ok(pane, 'the worker pane is recorded on the run');
  const operatorServer = `(nohup ${server.replace(pidFile, operatorPidFile)} </dev/null >/dev/null 2>&1 & echo $! > '${operatorPidFile}')`;
  execFileSync('tmux', [...tmux, 'send-keys', '-t', pane, '-l', operatorServer], { env });
  execFileSync('tmux', [...tmux, 'send-keys', '-t', pane, 'Enter'], { env });
  await writeFile(typed, '');
  const operatorPid = await poll(
    "the operator's server to start in the worker's pane",
    () => readPid(operatorPidFile),
    60_000,
  );
  const run = await poll(
    'the run to end',
    async () => {
      const { run: now } = await gw.call<{ run: Run }>('run.get', { runId: created.id });
      return ['done', 'failed', 'cancelled'].includes(now.status) ? now : undefined;
    },
    180_000,
  );
  await json(path.join(evidence, 'run.json'), run);
  const readSlot = async () =>
    (JSON.parse(await readFile(statusFile, 'utf8')) as { slots: Array<Record<string, unknown>> })
      .slots[0]!;
  // COMPLETE releases the slot before the run is terminal, when nothing may be stopped yet, so it
  // is held first. Two passes are enough to see whether a retry stops what the worker left.
  const endedAt = Date.now();
  let slot = await readSlot();
  const heldFirst = slot.held_reason ?? null;
  const until = async (settled: () => boolean) => {
    for (const deadline = Date.now() + 150_000; !settled() && Date.now() < deadline; ) {
      await delay(500);
      slot = await readSlot();
    }
    return settled() ? Math.round((Date.now() - endedAt) / 1000) : null;
  };
  const namesOperator = () => String(slot.held_reason).includes(`Process ${operatorPid} `);
  const heldByOperatorAfterSeconds = await until(() => !left.some(alive) && namesOperator());
  const heldReason = slot.held_reason ?? null;
  const leftAlive = left.filter(alive);
  const operatorParent = listProcesses().find(({ pid }) => pid === operatorPid)?.ppid ?? null;
  if (operatorParent !== null) process.kill(operatorPid, 'SIGKILL');
  const freedAfterSeconds = await until(() => slot.lifecycle === 'ready');
  await json(path.join(evidence, 'slot.json'), slot);
  const { run: settled } = await gw.call<{ run: Run }>('run.get', { runId: created.id });
  result = {
    runId: run.id,
    evidence,
    status: run.status,
    left,
    leftAlive,
    operator: { pid: operatorPid, parent: operatorParent },
    lifecycle: slot.lifecycle,
    heldFirst,
    heldByOperatorAfterSeconds,
    heldReason,
    freedAfterSeconds,
    teardownSkipped: settled.slotTeardownSkipped ?? null,
  };
  assert.equal(run.status, 'done', run.error);
  assert.equal(left.length, 2, 'the server and its subshell outlived the worker');
  assert.deepEqual(leftAlive, [], "the worker's leftovers are stopped");
  assert.equal(operatorParent, 1, "the operator's server is still running, detached");
  assert.notEqual(heldByOperatorAfterSeconds, null, "the operator's server is named");
  assert.equal(result.teardownSkipped, null);
  assert.equal(slot.lifecycle, 'ready', 'the slot is free');
  assert.equal(slot.current_run_id ?? null, null);
} catch (error) {
  failure = error;
  await json(path.join(evidence, 'failure.json'), { error: String(error), result });
} finally {
  await cleanup();
  if (cleanupErrors.length > 0)
    failure = new AggregateError(
      [...(failure ? [failure] : []), ...cleanupErrors],
      'Cleanup failed',
    );
}
if (failure) throw failure;
result = { pass: true, ...result };
await json(path.join(evidence, 'result.json'), result);
console.log(JSON.stringify(result));

/** Kill the proof with SIGKILL while its worker's server runs, then wait for the reaper. */
async function proveCancelledCleanup(): Promise<void> {
  const script = fileURLToPath(import.meta.url);
  const receipt = path.join(evidence, 'left.json');
  await rm(receipt, { force: true });
  const reaper = startReaper();
  const proof = spawn(process.execPath, [...process.execArgv, script, evidence], {
    cwd: root,
    detached: true,
    stdio: 'inherit',
  });
  reaper.group(proof.pid);
  let owned: { fixture: string; tmuxDir: string; left: number[] };
  try {
    await poll(
      'the proof to leave its server',
      async () => {
        assert.equal(proof.exitCode, null, 'the proof ended before it was cancelled');
        return existsSync(receipt) || undefined;
      },
      240_000,
    );
    owned = JSON.parse(await readFile(receipt, 'utf8'));
    assert.equal(owned.left.length, 2);
    assert.deepEqual(
      owned.left.filter(alive),
      owned.left,
      'the leftovers run when it is cancelled',
    );
  } finally {
    if (proof.exitCode === null) process.kill(-proof.pid!, 'SIGKILL');
    reaper.done();
  }
  await poll(
    'the reaper to stop the leftovers and remove the fixture',
    async () =>
      (!owned.left.some(alive) && !existsSync(owned.fixture) && !existsSync(owned.tmuxDir)) ||
      undefined,
    30_000,
  );
  const cancelledResult = { pass: true, cancelled: true, evidence, ...owned };
  await json(path.join(evidence, 'result.json'), cancelledResult);
  console.log(JSON.stringify(cancelledResult));
}
