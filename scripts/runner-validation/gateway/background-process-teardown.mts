#!/usr/bin/env tsx
// Live proof that a finished run's slot is freed when its worker left a server running with `&`.
// A scripted worker in a real tmux pane starts the server in its checkout and ends. The server
// moves to init and still uses the checkout, which used to hold the slot. The engine runs for
// real on an isolated gateway (own pool, projects, runs, home and private tmux server).
//
// Run: yarn tsx scripts/runner-validation/gateway/background-process-teardown.mts [evidence-dir]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  alive,
  cleanupOnExit,
  type IsolatedStackParts,
  linkCheckout,
  listProcesses,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import type { Run } from '../../../packages/protocol/src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(
  root,
  process.argv[2] ?? `temp/background-process-teardown/${Date.now()}`,
);
await mkdir(evidence, { recursive: true });
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'background-teardown-')));
const tmuxDir = await mkdtemp('/tmp/bpt-');
const project = 'background-teardown';
const slotId = 'background-teardown-slot';
const session = path.basename(fixture);
const repo = path.join(fixture, 'repo');
const pidFile = path.join(fixture, 'left-behind');
// No key, profile or provider choice of the operator's reaches the gateway, so it calls no model.
const inherited = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'];
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(inherited.map((name) => [name, process.env[name]])),
  HOME: path.join(fixture, 'user-home'),
  TMUX_TMPDIR: tmuxDir,
  COPILOT_PROVIDER: 'codex-lb',
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
// Named by socket: once its directory is gone, TMUX_TMPDIR falls back to the operator's server.
const tmux = ['-S', path.join(tmuxDir, `tmux-${userInfo().uid}`, 'default')];
const reaper = startReaper();
reaper.path(fixture);
reaper.path(tmuxDir);
reaper.command(['tmux', ...tmux, 'kill-server'], env);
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
  for (const pid of left) if (alive(pid)) process.kill(pid, 'SIGKILL');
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
  const cli = '.local/bin/farmslot';
  await mkdir(path.dirname(path.join(env.HOME!, cli)), { recursive: true });
  await symlink(path.join(homedir(), cli), path.join(env.HOME!, cli));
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
  const server = `'${process.execPath}' -e 'setInterval(() => {}, 1e6)'`;
  const work = [
    `(${server} & echo $! > '${pidFile}'; wait) </dev/null >/dev/null 2>&1 &`,
    `until [ -s '${pidFile}' ]; do sleep 0.1; done`,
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
  const serverPid = await poll(
    'the worker to leave its server',
    async () => {
      const text = await readFile(pidFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return Number(text.trim()) || undefined;
    },
    180_000,
  );
  const parent = listProcesses().find(({ pid }) => pid === serverPid)?.ppid;
  left = [serverPid, ...(parent && parent !== 1 ? [parent] : [])];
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
  // is held first. Two passes are enough to see whether a retry frees it.
  const endedAt = Date.now();
  let slot = await readSlot();
  const heldFirst = slot.held_reason ?? null;
  while (slot.lifecycle !== 'ready' && Date.now() - endedAt < 150_000) {
    await delay(500);
    slot = await readSlot();
  }
  const freedAfterSeconds =
    slot.lifecycle === 'ready' ? Math.round((Date.now() - endedAt) / 1000) : null;
  await json(path.join(evidence, 'slot.json'), slot);
  const { run: settled } = await gw.call<{ run: Run }>('run.get', { runId: created.id });
  result = {
    runId: run.id,
    evidence,
    status: run.status,
    left,
    leftAlive: left.filter(alive),
    lifecycle: slot.lifecycle,
    heldFirst,
    freedAfterSeconds,
    heldReason: slot.held_reason ?? null,
    teardownSkipped: settled.slotTeardownSkipped ?? null,
  };
  assert.equal(run.status, 'done', run.error);
  assert.equal(left.length, 2, 'the server and its subshell outlived the worker');
  assert.deepEqual(result.leftAlive, [], 'the leftovers are stopped');
  assert.equal(result.teardownSkipped, null);
  assert.equal(slot.lifecycle, 'ready', 'the slot is free');
  assert.equal(slot.current_run_id ?? null, null);
  result = { pass: true, ...result };
  await json(path.join(evidence, 'result.json'), result);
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
console.log(JSON.stringify(result));
