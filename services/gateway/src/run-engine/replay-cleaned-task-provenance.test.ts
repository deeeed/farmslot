import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { buildHandoffMetadata, builtinTerminalContract, taskInit } from '@farmslot/agent-runtime';
import type { ExecResult, Run } from '@farmslot/protocol';

import {
  retainTaskExecution,
  verifyTaskExecutionProvenance,
} from '../../../../packages/agent-runtime/src/task-init/execution-provenance.js';
import type { SlotVars } from '../core/config.js';
import { seedRunnerObservabilityFixture } from '../node-support/support-test-fixtures.js';
import type { HostedTaskInput } from '../tasks/hosted-task-init.js';

const executeFile = promisify(execFile);
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'replay-cleaned-provenance-')));
const project = 'replay-fixture';
const slotA = 'replay-slot-a';
const slotB = 'replay-slot-b';
const repoA = path.join(root, 'slot-a');
const repoB = path.join(root, 'slot-b');
const origin = path.join(root, 'origin.git');
const environment = {
  FARMSLOT_ROOT: root,
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'fixture-status.json'),
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  NODE_TEST_CONTEXT: '1',
};
const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
Object.assign(process.env, environment);

for (const dir of ['scripts', 'services/gateway', 'pool', 'home', 'runs'])
  mkdirSync(path.join(root, dir), { recursive: true });
mkdirSync(path.join(root, 'projects', project, 'templates/worker'), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Disposable replay provenance fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
await seedRunnerObservabilityFixture(root);

const distributionRoot = path.join(root, 'installed-cli');
const executable = path.join(distributionRoot, 'bin/farmslot.mjs');
mkdirSync(path.dirname(executable), { recursive: true });
writeFileSync(executable, '#!/usr/bin/env node\nconsole.log("1.0.0");\n');
writeFileSync(
  path.join(distributionRoot, 'package.json'),
  JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
);

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const author = path.join(root, 'author');
git(root, 'init', '-q', '-b', 'main', author);
git(author, 'config', 'user.name', 'Fixture');
git(author, 'config', 'user.email', 'fixture@example.invalid');
git(author, 'config', 'commit.gpgsign', 'false');
writeFileSync(path.join(author, 'seed.txt'), 'seed\n');
git(author, 'add', '.');
git(author, 'commit', '-qm', 'test: seed');
execFileSync('git', ['clone', '-q', '--bare', author, origin]);
execFileSync('git', ['clone', '-q', origin, repoA]);
execFileSync('git', ['clone', '-q', origin, repoB]);
git(repoA, 'config', 'commit.gpgsign', 'false');
git(repoB, 'config', 'commit.gpgsign', 'false');

writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    repo_url: 'https://example.invalid/app.git',
    default_branch: 'main',
    paths: { artifact_dir: 'temp/tasks' },
    hooks: {},
    execution_templates: { sources: [] },
    prepare: { default_profile: 'git-only', profiles: { 'git-only': { phases: ['git'] } } },
  }),
);
writeFileSync(
  path.join(root, 'projects', project, 'templates/worker/dev.md'),
  '---\nplatforms: [cli]\n---\n# Worker: dev\n\n- [ ] 1. Implement the change.\n- [ ] 2. Validate it.\n',
);
writeFileSync(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'fixture',
    host: 'localhost',
    project,
    platform: 'cli',
    slots: [
      { id: slotA, repo: repoA, session: slotA, resources: {} },
      { id: slotB, repo: repoB, session: slotB, resources: {} },
    ],
  }),
);
writeFileSync(
  environment.FARMSLOT_TEST_STATUS_FILE,
  JSON.stringify({
    checked_at: new Date().toISOString(),
    slots: [slotA, slotB].map((slot) => ({
      slot,
      machine: 'fixture',
      project,
      platform: 'cli',
      branch: 'main',
      lifecycle: 'ready',
      agent: 'idle',
      current_run_id: null,
      enabled: true,
      health: { ssh: 'LOCAL' },
    })),
  }),
);

