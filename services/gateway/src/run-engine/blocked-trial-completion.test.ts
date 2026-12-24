// A trial whose worker blocked before editing (runs 41a2fdfd and 0a63826e). Real slot config, Git
// checkout, frozen task contract and receipt checker; nothing is mocked.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { EvalBlindTrial } from '@farmslot/protocol';

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'blocked-trial-')));
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
after(() => rm(root, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');
const { createRun, getRun, updateRun, updateRunStep } = await import('../runs/store.js');
const { getOrchestratorTaskRoot } = await import('../core/config.js');
const { completedRunOutcome } = await import('../evals/blocked-first-output.js');
const { firstOutputFixture } = await import('../evals/first-output.test-support.js');
const { freezeEvalFirstOutputPackage, readEvalExperimentManifest, readResultPackageManifest } =
  await import('../evals/package-store.js');
const { captureRunOutput } = await import('../run-completion/output.js');
const { reasonsBlockedWorkerOwes } = await import('./blocked-output-reasons.js');
const { assertRunGateReady, RunGateNotReadyError } = await import('./gate-prerequisites.js');
const { executeCompleteStep } = await import('./post-dispatch-steps.js');
const { getDiffStat } = await import('./task-artifacts.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');
const { deterministicChecks } = createRequire(import.meta.url)(
  '@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs',
) as {
  deterministicChecks: { execute: (dir: string, checklist: string, step: number) => boolean };
};

const PROJECT = 'blocked-trial';
const SLOT = 'blocked-trial-1';
const BLOCKER = 'Step 9: the assigned build has a non-loopback analytics URL. No product edits.';
const repo = path.join(root, 'repo');
const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
      ...['-c', 'commit.gpgsign=false', ...args],
    ],
    { cwd: repo, encoding: 'utf8', stdio: 'pipe' },
  ).trim();

for (const dir of ['pool', `projects/${PROJECT}`, 'repo'])
  await mkdir(path.join(root, dir), { recursive: true });
git('init', '-qb', 'main');
await writeFile(path.join(repo, '.gitignore'), '.agent/\n.task/\n');
await writeFile(path.join(repo, 'source.ts'), 'export const answer = 1;\n');
git('add', '.');
git('commit', '-qm', 'test: fixture');
const baseSha = git('rev-parse', 'HEAD');
git('init', '-q', '--bare', '../origin.git');
git('remote', 'add', 'origin', '../origin.git');
git('push', '-q', 'origin', 'main');
await writeFile(
  path.join(root, 'projects', PROJECT, 'project.json'),
  JSON.stringify({
    name: PROJECT,
    default_branch: 'main',
    paths: { runtime_dir: '.agent', artifact_dir: '.task' },
    hooks: {},
  }),
);
await writeFile(
  path.join(root, 'pool/fixture.json'),
  JSON.stringify({
    machine: hostname(),
    host: 'localhost',
    ssh_user: userInfo().username,
    os: process.platform,
    platform: 'cli',
    project: PROJECT,
    slots: [{ id: SLOT, enabled: true, mode: 'dispatch', repo, session: SLOT }],
  }),
);

/** The engine's own ports, with the real diff reader; COMPLETE uses none of the gate ones. */
const completeContext: Parameters<typeof executeCompleteStep>[1] = {
  activeMonitors: new Map(),
  blockedRunError: (message, reason) => new Error(`${reason}: ${message}`),
  broadcastFn: () => {},
  createEngineDecision: async () => assert.fail('a blocked trial waits for nobody'),
  executeNoChangeGate: async () => {},
  executePublishGateReviewPlan: async () => assert.fail('a blocked trial has no gate review'),
  executeReadyGate: async () => assert.fail('a blocked trial has no gate'),
  executeReviewGate: async () => {},
  getDiffStat,
  interactiveLightweightSkipOutputs: () => ({ outputs: {} }),
  isHumanGateEnabled: async () => false,
  monitorTerminalError: ({ reason }) => new Error(reason),
  refreshRunLinks: async () => {},
  stepPartialIO: new Map(),
  deferTerminalSlotRelease: () => {},
};

