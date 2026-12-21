// A lost worker against the real engine: a real tmux session (on a private server) is killed, the
// real monitor probes it, and the real watch engine follows the real run store. The blind trial's
// repo is isolated by the real blind-git.py and must come back with its slot released.
// Run from services/gateway: yarn test:blind-worker-loss-live
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  FLOW_STEPS,
  normalizeNativeSessionWatchCreate,
  PipelineSteps,
  type Run,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(os.tmpdir(), 'bwl-'));
const farm = path.join(root, 'farm');
for (const directory of ['pool', 'projects/demo', 'scripts', 'services/gateway', 'runs', 'home'])
  mkdirSync(path.join(farm, directory), { recursive: true });
writeFileSync(path.join(farm, 'CLAUDE.md'), '# Isolated lost-worker fixture\n');
writeFileSync(path.join(farm, 'scripts/dev.sh'), 'exit 1\n');
writeFileSync(path.join(farm, 'services/gateway/package.json'), '{}');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: farm,
  FARMSLOT_HOME: path.join(farm, 'home'),
  FARMSLOT_POOL_DIR: path.join(farm, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(farm, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(farm, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(farm, 'status.json'),
  TMUX_TMPDIR: root,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});
delete process.env.TMUX;
const tmux = (...args: string[]) => execFileSync('tmux', args, { encoding: 'utf8' });
after(() => {
  // The private server may already have exited with its last session.
  spawnSync('tmux', ['kill-server']);
  rmSync(root, { recursive: true, force: true });
});

const SESSION = '11111111-2222-4333-8444-555555555555';
const SLOTS = ['blind', 'normal'] as const;
const repoOf = (slot: string) => path.join(root, 'repos', slot);
const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const configured = (repo: string, key: string) => git(repo, 'config', '--default', '', key);

writeFileSync(
  path.join(farm, 'projects/demo/project.json'),
  JSON.stringify({
    name: 'demo',
    default_branch: 'main',
    hooks: {},
    monitoring: { poll_interval_min: 1 / 600 },
  }),
);
writeFileSync(
  path.join(farm, 'pool/localhost.json'),
  JSON.stringify({
    machine: 'localhost',
    project: 'demo',
    host: 'localhost',
    ssh_user: os.userInfo().username,
    platform: 'cli',
    slots: SLOTS.map((id) => ({ id, enabled: true, repo: repoOf(id), session: `bwl-${id}` })),
  }),
);
writeFileSync(
  path.join(farm, 'status.json'),
  JSON.stringify({
    slots: SLOTS.map((slot) => ({
      slot,
      lifecycle: 'busy',
      phase: 'working',
      agent: 'working',
      current_run_id: null,
      handoff_run_id: null,
      slot_epoch: 1,
    })),
  }),
);

const { buildBlindGitCommand } = await import('../evals/blind-git.js');
const { readSlotRow, updateSlotStatusIf } = await import('../core/index.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { observeRun, runTransition } = await import('../runs/store/run-observers.js');
const { SessionWatchEngine } = await import('../native-control/session-watches.js');
const { SessionWatchStore } = await import('../native-control/session-watches-store.js');
const { startRun } = await import('./orchestrator.js');
const { resolveMonitorDecision } = await import('./run-monitor.js');

function commit(repo: string, value: string): string {
  writeFileSync(path.join(repo, 'value.txt'), `${value}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', value);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A run whose worker is live in tmux, in the monitor step, with one artifact written so far. */
async function monitoredRun(slot: (typeof SLOTS)[number]) {
  const repo = repoOf(slot);
  const upstream = `${repo}.git`;
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', upstream]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  const baseSha = commit(repo, 'base');
  const reference = commit(repo, 'reference');
  git(repo, 'remote', 'add', 'origin', upstream);
  git(repo, 'push', '-q', 'origin', 'main');
  const run = createRun({ project: 'demo', flowType: 'dev', ticketOrPr: `EVAL-${slot}` });
  const relativeTask = `dev/${slot}`;
  const taskDir = path.join(farm, 'projects/demo/tasks', relativeTask);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Worker\n');
  const spec = {
    slotId: slot,
    slotEpoch: 1,
    repo,
    capsule: path.join(root, `capsule-${slot}`),
    runId: run.id,
    branch: 'eval/trial',
    baseSha,
    referenceCommits: [reference],
  };
  if (slot === 'blind') {
    execFileSync('bash', ['-c', buildBlindGitCommand('isolate', spec)]);
    assert.equal(configured(repo, 'farmslot.blindRun'), run.id, 'isolated before the loss');
  }
  const workerTask = path.join(repo, '.task', relativeTask);
  mkdirSync(path.join(workerTask, 'artifacts'), { recursive: true });
  writeFileSync(path.join(workerTask, 'artifacts/partial.md'), 'partial evidence\n');
  tmux('new-session', '-d', '-s', `bwl-${slot}`, 'sleep 600');
  const steps = FLOW_STEPS.dev;
  updateRun(run.id, {
    status: 'monitoring',
    slotId: slot,
    branch: spec.branch,
    taskFile: path.join(taskDir, 'TASK.md'),
    completionPolicy: 'artifact-only',
    metrics: { ...run.metrics, runner: 'codex', sessionTotalTokens: 42 },
    steps: steps.map((name, index) => ({
      name,
      status: index < steps.indexOf(PipelineSteps.MONITOR) ? 'done' : 'pending',
    })),
    ...(slot === 'blind'
      ? {
          engineState: {
            evalExperiment: {
              experimentId: 'loss',
              experimentKey: 'loss',
              experimentManifestPath: path.join(root, 'experiment.json'),
              packagePath: path.join(root, 'candidate.json'),
              candidateStrategyFingerprint: 'loss',
              trialId: run.id,
              blind: {
                version: 1,
                baseSha,
                problemDigest: 'problem',
                referenceCommits: [reference],
                referencePatchId: 'reference',
                forbiddenInputs: [],
                isolation: {
                  slotId: slot,
                  slotEpoch: 1,
                  capsulePath: spec.capsule,
                  verifiedAt: new Date().toISOString(),
                },
              },
            },
          },
        }
      : {}),
  });
  await updateSlotStatusIf(slot, () => true, { current_run_id: run.id });
  return { run, repo, upstream };
}

async function watchRun(run: Run) {
  const wakes: string[] = [];
  const engine = new SessionWatchEngine(
    new SessionWatchStore(path.join(root, `watches-${run.slotId ?? run.id}.json`)),
    {
      now: () => Date.now(),
      publish: () => {},
      readRun: async (id) => runTransition(getRun(id)!),
      readPr: async () => undefined,
      sendWake: async (_owner, { commandId, text }) => {
        wakes.push(text);
        return { commandId, queued: true, submitted: false, state: 'pending' };
      },
    },
    { observeRun },
  );
  after(() => engine.stop());
  const spec = normalizeNativeSessionWatchCreate(
    { sessionId: SESSION, watch: { kind: 'run', runId: run.id } },
    Date.now(),
  );
  assert.ok(spec.ok);
  await engine.create('owner', spec.value);
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await engine.settled();
  };
  return { wakes, settle };
}

test('a killed blind worker fails its run, frees its slot and wakes the watch', async () => {
  const { run, repo, upstream } = await monitoredRun('blind');
  const { wakes, settle } = await watchRun(run);
  tmux('kill-session', '-t', 'bwl-blind');
  await startRun(run.id);
  await settle();
  const ended = getRun(run.id)!;
  assert.equal(ended.status, 'failed');
  assert.equal(ended.error, 'Blind trial worker exited without a terminal signal (no-tmux)');
  assert.deepEqual(ended.decisions, [], 'nobody is asked');
  assert.deepEqual(
    wakes.map((text) => text.split(' (')[0]),
    [`[watch:run] run ${run.id} reached failed`],
  );
  assert.ok(
    ended.output?.artifactManifest.some((entry) => entry.path === 'artifacts/partial.md'),
    `partial artifact kept (${ended.output?.captureError ?? 'no capture error'})`,
  );
  assert.equal(ended.metrics.sessionTotalTokens, 42, 'recorded usage kept');
  assert.equal(configured(repo, 'farmslot.blindRun'), '', 'original Git is back');
  assert.equal(configured(repo, 'remote.origin.url'), upstream);
  const row = await readSlotRow('blind');
  assert.equal(row?.current_run_id ?? null, null, JSON.stringify(row));
  assert.equal(row?.lifecycle, 'ready', JSON.stringify(row));
  assert.ok(existsSync(repo));
});

test('a killed normal worker hands off to a person, and that decision wakes the watch', async () => {
  const { run } = await monitoredRun('normal');
  const { wakes, settle } = await watchRun(run);
  tmux('kill-session', '-t', 'bwl-normal');
  const driving = startRun(run.id);
  const deadline = Date.now() + 30_000;
  while (!getRun(run.id)!.decisions.length) {
    const { status, error } = getRun(run.id)!;
    assert.equal(status, 'monitoring', `ended without asking anyone: ${error}`);
    assert.ok(Date.now() < deadline, 'no handoff was raised');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await settle();
  const [decision] = getRun(run.id)!.decisions;
  assert.equal(decision?.type, 'monitor_interactive_handoff');
  assert.equal(wakes.length, 1);
  assert.match(wakes[0]!, /needs a decision: monitor_interactive_handoff "/);
  resolveMonitorDecision(decision!.id, 'abort');
  await driving;
  await settle();
  assert.equal(wakes.length, 1, 'the watch is one-shot');
});
