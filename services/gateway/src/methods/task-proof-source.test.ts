// Proof counts for the commit under review only: real Git checkouts, the real recipe runner's
// summaries and engine ledger, read back through task.progress and the acceptance judge.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type Run,
} from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import '../runtime/mock-pty.test-support.js';

import * as realConfig from '../core/config.js';
import * as realFleetState from '../fleet/state.js';
import * as realRunStore from '../runs/store.js';

import { makeRun } from './run/test-fixtures.js';

const SLOT = 'slot-proof-source';
let repoRoot = '';
let run: Run;

mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    resolveTaskPaths: async (slotId: string, taskFile: string) => {
      const taskDir = path.dirname(path.join(repoRoot, taskFile));
      return {
        vars: {
          remoteRepo: repoRoot,
          host: 'localhost',
          machine: 'local',
          sshTarget: '',
          slotId,
          projectName: 'demo',
        },
        taskDirName: 'temp',
        taskDir,
        taskMdPath: path.join(taskDir, 'TASK.md'),
        signalPath: path.join(taskDir, 'SIGNAL.json'),
      };
    },
  },
});
mock.module('../fleet/state.js', {
  namedExports: {
    ...realFleetState,
    loadFleetStatus: async () => ({
      slots: [{ slot: SLOT, taskFile: run.taskFile, currentRunId: run.id, lifecycle: 'busy' }],
    }),
  },
});
mock.module('../runs/store.js', {
  namedExports: {
    ...realRunStore,
    getRun: (id: string) => (id === run.id ? run : undefined),
    listRuns: () => ({ runs: [run] }),
  },
});

const { taskProgress } = await import('./task.js');
const { acceptanceEvidenceGet } = await import('./acceptance-evidence.js');

const CRITERION = 'The probe prints ready';

function git(...args: string[]): string {
  const config = ['core.hooksPath=/dev/null', 'commit.gpgsign=false', 'user.name=Fixture'];
  config.push('user.email=fixture@example.test');
  return execFileSync('git', [...config.flatMap((entry) => ['-c', entry]), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
}

function commit(content: string): string {
  writeFileSync(path.join(repoRoot, 'app.txt'), content);
  git('add', '.');
  git('commit', '-qm', content);
  return git('rev-parse', 'HEAD');
}

function fixture(t: TestContext) {
  repoRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'proof-source-')));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  git('init', '-q');
  writeFileSync(path.join(repoRoot, '.gitignore'), 'temp/\n');
  const baseline = commit('baseline');
  const taskFile = 'temp/tasks/dev/demo/TASK.md';
  const taskDir = path.dirname(path.join(repoRoot, taskFile));
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [x] **1. prove it**\n');
  writeFileSync(
    path.join(taskDir, 'inputs/handoff.json'),
    JSON.stringify({ attemptId: 'run', flow: 'dev', task: { acceptanceCriteria: [CRITERION] } }),
  );
  run = makeRun({ project: 'demo', flowType: 'dev', slotId: SLOT, taskFile });
  return { baseline, taskDir };
}