/** The run as MONITOR leaves it when the worker blocked: reason kept, CI step 1 never reached. */
async function blockedTrial(t: test.TestContext, ciCommand = 'true') {
  const run = createRun({
    project: PROJECT,
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'EVAL-BLOCKED',
    slotId: SLOT,
    completionPolicy: 'artifact-only',
    lane: 'comparison',
    variant: 'blocked',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  const taskDir = path.join(repo, '.task', 'dev', run.id);
  const storedDir = path.join(getOrchestratorTaskRoot(PROJECT), 'dev', run.id);
  for (const dir of [taskDir, storedDir]) {
    await mkdir(path.join(dir, 'inputs'), { recursive: true });
    await writeFile(path.join(dir, 'TASK.md'), '# Blocked trial\n');
  }
  await writeFile(
    path.join(taskDir, 'CHECKLIST.md'),
    '- [ ] 1. Local CI [DETERMINISTIC: ci.local_check]\n',
  );
  await writeFile(
    path.join(taskDir, 'inputs/worker-terminal-contract.json'),
    JSON.stringify({
      deterministicChecks: [
        {
          checklist: 'CHECKLIST.md',
          stepNumber: 1,
          reference: 'ci.local_check',
          command: ciCommand,
        },
      ],
    }),
  );
  const blind = (first: Partial<NonNullable<EvalBlindTrial['firstOutput']>> = {}) =>
    ({
      version: 1,
      executionPolicy: 'normal-slot',
      baseSha,
      problemDigest: 'fixture',
      referenceCommits: [],
      referencePatchId: 'fixture',
      forbiddenInputs: [],
      workspace: { slotId: SLOT, slotEpoch: 1, preparedAt: run.createdAt },
      firstOutput: {
        headSha: baseSha,
        capturedAt: run.createdAt,
        diffPath: path.join(root, 'first-output.diff'),
        diffSha256: 'fixture',
        patchId: '',
        diff: {
          source: 'artifact',
          available: false,
          files: 0,
          additions: 0,
          deletions: 0,
          kind: 'contribution',
          missingReason: 'no-source-diff',
        },
        ...first,
      },
    }) satisfies EvalBlindTrial;
  const setBlind = (value: EvalBlindTrial) =>
    updateRun(run.id, {
      engineState: {
        evalExperiment: {
          experimentId: 'fixture',
          experimentKey: 'fixture',
          experimentManifestPath: path.join(root, 'manifest.json'),
          packagePath: path.join(root, 'candidate.json'),
          candidateStrategyFingerprint: 'fixture',
          trialId: 'fixture',
          blind: value,
        },
      },
    });
  updateRun(run.id, { status: 'completing', taskFile: path.join(storedDir, 'TASK.md') });
  setBlind(blind());
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/report.md'), `# Blocked\n\n${BLOCKER}\n`);
  await captureRunOutput(run.id, false, true);
  updateRunStep(run.id, 'monitor', { status: 'done', outputs: { evalWorkerBlocked: BLOCKER } });
  const refusal = async (action = 'complete') => {
    try {
      await assertRunGateReady(getRun(run.id)!, null, action);
      return [];
    } catch (error) {
      if (!(error instanceof RunGateNotReadyError)) throw error;
      const { reasons } = error.details as { reasons: Array<{ code: string }> };
      return reasons.map(({ code }) => code);
    }
  };
  return { runId: run.id, taskDir, blind, setBlind, refusal };
}

test('a trial blocked before any edit completes with its blocker, not a missing CI receipt', async (t) => {
  const { runId, refusal } = await blockedTrial(t);
  assert.deepEqual(await refusal('complete'), []);
  assert.deepEqual(await refusal('finalize'), []);
  assert.equal(completedRunOutcome(getRun(runId)!), 'partial');
  // Publishing still needs the receipt.
  assert.deepEqual(await refusal('approve-publish'), ['deterministic-missing']);
});

test('the missing receipt still refuses once the worker edited, committed or did not block', async (t) => {
  const { runId, blind, setBlind, refusal } = await blockedTrial(t);
  setBlind(blind({ patchId: 'f'.repeat(40) }));
  assert.deepEqual(await refusal(), ['deterministic-missing']);
  setBlind(blind({ headSha: 'e'.repeat(40) }));
  assert.deepEqual(await refusal(), ['deterministic-missing']);
  // Its own commits cancel out, and the checkout still holds them.
  setBlind({ ...blind(), baseSha: 'e'.repeat(40) });
  assert.deepEqual(await refusal(), ['deterministic-missing']);
  setBlind(blind());
  updateRunStep(runId, 'monitor', { status: 'done', outputs: {} });
  assert.deepEqual(await refusal(), ['deterministic-missing']);
});

test('a checkout that changed outside the frozen output still refuses', async (t) => {
  const { refusal } = await blockedTrial(t);
  const lockfile = path.join(repo, 'yarn.lock');
  await writeFile(lockfile, '# changed\n');
  try {
    assert.deepEqual(await refusal(), ['deterministic-missing']);
  } finally {
    await rm(lockfile);
  }
  // A commit made after the output was frozen moves the checkout, not the record.
  git('commit', '-q', '--allow-empty', '-m', 'test: late');
  try {
    assert.deepEqual(await refusal(), ['deterministic-missing']);
  } finally {
    git('reset', '-q', '--hard', baseSha);
  }
  assert.deepEqual(await refusal(), []);
});

test('a second read that finds no checks lets nothing go', async (t) => {
  const { runId, taskDir } = await blockedTrial(t);
  const local = {
    code: 'deterministic-missing',
    prerequisite: 'deterministic' as const,
    message: 'missing',
    reference: 'ci.local_check',
  };
  const other = { ...local, reference: 'ci.other_check' };
  assert.deepEqual(await reasonsBlockedWorkerOwes(getRun(runId)!, [local]), []);
  assert.deepEqual(await reasonsBlockedWorkerOwes(getRun(runId)!, [other]), [other]);
  // The slot now holds none of the run's task files.
  await rm(taskDir, { recursive: true });
  assert.deepEqual(await reasonsBlockedWorkerOwes(getRun(runId)!, [local]), [local]);
});

test('only the unreached local CI step is let go, and only with its frozen command', async (t) => {
  const { taskDir, refusal } = await blockedTrial(t);
  const contract = path.join(taskDir, 'inputs/worker-terminal-contract.json');
  const check = { checklist: 'CHECKLIST.md', stepNumber: 1, command: 'true' };
  for (const declared of [
    { ...check, reference: 'ci.local_check', command: null },
    { ...check, reference: 'ci.other_check' },
  ]) {
    await writeFile(contract, JSON.stringify({ deterministicChecks: [declared] }));
    await writeFile(
      path.join(taskDir, 'CHECKLIST.md'),
      `- [ ] 1. Check [DETERMINISTIC: ${declared.reference}]\n`,
    );
    assert.deepEqual(await refusal(), ['deterministic-missing'], JSON.stringify(declared));
  }
});

test('a CI check the blocked worker ran and failed still refuses', async (t) => {
  const { taskDir, refusal } = await blockedTrial(t, 'exit 7');
  assert.throws(() => deterministicChecks.execute(taskDir, 'CHECKLIST.md', 1), /exit 7/);
  assert.deepEqual(await refusal(), ['deterministic-failed']);
});

test('COMPLETE finalizes the blocked trial and its package keeps the reason', async (t) => {
  const { runId, blind } = await blockedTrial(t);
  const dir = path.join(root, 'evals', runId);
  const experiment = (await firstOutputFixture(dir, getRun(runId)!)).engineState!.evalExperiment!;
  await writeFile(path.join(root, 'first-output.diff'), '');
  updateRun(runId, {
    engineState: {
      evalExperiment: {
        ...experiment,
        blind: blind({
          diffSha256: createHash('sha256').update('').digest('hex'),
          diff: { ...blind().firstOutput.diff, baseSha, headSha: baseSha },
        }),
      },
    },
  });
  updateRunStep(runId, 'review', {
    status: 'done',
    outputs: { skipped: true, reason: 'eval-first-output-blocked', blockedReason: BLOCKER },
  });
  await freezeEvalFirstOutputPackage(getRun(runId)!, {}, [`Worker blocked: ${BLOCKER}`]);
  const { outputs } = await executeCompleteStep(runId, completeContext);
  const pkg = await readResultPackageManifest(experiment.packagePath);
  assert.deepEqual(outputs?.resultPackage, {
    packageId: pkg.packageId,
    packageHash: pkg.packageHash,
  });
  assert.deepEqual([pkg.status, pkg.outcomeClaims], ['final', [`Worker blocked: ${BLOCKER}`]]);
  const { trials } = await readEvalExperimentManifest(experiment.experimentManifestPath);
  assert.equal(trials[0]?.status, 'final');
});
