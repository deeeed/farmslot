// A Skills-override eval trial keeps its binding through task initialization and package
// finalization when the candidate template is project-owned, so its reference carries no stamp.
// Real eval.trial.start, task writer, task-init and finalizer; only the slot transport for
// task-init is replaced by a local call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { taskInit } from '@farmslot/agent-runtime';
import type { EvalExperimentManifest } from '@farmslot/protocol';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'eval-skills-handoff-')));
const project = 'eval-skills-handoff-farm';
const slotId = 'eval-skills-handoff-slot';
const worker = path.join(root, 'worker');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: root,
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitRepo(dir: string, file: string, content: string): string {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@farmslot.local');
  git(dir, 'config', 'user.name', 'Farmslot Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

await mkdir(path.join(root, 'pool'), { recursive: true });
await mkdir(path.join(root, 'projects', project, 'templates/worker'), { recursive: true });
await mkdir(worker);
const baseSha = commitRepo(worker, 'src/value.ts', 'old\n');
const skillsRepo = path.join(root, 'skills-local');
await mkdir(skillsRepo);
const skillsSha = commitRepo(skillsRepo, 'skills/SKILL.md', '# Eval skill\n');
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'local',
    host: 'localhost',
    project,
    platform: 'cli',
    slots: [{ id: slotId, repo: worker, session: slotId }],
  }),
);
await writeFile(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    task_dir: 'tasks',
    hooks: {},
    execution_templates: { sources: [] },
  }),
);
await writeFile(
  path.join(root, 'projects', project, 'templates/worker/fix-bug.md'),
  '---\nplatforms: [cli]\n---\n# Fix the bug\n\n- [ ] 1. Reproduce.\n- [ ] 2. Fix it.\n',
);
after(() => rm(root, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');
const store = await import('../runs/store.js');
const hosted = await import('../tasks/hosted-task-init.js');
const initialize: typeof hosted.initializeHostedTaskOnSlot = async (_slot, directory, input) => {
  const result = await taskInit({
    ...input.task,
    template: { sources: [], selection: input.template },
  });
  await cp(input.task.taskDir, directory, { recursive: true });
  return result.executionTemplate;
};
mock.module('../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    initializeHostedTaskOnSlot: initialize,
    syncHostedTaskSidecars: async () => {},
  },
});
const writerModule: string = '../tasks/writer.js?eval-skills-handoff';
const { initializeWrittenTask, writeTaskFile }: typeof import('../tasks/writer.js') = await import(
  writerModule
);
const { finalizeEvalResultPackageForRun, writeEvalExperimentManifest, writeResultPackageManifest } =
  await import('../evals/package-store.js');
const { readTaskProvenance } = await import('@farmslot/agent-runtime');
const { removeProtectedSkillsSnapshot } =
  await import('../host-services/skills-source-override.js');
const { evalTrialStart } = await import('./eval.js');

async function writeExperiment(): Promise<string> {
  const evalRoot = path.join(root, 'eval', 'case');
  await mkdir(path.join(evalRoot, 'inputs'), { recursive: true });
  const headSha = 'e'.repeat(40);
  const referencePackagePath = path.join(evalRoot, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    version: 1,
    kind: 'result-package',
    packageId: 'pkg-reference-handoff',
    packageHash: '',
    status: 'final',
    createdAt: '2026-11-29T00:00:00.000Z',
    finalizedAt: '2026-11-29T00:00:01.000Z',
    project,
    familyId: 'family-handoff',
    objectiveHash: 'objective-handoff',
    taskProfile: 'fix-bug',
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 7,
      baseSha,
      headSha,
      baseRef: 'main',
      headRef: 'fix/skills',
    },
    role: 'reference',
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
      baseRef: 'main',
      baseSha,
      headRef: 'fix/skills',
      headSha,
      capturedAt: '2026-11-29T00:00:01.000Z',
      artifactPath: 'case/reference.diff',
      repository: 'owner/repo',
      prNumber: 7,
    },
    axes: { template: { path: 'templates/worker/fix-bug.md' } },
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: [],
  });
  await writeFile(
    path.join(evalRoot, 'reference.diff'),
    'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+reference\n',
  );
  await writeFile(
    path.join(evalRoot, 'inputs/reference-pr.json'),
    JSON.stringify({ title: 'Show the latest payment.', body: 'Manual testing steps.' }),
  );
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-skills-handoff',
    experimentKey: 'experiment-key-skills-handoff',
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:01.000Z',
    project,
    familyId: 'eval-family-skills-handoff',
    case: {
      caseId: 'case-skills-handoff',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-handoff',
      problemStatement: 'Show the latest payment in Activity.',
      referencePackageId: referencePackage.packageId,
      referencePackageHash: referencePackage.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'eval-default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };
  const experimentManifestPath = path.join(evalRoot, 'experiment-manifest.json');
  await writeEvalExperimentManifest(experimentManifestPath, manifest);
  return experimentManifestPath;
}

test('a project-template override trial keeps its Skills binding in the authored handoff and finalized package', async (t) => {
  const started = await evalTrialStart(
    {
      project,
      experimentManifestPath: await writeExperiment(),
      axes: { model: { name: 'gpt-5.5' } },
      runner: 'codex',
      model: 'gpt-5.5',
      transport: 'tmux',
      skillsSourceOverride: skillsRepo,
    },
    () => {},
  );
  assert.ok(started.run);
  const runId = started.run.id;
  const bound = started.run.skillsSourceOverride;
  assert.ok(bound);
  t.after(async () => {
    if (store.getRun(runId)) {
      store.updateRun(runId, { status: 'cancelled' });
      await store.deleteRun(runId);
    }
    await removeProtectedSkillsSnapshot(bound.resolvedPath);
  });
  assert.equal(bound.resolvedSha, skillsSha);
  // The project-owned template reference carries no Skills stamp of its own.
  assert.equal(started.run.executionTemplate?.skillsSourceOverride, undefined);

  store.updateRun(runId, { slotId, status: 'writing-task' });
  const run = store.getRun(runId)!;
  const taskFile = await writeTaskFile(run);
  await initializeWrittenTask({ ...run, taskFile });
  const taskDir = path.dirname(taskFile);
  const authored = readTaskProvenance(taskDir);
  assert.equal(authored?.templateProvenance?.skillsSourceOverride?.digest, bound.digest);
  assert.equal(authored?.templateProvenance?.skillsSourceOverride?.resolvedSha, skillsSha);
  assert.equal(
    JSON.stringify(authored).includes(bound.resolvedPath),
    false,
    'the handoff records portable provenance only',
  );

  // Worker output, then the completion finalizer reads the authored handoff.
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/report.md'), 'candidate report\n');
  await writeFile(
    path.join(taskDir, 'artifacts/diff-stat.json'),
    JSON.stringify({
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
    }),
  );
  const finalRun = {
    ...store.getRun(runId)!,
    taskFile,
    steps: [
      {
        name: 'review',
        status: 'done' as const,
        outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
      },
    ],
  };
  const finalized = await finalizeEvalResultPackageForRun(finalRun);
  assert.equal(finalized?.status, 'final');
  assert.equal(finalized?.templateProvenance?.skillsSourceOverride?.digest, bound.digest);
  const written = JSON.parse(await readFile(started.candidatePackagePath, 'utf8')) as {
    templateProvenance?: { skillsSourceOverride?: { digest?: string } };
  };
  assert.equal(written.templateProvenance?.skillsSourceOverride?.digest, bound.digest);
});