/** One real recipe run bound to the task: the engine writes the summary, claims and task ledger. */
async function prove(taskDir: string): Promise<void> {
  const action = (description: string, fields: string[], example: Record<string, unknown>) => ({
    description,
    schema: {
      type: 'object',
      properties: Object.fromEntries(fields.map((field) => [field, { type: 'string' }])),
      required: fields,
      additionalProperties: false,
    },
    examples: [{ intent: description, next: 'done', ...example }],
  });
  const runner = createRecipeRunner({
    actionManifest: {
      $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
      actions: {
        command: action('Run a command.', ['cmd'], { action: 'command', cmd: 'true' }),
        assert_output: action('Check output.', ['source', 'contains'], {
          action: 'assert_output',
          source: 'probe',
          contains: 'ready',
        }),
        end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
      },
    },
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'proof source test' },
  });
  const result = await runner.run({
    recipeDocument: {
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      proofTargets: [{ id: 'AC-1', claim: CRITERION, proofMode: 'state' }],
      workflow: {
        entry: 'probe',
        nodes: {
          probe: { action: 'command', cmd: 'printf ready', intent: 'Probe.', next: 'check' },
          check: {
            action: 'assert_output',
            source: 'probe',
            contains: 'ready',
            intent: 'Confirm the output.',
            proves: ['AC-1'],
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    },
    projectRoot: repoRoot,
    artifactsDir: path.join(taskDir, 'artifacts/recipe-runs/attempt-1'),
    env: { RECIPE_TASK_DIR: taskDir },
    recordVideo: false,
    recordingReason: 'The fixture captures no media.',
  });
  assert.equal(result.status, 'pass');
  const recorded = JSON.parse(ledgerText(taskDir));
  assert.equal(recorded.criteria[0].verdict, 'proven', 'the engine itself records proven');
}

const ledgerText = (taskDir: string) =>
  readFileSync(path.join(taskDir, 'artifacts/acceptance-status.json'), 'utf8');

function openGate(headSha: string): void {
  // Only the fields the projection reads; the gate payload is otherwise irrelevant here.
  run.decisions = [
    { id: 'gate', type: 'engine_human_gate', payload: { kind: 'ready', prPackage: { headSha } } },
  ] as unknown as Run['decisions'];
}

async function projected(taskDir: string) {
  const before = ledgerText(taskDir);
  const { acceptanceStatus } = await taskProgress({ slotId: SLOT, runId: run.id });
  assert.equal(ledgerText(taskDir), before, 'the recorded ledger is not rewritten');
  return acceptanceStatus!.criteria[0]!;
}

async function judged(t: TestContext) {
  const previous = process.env.FARMSLOT_ACCEPTANCE_EVIDENCE_ENABLED;
  process.env.FARMSLOT_ACCEPTANCE_EVIDENCE_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_ACCEPTANCE_EVIDENCE_ENABLED;
    else process.env.FARMSLOT_ACCEPTANCE_EVIDENCE_ENABLED = previous;
  });
  return (await acceptanceEvidenceGet({ runId: run.id, criterionId: 'AC-1' })).reason;
}

test('a clean run on the reviewed commit stays proven', async (t) => {
  const { taskDir } = fixture(t);
  const head = commit('fix');
  await prove(taskDir);
  openGate(head);
  const row = await projected(taskDir);
  assert.equal(row.verdict, 'proven');
  assert.equal(row.note, undefined);
  assert.notEqual(await judged(t), 'stale');
});

test('a run on a checkout with uncommitted changes is not proven', async (t) => {
  const { taskDir } = fixture(t);
  const head = commit('fix');
  writeFileSync(path.join(repoRoot, 'app.txt'), 'uncommitted');
  await prove(taskDir);
  openGate(head);
  const row = await projected(taskDir);
  assert.equal(row.verdict, 'weak');
  assert.match(row.note!, /uncommitted changes/);
  assert.equal(await judged(t), 'stale');
  // Dirty proof names no commit at all, so it needs no open gate to be refused.
  run.decisions = [];
  assert.equal((await projected(taskDir)).verdict, 'weak');
});

test('a run on the baseline does not prove the reviewed commit', async (t) => {
  const { taskDir, baseline } = fixture(t);
  await prove(taskDir);
  const head = commit('fix');
  openGate(head);
  const row = await projected(taskDir);
  assert.equal(row.verdict, 'weak');
  assert.ok(row.note!.includes(baseline.slice(0, 12)) && row.note!.includes(head.slice(0, 12)));
  assert.equal(await judged(t), 'stale');
  // A resolved gate on a live run no longer names the target: the worker may prove a new head.
  run.decisions[0]!.resolvedAt = new Date().toISOString();
  assert.equal((await projected(taskDir)).verdict, 'proven');
});

test('a blind trial keeps proof of its uncommitted output, but not of another commit', async (t) => {
  const { taskDir, baseline } = fixture(t);
  writeFileSync(path.join(repoRoot, 'app.txt'), 'uncommitted fix');
  await prove(taskDir);
  run.engineState = {
    evalExperiment: { blind: { baseSha: baseline } },
  } as unknown as Run['engineState'];
  openGate(baseline);
  assert.equal((await projected(taskDir)).verdict, 'proven');
  assert.notEqual(await judged(t), 'stale');
  openGate(commit('unexpected commit'));
  assert.equal((await projected(taskDir)).verdict, 'weak');
});

test('a summary that no longer parses proves nothing', async (t) => {
  const { taskDir } = fixture(t);
  await prove(taskDir);
  writeFileSync(path.join(taskDir, 'artifacts/recipe-runs/attempt-1/summary.json'), '{');
  assert.equal((await projected(taskDir)).verdict, 'weak');
});
