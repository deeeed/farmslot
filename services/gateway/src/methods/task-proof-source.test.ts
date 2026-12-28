// Proof counts for the commit under review only: real Git checkouts, the real recipe runner's
// summaries and engine ledger, read back through task.progress and the acceptance judge.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import {
  type ReadyGatePayload,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type Run,
} from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import '../runtime/mock-pty.test-support.js';

import { retainFixtureTask } from '../../../../packages/run-bundle/src/retained.test-support.js';
import * as realConfig from '../core/config.js';
import * as realFleetState from '../fleet/state.js';
import * as realRunStore from '../runs/store.js';

import { makeRun } from './run/test-fixtures.js';

const SLOT = 'slot-proof-source';
let repoRoot = '';
let run: Run;
let parent: Run | undefined;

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
    getRunWithArchived: async (id: string) => (id === parent?.id ? parent : undefined),
    getAllRunsWithArchived: async () => (parent ? [parent] : []),
    listRuns: () => ({ runs: [run] }),
  },
});

const { taskProgress } = await import('./task.js');
const { makeReadyGatePackage } = await import('../run-engine/test-fixtures.js');
const { acceptanceEvidenceGet } = await import('./acceptance-evidence.js');
const { collectRunGateReadiness } = await import('../run-engine/gate-prerequisites.js');
const { runBundleStore } = await import('../run-completion/retained-artifacts.js');
const { computeReadyGatePackageHash, sha256Text } =
  await import('../run-completion/ready-gate-package.js');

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

function openGate(headSha: string, payload: Partial<ReadyGatePayload> = {}): void {
  const prPackage = makeReadyGatePackage({ headSha });
  run.decisions = [
    {
      id: 'gate',
      type: 'engine_human_gate',
      title: 'Publish',
      description: 'Fixture gate',
      actions: [],
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'ready',
        prNumber: null,
        repo: null,
        branch: prPackage.branch,
        workerReport: '',
        diffStat: prPackage.diffStat,
        headSha,
        prPackage,
        ...payload,
      },
    },
  ];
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
  // Stale reviews do not change which commit is under review.
  openGate(head, { stale: true });
  assert.equal((await projected(taskDir)).verdict, 'weak');
  // Neither does approving the package while its publication is pending.
  run.decisions[0]!.resolvedAt = new Date().toISOString();
  run.engineState = {
    publishGate: {
      approvedPackageHash: makeReadyGatePackage().packageHash,
      publicationStatus: 'pending_publish',
    },
  };
  assert.equal((await projected(taskDir)).verdict, 'weak');
  // A gate resolved into more work no longer names the target: the worker will prove a new head.
  run.engineState = undefined;
  assert.equal((await projected(taskDir)).verdict, 'proven');
});

test('a blind trial keeps proof of its uncommitted output, but not of another commit', async (t) => {
  const { taskDir, baseline } = fixture(t);
  writeFileSync(path.join(repoRoot, 'app.txt'), 'uncommitted fix');
  await prove(taskDir);
  run.engineState = {
    evalExperiment: {
      experimentId: 'e',
      experimentKey: 'k',
      experimentManifestPath: '/eval/experiment.json',
      packagePath: '/eval/candidate.json',
      candidateStrategyFingerprint: 'f',
      trialId: 't',
      blind: {
        version: 1,
        baseSha: baseline,
        problemDigest: 'problem',
        forbiddenInputs: [],
        referenceCommits: [],
        referencePatchId: 'patch',
      },
    },
  };
  openGate(baseline);
  assert.equal((await projected(taskDir)).verdict, 'proven');
  assert.notEqual(await judged(t), 'stale');
  openGate(commit('unexpected commit'));
  assert.equal((await projected(taskDir)).verdict, 'weak');
});