async function slotExec(vars: SlotVars, command: string): Promise<ExecResult> {
  if (command.includes('TMUX_BIN') || /\btmux\b/.test(command))
    return { exitCode: 1, stdout: '', stderr: 'fixture has no tmux server' };
  try {
    const result = await executeFile('bash', ['-c', command], {
      cwd: vars.remoteRepo,
      timeout: 30_000,
    });
    return { ...result, exitCode: 0 };
  } catch (error) {
    const result = error as Error & { stdout?: string; stderr?: string; code?: number };
    if (typeof result.code !== 'number') throw error;
    return { exitCode: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
}

const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', { namedExports: { ...realExec, execOnSlot: slotExec } });
const realCore = await import('../core/index.js');
mock.module('../core/index.js', { namedExports: { ...realCore, execOnSlot: slotExec } });

const verifiedDirs: string[] = [];
let dispatchSawReceipt = false;
const stopAtDispatch = new Error('Fixture stops at dispatchExecute');

const hosted = await import('../tasks/hosted-task-init.js');
mock.module('../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    initializeHostedTaskOnSlot: async (
      _slot: SlotVars,
      gatewayTaskDir: string,
      input: HostedTaskInput,
    ) => {
      const result = await taskInit({
        ...input.task,
        template: { sources: [], selection: input.template },
      });
      const receipt = retainTaskExecution(input.task.taskDir, {
        executable,
        packageRoot: distributionRoot,
        distributionRoot,
        bindingIdentity: null,
        inputs: [],
        selectedConfiguration: JSON.stringify({ identity: null, project }),
      });
      writeFileSync(
        path.join(input.task.taskDir, 'mark'),
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
          `exec '${receipt.resolvedExecutable.replace(/'/g, `'"'"'`)}' task mark "$DIR" "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      await cp(input.task.taskDir, gatewayTaskDir, { recursive: true });
      return result.executionTemplate;
    },
    verifyHostedTaskOnSlot: async (_slot: SlotVars, taskDir: string) => {
      try {
        verifyTaskExecutionProvenance(taskDir, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? `${error.code}: `
            : '';
        throw new Error(`Retained task verification refused: ${code}${message}`, { cause: error });
      }
      verifiedDirs.push(taskDir);
    },
  },
});

const realRemoteProbes = await import('./remote-probes.js');
mock.module('./remote-probes.js', {
  namedExports: { ...realRemoteProbes, probeRemotePath: async () => ({ ok: true }) },
});
const realSlotMethods = await import('../methods/slot/index.js');
mock.module('../methods/slot.js', {
  namedExports: {
    ...realSlotMethods,
    slotPrepare: async () => ({ prepared: true, requestId: 'fixture-prepare' }),
  },
});

const realDispatch = await import('../methods/dispatch.js');
mock.module('../methods/dispatch.js', {
  namedExports: {
    ...realDispatch,
    dispatchExecute: async (params: Parameters<typeof realDispatch.dispatchExecute>[0]) => {
      const workerDir = workerTaskDirFor(params.taskFile, params.slotId === slotB ? repoB : repoA);
      dispatchSawReceipt = existsSync(path.join(workerDir, 'artifacts/harness-provenance.json'));
      throw stopAtDispatch;
    },
  },
});

const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { executeWriteTaskStep } = await import('./task-steps.js');
const { executeDispatchStep, executePrepareStep } = await import('./dispatch-lifecycle-steps.js');
const { completeRunTaskInitialization } = await import('./task-sync.js');
const { captureRunOutput } = await import('../run-completion/output.js');

after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const budget = { timeout: 120_000 };

function workerTaskDirFor(taskFile: string, slotRepo = repoA): string {
  return path.join(
    slotRepo,
    'temp/tasks',
    path.basename(path.dirname(path.dirname(taskFile))),
    path.basename(path.dirname(taskFile)),
  );
}

function createDevRun(t: TestContext, ticket: string, slotId = slotA): Run {
  const run = createRun({
    flowType: 'dev',
    project,
    ticketOrPr: ticket,
    slotId,
    mode: 'autonomous',
    branch: `feat/${ticket.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
    prepareProfile: 'git-only',
    ticketData: {
      source: 'manual',
      title: `Task ${ticket}`,
      description: 'Replay provenance regression fixture',
      acceptanceCriteria: ['Replaying after slot cleanup restores and verifies provenance'],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  });
  updateRun(run.id, { summary: `Task ${ticket}` });
  t.after(async () => {
    if (getRun(run.id)) {
      updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
      await deleteRun(run.id);
    }
  });
  return run;
}

async function claimFor(slotId: string, runId: string) {
  const { updateSlotStatusIf } = await import('../core/state.js');
  await updateSlotStatusIf(slotId, () => true, { current_run_id: runId });
}

async function writeTask(runId: string) {
  return executeWriteTaskStep(runId, getRun(runId)!, {
    broadcastFn: () => undefined,
    stepPartialIO: new Map(),
  });
}

async function prepare(runId: string, skipPrepare = false) {
  const run = getRun(runId)!;
  await claimFor(run.slotId!, runId);
  return executePrepareStep(runId, {
    activeMonitors: new Map(),
    broadcastFn: () => undefined,
    getRunFlags: () => (skipPrepare ? { skipPrepare: true } : undefined),
    normalizeEvalReplayForTaskWrite: async (_id, current) => current,
    stepPartialIO: new Map(),
  });
}

async function initializeRunOnSlotA(t: TestContext, ticket: string) {
  const run = createDevRun(t, ticket, slotA);
  await writeTask(run.id);
  await prepare(run.id, true);
  const current = getRun(run.id)!;
  const taskFile = current.taskFile!;
  const gatewayTaskDir = path.dirname(taskFile);
  const slotTaskDir = workerTaskDirFor(taskFile, repoA);
  assert.deepEqual(current.engineState?.taskInit, { taskFile, status: 'initialized' });
  assert.equal(existsSync(path.join(slotTaskDir, 'artifacts/harness-provenance.json')), true);
  assert.equal(existsSync(path.join(gatewayTaskDir, 'artifacts/harness-provenance.json')), true);
  return { run: current, taskFile, gatewayTaskDir, slotTaskDir };
}

test(
  'replayed prepare restores and verifies harness-provenance.json after dispatch failure cleaned the slot task dir',
  budget,
  async (t) => {
    const { run, taskFile, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-1');

    // Simulate dispatch failing at before-worker-launch and slot release running `rm -rf <slot>/temp/tasks/<rel>`.
    await rm(slotTaskDir, { recursive: true, force: true });
    assert.equal(existsSync(slotTaskDir), false);

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(path.join(slotTaskDir, 'artifacts/harness-provenance.json')), true);
    assert.equal(
      readFileSync(path.join(slotTaskDir, 'TASK.md'), 'utf8'),
      readFileSync(taskFile, 'utf8'),
    );
    assert.equal(
      readFileSync(path.join(slotTaskDir, 'inputs/recipe-binding.json'), 'utf8'),
      readFileSync(path.join(gatewayTaskDir, 'inputs/recipe-binding.json'), 'utf8'),
    );
    assert.notEqual(statSync(path.join(slotTaskDir, 'mark')).mode & 0o111, 0);
    // Double-check real cryptographic verification directly.
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'replayed prepare restores harness-provenance.json from the retained artifact bundle when gateway artifacts were pruned',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-2');
    await captureRunOutput(run.id, false, true);
    assert.ok(getRun(run.id)?.artifactBundle, 'fixture must record a retained bundle');

    await rm(path.join(gatewayTaskDir, 'artifacts'), { recursive: true, force: true });
    await rm(slotTaskDir, { recursive: true, force: true });
    assert.equal(existsSync(path.join(gatewayTaskDir, 'artifacts/harness-provenance.json')), false);
    assert.equal(existsSync(slotTaskDir), false);

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(path.join(slotTaskDir, 'artifacts/harness-provenance.json')), true);
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'replayed dispatch directly restores and verifies a cleaned own-run task dir before dispatchExecute',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-3');
    await rm(slotTaskDir, { recursive: true, force: true });
    assert.equal(existsSync(slotTaskDir), false);

    dispatchSawReceipt = false;
    const beforeVerifies = verifiedDirs.length;
    await claimFor(slotA, run.id);
    await assert.rejects(
      executeDispatchStep(run.id, 0, {
        stepPartialIO: new Map(),
        blockedRunError: (message) => new Error(message),
      }),
      (error) => error === stopAtDispatch,
    );

    assert.equal(dispatchSawReceipt, true);
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'replayed prepare preserves newer worker documents when the slot task dir is still intact',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-4');
    await writeFile(path.join(slotTaskDir, 'TASK.md'), '# Worker updated notes\n');

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(
      readFileSync(path.join(slotTaskDir, 'TASK.md'), 'utf8'),
      '# Worker updated notes\n',
    );
  },
);

test(
  'tampered gateway harness-provenance.json fails closed before writing anything to a cleaned slot',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-5');
    const receiptPath = path.join(gatewayTaskDir, 'artifacts/harness-provenance.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    receipt.entrySha256 = '0'.repeat(64);
    await writeFile(receiptPath, JSON.stringify(receipt));
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(prepare(run.id, true), /task receipt differs from its producer-owned pin/);
    assert.equal(existsSync(slotTaskDir), false, 'tampered receipt must not stage files to slot');
  },
);

test(
  'tampered slot harness-provenance.json on an intact slot fails closed without overwriting',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-6');
    const slotReceiptPath = path.join(slotTaskDir, 'artifacts/harness-provenance.json');
    const receipt = JSON.parse(readFileSync(slotReceiptPath, 'utf8')) as Record<string, unknown>;
    receipt.entrySha256 = 'f'.repeat(64);
    await writeFile(slotReceiptPath, JSON.stringify(receipt));

    await assert.rejects(
      prepare(run.id, true),
      /Retained task verification refused: TASK_PROVENANCE_INVALID/,
    );
  },
);

test(
  'deleting only harness-provenance.json while leaving mark on the slot fails closed',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-7');
    await rm(path.join(slotTaskDir, 'artifacts/harness-provenance.json'));
    assert.equal(existsSync(path.join(slotTaskDir, 'mark')), true);

    await assert.rejects(prepare(run.id, true), /Retained task verification refused: ENOENT:/);
  },
);

test(
  'tampered gateway inputs/recipe-binding.json fails closed, keeps sentinel, and recovers after repair',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-8');
    const bindingPath = path.join(gatewayTaskDir, 'inputs/recipe-binding.json');
    const originalBinding = readFileSync(bindingPath, 'utf8');
    const sentinel = path.join(
      path.dirname(slotTaskDir),
      `.restore-${path.basename(slotTaskDir)}.json`,
    );
    await writeFile(bindingPath, JSON.stringify({ identity: null, project, tampered: true }));
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(
      prepare(run.id, true),
      /Retained task verification refused: TASK_INPUT_CHANGED/,
    );
    assert.equal(
      existsSync(sentinel),
      true,
      'sentinel must stay on disk until verification passes',
    );

    // Repairing the gateway input allows the next replay to restage and converge cleanly.
    await writeFile(bindingPath, originalBinding);
    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(sentinel), false, 'sentinel must be cleared after verified recovery');
  },
);

test(
  'replaying onto a different slot checkout refuses before staging any files',
  budget,
  async (t) => {
    const { run, taskFile } = await initializeRunOnSlotA(t, 'RP-9');
    const slotBTaskDir = workerTaskDirFor(taskFile, repoB);
    assert.equal(existsSync(slotBTaskDir), false);
    updateRun(run.id, { slotId: slotB });
    await claimFor(slotB, run.id);

    await assert.rejects(
      completeRunTaskInitialization(run.id),
      /can only be re-activated on that checkout/,
    );
    assert.equal(existsSync(slotBTaskDir), false, 'relocated replay must not write to other slot');
  },
);

test(
  'restoring onto a slot no longer owned by the run aborts before staging any files',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-12');
    await rm(slotTaskDir, { recursive: true, force: true });
    await claimFor(slotA, 'another-owner-run');

    await assert.rejects(completeRunTaskInitialization(run.id), /no longer owns/);
    assert.equal(existsSync(slotTaskDir), false, 'unowned slot must not receive restored files');
  },
);

test(
  'restoring onto a slot marked releasing aborts before staging any files',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-16');
    await rm(slotTaskDir, { recursive: true, force: true });
    const { updateSlotStatusIf } = await import('../core/state.js');
    await updateSlotStatusIf(slotA, () => true, { current_run_id: run.id, phase: 'releasing' });
    t.after(async () => {
      await updateSlotStatusIf(slotA, () => true, { phase: null });
    });

    await assert.rejects(completeRunTaskInitialization(run.id), /no longer owns/);
    assert.equal(existsSync(slotTaskDir), false, 'releasing slot must not receive restored files');
  },
);

test(
  'missing mark without a restore sentinel preserves surviving worker documents and still verifies',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-13');
    await writeFile(path.join(slotTaskDir, 'TASK.md'), '# Worker edited task\n');
    await rm(path.join(slotTaskDir, 'mark'));

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(
      readFileSync(path.join(slotTaskDir, 'TASK.md'), 'utf8'),
      '# Worker edited task\n',
      'surviving worker edits must not be overwritten when only mark is missing',
    );
    assert.equal(existsSync(path.join(slotTaskDir, 'mark')), false);
  },
);

test(
  'interrupted restore marked with the sibling sentinel resumes cleanly even after empty-dir creation',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-14');
    await rm(slotTaskDir, { recursive: true, force: true });
    const sentinel = path.join(
      path.dirname(slotTaskDir),
      `.restore-${path.basename(slotTaskDir)}.json`,
    );
    mkdirSync(slotTaskDir, { recursive: true });
    await writeFile(sentinel, JSON.stringify({ runId: run.id }));

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(sentinel), false);
    assert.equal(existsSync(path.join(slotTaskDir, 'artifacts/harness-provenance.json')), true);
    assert.equal(existsSync(path.join(slotTaskDir, 'mark')), true);
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'initialized run with skillsSourceOverride restores and verifies cleanly after slot cleanup',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-17');
    updateRun(run.id, {
      skillsSourceOverride: {
        mode: 'path',
        resolvedSha: 'b'.repeat(40),
        resolvedPath: '/tmp/example-skills-snapshot',
        digest: 'a'.repeat(64),
        dirty: false,
      },
    });
    await rm(slotTaskDir, { recursive: true, force: true });

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'intact slot task dir stays independent of an offline artifact archive on prepare and dispatch',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-15');
    await captureRunOutput(run.id, false, true);
    const offlineBundle = getRun(run.id)!.artifactBundle!;
    // Simulate pruned gateway receipt + offline bundle store while the slot retains its valid copy.
    await rm(path.join(gatewayTaskDir, 'artifacts'), { recursive: true, force: true });
    updateRun(run.id, {
      artifactBundle: { ...offlineBundle, storeId: 'offline-archive-store-missing' },
      output: undefined,
    });

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);

    dispatchSawReceipt = false;
    await claimFor(slotA, run.id);
    await assert.rejects(
      executeDispatchStep(run.id, 0, {
        stepPartialIO: new Map(),
        blockedRunError: (message) => new Error(message),
      }),
      (error) => error === stopAtDispatch,
    );
    assert.equal(dispatchSawReceipt, true);
  },
);

test(
  'foreign task dir with skipPrepare and a cleaned slot is never restored and fails closed',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-10');
    const foreignHandoff = buildHandoffMetadata({
      attemptId: 'other-run-attempt',
      surface: 'farmslot',
      project,
      flow: 'dev',
      title: 'Foreign task',
      sourceKind: 'text',
      terminalContract: builtinTerminalContract('dev'),
    });
    await writeFile(
      path.join(gatewayTaskDir, 'inputs/handoff.json'),
      JSON.stringify(foreignHandoff),
    );
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(prepare(run.id, true), /Retained task verification refused: ENOENT:/);
    assert.equal(existsSync(slotTaskDir), false, 'foreign task dir must not be restored');
  },
);

test(
  'released node installation pin with a cleaned slot fails closed before staging',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-11');
    const receipt = JSON.parse(
      readFileSync(path.join(gatewayTaskDir, 'artifacts/harness-provenance.json'), 'utf8'),
    ) as { pin: string };
    await rm(receipt.pin, { recursive: true, force: true });
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(prepare(run.id, true), /ENOENT/);
    assert.equal(existsSync(slotTaskDir), false);
  },
);

test(
  'repinned task on the node refuses restoring a stale gateway mirror after slot cleanup',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-17');
    const receipt = JSON.parse(
      readFileSync(path.join(gatewayTaskDir, 'artifacts/harness-provenance.json'), 'utf8'),
    ) as { pin: string };
    const authority = JSON.parse(
      readFileSync(path.join(receipt.pin, 'provenance.json'), 'utf8'),
    ) as { taskDir: string };
    const repinnedDir = path.join(path.dirname(receipt.pin), 'repin-newer-pin');
    await mkdir(repinnedDir, { recursive: true });
    await writeFile(
      path.join(repinnedDir, 'provenance.json'),
      JSON.stringify({
        taskDir: authority.taskDir,
        previousPin: receipt.pin,
        receipt: { ...receipt, pin: repinnedDir },
      }),
    );
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(prepare(run.id, true), /superseded by repin/);
    assert.equal(
      existsSync(slotTaskDir),
      false,
      'stale gateway mirror must not be staged after repin',
    );
  },
);

test(
  'missing gateway mark refuses restore and keeps sentinel until mark is restored',
  budget,
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-18');
    const gatewayMarkPath = path.join(gatewayTaskDir, 'mark');
    const originalMark = readFileSync(gatewayMarkPath, 'utf8');
    const sentinel = path.join(
      path.dirname(slotTaskDir),
      `.restore-${path.basename(slotTaskDir)}.json`,
    );
    await rm(gatewayMarkPath);
    await rm(slotTaskDir, { recursive: true, force: true });

    await assert.rejects(prepare(run.id, true), /missing its checklist marker \(mark\)/);
    assert.equal(existsSync(sentinel), true, 'sentinel must remain after missing-mark refusal');

    await writeFile(gatewayMarkPath, originalMark, { mode: 0o755 });
    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(sentinel), false);
    assert.equal(existsSync(path.join(slotTaskDir, 'mark')), true);
  },
);

test(
  'interrupted local restore with a truncated provenance artifact repairs cleanly on retry',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-19');
    await rm(slotTaskDir, { recursive: true, force: true });
    await mkdir(path.join(slotTaskDir, 'artifacts'), { recursive: true });
    await writeFile(path.join(slotTaskDir, 'artifacts/harness-provenance.json'), '{"trunc');
    const sentinel = path.join(
      path.dirname(slotTaskDir),
      `.restore-${path.basename(slotTaskDir)}.json`,
    );
    await writeFile(sentinel, JSON.stringify({ runId: run.id }));

    const beforeVerifies = verifiedDirs.length;
    await prepare(run.id, true);

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(existsSync(sentinel), false);
    const repaired = JSON.parse(
      readFileSync(path.join(slotTaskDir, 'artifacts/harness-provenance.json'), 'utf8'),
    ) as { pin?: string };
    assert.equal(typeof repaired.pin, 'string');
  },
);

test(
  'restore serializes with the slot snapshot write fence lock when release claims the slot',
  budget,
  async (t) => {
    const { run, slotTaskDir } = await initializeRunOnSlotA(t, 'RP-20');
    await rm(slotTaskDir, { recursive: true, force: true });
    const { withSlotSnapshotWriteFenceLock } = await import('../review/snapshot-write-fence.js');
    const { updateSlotStatusIf } = await import('../core/state.js');
    t.after(async () => {
      await updateSlotStatusIf(slotA, () => true, { phase: null });
    });

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      lockEntered = resolve;
    });

    const releaseSim = withSlotSnapshotWriteFenceLock(slotA, async () => {
      lockEntered();
      await lockHeld;
      await updateSlotStatusIf(slotA, () => true, { current_run_id: run.id, phase: 'releasing' });
    });
    await entered;

    const restoreAttempt = completeRunTaskInitialization(run.id);
    // Give restore a turn to reach the write-fence lock before release transitions the slot.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(existsSync(slotTaskDir), false, 'restore must wait for write-fence lock');
    releaseLock();
    await releaseSim;

    await assert.rejects(restoreAttempt, /no longer owns/);
    assert.equal(
      existsSync(slotTaskDir),
      false,
      'restore must not write after release fences slot',
    );
  },
);