test('a repair keeps a retained criterion only when its original ran on clean source', async (t) => {
  const { taskDir } = fixture(t);
  writeFileSync(path.join(repoRoot, 'app.txt'), 'uncommitted');
  await prove(taskDir);
  const runs = path.join(taskDir, 'artifacts/recipe-runs');
  const ledger = JSON.parse(ledgerText(taskDir));
  const originalId: string = ledger.recipeRunId;
  const head = commit('fix');
  // The package layout a repair writes: its own clean run, with the original beside it.
  const original = path.join(runs, 'attempt-2/comparison-dependencies', originalId);
  cpSync(path.join(runs, 'attempt-1'), original, { recursive: true });
  cpSync(path.join(runs, 'attempt-1/trace.json'), path.join(runs, 'attempt-2/trace.json'));
  const source = (dir: string, sourceCommit: string, sourceDirty: boolean) =>
    writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ sourceCommit, sourceDirty }));
  source(path.join(runs, 'attempt-2'), head, false);
  ledger.recipeRunId = 'repair';
  ledger.criteria[0].retainedFrom = originalId;
  ledger.criteria[0].evidence = ['artifacts/recipe-runs/attempt-2/trace.json'];
  writeFileSync(path.join(taskDir, 'artifacts/acceptance-status.json'), JSON.stringify(ledger));
  openGate(head);
  const row = await projected(taskDir);
  assert.equal(row.verdict, 'weak');
  assert.match(row.note!, /uncommitted changes/);
  assert.equal(await judged(t), 'stale');
  // The repair's own commit does not undo a clean original, which answers for its package head.
  const packageHead = git('rev-parse', 'HEAD~1');
  const scope = path.join(runs, 'attempt-2/repair-scope.json');
  const recordedAt = (headSha: string) =>
    writeFileSync(scope, JSON.stringify({ sources: [{ recipeRunId: originalId, headSha }] }));
  source(original, packageHead, false);
  recordedAt(packageHead);
  assert.equal((await projected(taskDir)).verdict, 'proven');
  // Proof the original package never selected, or whose package head is unknown, stays unproven.
  recordedAt(head);
  const other = await projected(taskDir);
  assert.equal(other.verdict, 'weak');
  assert.ok(other.note!.includes(packageHead.slice(0, 12)), other.note);
  assert.equal(await judged(t), 'stale');
  rmSync(scope);
  assert.match((await projected(taskDir)).note!, /names no commit/);
  recordedAt(packageHead);
  rmSync(path.join(original, 'summary.json'));
  assert.equal((await projected(taskDir)).verdict, 'weak');
});

test('a lost or damaged summary proves nothing, and an unreadable one leaves progress intact', async (t) => {
  const { taskDir } = fixture(t);
  await prove(taskDir);
  const summary = path.join(taskDir, 'artifacts/recipe-runs/attempt-1/summary.json');
  writeFileSync(summary, '{');
  assert.equal((await projected(taskDir)).verdict, 'weak');
  rmSync(summary);
  const lost = await projected(taskDir);
  assert.equal(lost.verdict, 'weak');
  assert.match(lost.note!, /summary is missing/);
  mkdirSync(summary);
  const result = await taskProgress({ slotId: SLOT, runId: run.id });
  assert.equal(result.structured?.completedSteps, 1);
  assert.equal(result.acceptanceStatus, undefined);
  assert.match(result.acceptanceStatusError!, /cannot check recipe proof source/);
});

/** A follow-up run of a published parent whose approved package holds this recorded proof. */
async function followUp(taskDir: string, headSha: string): Promise<void> {
  const attempt = 'artifacts/recipe-runs/attempt-1';
  const files = readdirSync(path.join(taskDir, attempt), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(taskDir, path.join(entry.parentPath, entry.name)));
  parent = run;
  Object.assign(parent, { status: 'done', ticketOrPr: 'owner/repo#210', prNumber: 210 });
  parent.taskFile = path.join(taskDir, 'TASK.md');
  const store = await runBundleStore(true);
  await retainFixtureTask(repoRoot, parent, store);
  const prPackage = makeReadyGatePackage({
    headSha,
    evidenceManifest: ['artifacts/acceptance-status.json', ...files].map((file) => ({
      path: file,
      purpose: 'evidence',
      sha256: sha256Text(readFileSync(path.join(taskDir, file), 'utf8')),
    })),
  });
  prPackage.artifactBundle = parent.artifactBundle;
  prPackage.packageHash = computeReadyGatePackageHash(prPackage);
  openGate(headSha, { repo: 'owner/repo', prPackage });
  parent.decisions[0]!.resolvedAt = new Date().toISOString();
  const { packageHash } = prPackage;
  parent.engineState = {
    publishGate: {
      approvedPackageHash: packageHash,
      publicationStatus: 'published_ready',
      prNumber: 210,
    },
  };

  const taskFile = 'temp/tasks/pr-complete/demo/TASK.md';
  const childDir = path.dirname(path.join(repoRoot, taskFile));
  mkdirSync(path.join(childDir, 'inputs'), { recursive: true });
  writeFileSync(path.join(childDir, 'CHECKLIST.md'), '- [x] **1. follow up**\n');
  const task = { acceptanceCriteria: [CRITERION] };
  writeFileSync(
    path.join(childDir, 'inputs/handoff.json'),
    JSON.stringify({ attemptId: 'child', flow: 'pr-complete', task }),
  );
  writeFileSync(
    path.join(childDir, 'inputs/worker-terminal-contract.json'),
    JSON.stringify({ schemaVersion: 1, flowType: 'pr-complete', acceptance: {} }),
  );
  run = makeRun({
    id: 'follow-up',
    project: 'demo',
    flowType: 'pr-complete',
    slotId: SLOT,
    parentRunId: parent.id,
    ticketOrPr: 'owner/repo#210',
    prNumber: 210,
    taskFile: path.join(repoRoot, taskFile),
    ticketData: {
      source: 'manual',
      title: 'Follow-up',
      description: '',
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
      comments: [],
      acceptanceCriteria: [CRITERION],
    },
  });
  await retainFixtureTask(repoRoot, run, store);
  run.taskFile = taskFile;
}

async function inherited() {
  const result = await taskProgress({ slotId: SLOT, runId: run.id });
  assert.equal(result.acceptanceStatusError, undefined);
  return result.acceptanceStatus?.criteria[0];
}

/** What the publish gate says about the evidence of the run whose approval these fixtures froze. */
async function gateEvidence() {
  const payload = parent!.decisions[0]!.payload;
  assert.ok(payload?.kind === 'ready' && payload.prPackage);
  const ledger = JSON.parse(ledgerText(path.dirname(parent!.taskFile!)));
  const { reasons } = await collectRunGateReadiness(parent!, payload.prPackage, {
    acceptance: async () => ({
      criteria: [{ id: 'AC-1', text: CRITERION }],
      ledger,
      issues: [],
    }),
    deterministic: async () => {},
    progress: async () => ({ kind: 'idle' as const }),
  });
  return reasons.filter(({ prerequisite }) => prerequisite === 'evidence');
}

test('the publish gate and inheritance accept proof only from the package head', async (t) => {
  t.after(() => {
    parent = undefined;
  });
  await t.test('clean and at the approved head', async (t) => {
    const { taskDir } = fixture(t);
    const head = commit('fix');
    await prove(taskDir);
    await followUp(taskDir, head);
    // The follow-up's own later commit is not what the parent proved.
    commit('follow-up');
    const row = await inherited();
    assert.equal(row?.verdict, 'proven');
    assert.equal(row?.inheritedFrom?.parentRunId, parent!.id);
    assert.deepEqual(await gateEvidence(), []);
  });
  await t.test('uncommitted changes', async (t) => {
    const { taskDir } = fixture(t);
    const head = commit('fix');
    writeFileSync(path.join(repoRoot, 'app.txt'), 'uncommitted');
    await prove(taskDir);
    await followUp(taskDir, head);
    assert.equal(await inherited(), undefined);
    const [reason, ...rest] = await gateEvidence();
    assert.equal(reason?.code, 'evidence-source-mismatch');
    assert.match(reason.message, /uncommitted changes.*AC-1/);
    assert.deepEqual(rest, []);
  });
  await t.test('another commit', async (t) => {
    const { taskDir, baseline } = fixture(t);
    await prove(taskDir);
    await followUp(taskDir, commit('fix'));
    assert.equal(await inherited(), undefined);
    const [reason] = await gateEvidence();
    assert.equal(reason?.code, 'evidence-source-mismatch');
    assert.ok(reason.message.includes(baseline.slice(0, 12)), reason.message);
  });
});
