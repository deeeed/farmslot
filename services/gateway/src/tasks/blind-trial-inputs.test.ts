// What a blind trial's worker is handed: a real experiment and trial start, the task writer and
// task-init over temporary files, then the guard that admits the trial. Nothing is dispatched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'blind-inputs-')));
after(() => rm(root, { recursive: true, force: true }));
const project = 'blind-farm';
const slotId = 'blind-slot';
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: root,
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
const put = (file: string, content: unknown) => {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  return target;
};
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-C', path.join(root, 'worker'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
      .concat(['-c', 'commit.gpgsign=false'])
      .concat(args),
    { encoding: 'utf8' },
  ).trim();
put('worker/src/value.ts', 'old\n');
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-q', '-m', 'init');
const baseSha = git('rev-parse', 'HEAD');
put('pool/local.json', {
  machine: 'local',
  host: 'localhost',
  project,
  platform: 'cli',
  slots: [{ id: slotId, repo: path.join(root, 'worker'), session: slotId }],
});
put('status.json', { slots: [] });
put(`projects/${project}/project.json`, {
  name: project,
  task_dir: 'tasks',
  hooks: {},
  execution_templates: { sources: [] },
});
for (const flow of ['dev', 'fix-bug'])
  put(`projects/${project}/templates/worker/${flow}.md`, `# ${flow}\n\n- [ ] 1. Finish.\n`);
put(`projects/${project}/templates/task-document.md`, '## Pack rules\n\nRead the pack skill.\n');

const { makeEvalResultPackage } = await import('../run-engine/test-fixtures.js');
const { writeResultPackageManifest } = await import('../evals/package-store.js');
const { blindMarkerIn, referenceInputMarkers } = await import('../evals/blind-inputs.js');
const { auditBlindTrialTask } = await import('../evals/blind-trial.js');
const { evalExperimentCreate, evalTrialStart } = await import('../methods/eval.js');
const { candidateTemplateName } = await import('./eval-candidate-template.js');
const { readFrozenTaskInit, TASK_INIT_INPUT } = await import('./writer.js');
const { writeTaskFixture } = await import('./writer.test-support.js');
const store = await import('../runs/store.js');

const PR = 12185;
const checklist = '# Trial checklist\n\n- [ ] 1. Only this step.\n';

/** A merged-PR trial that brings its own template, named after the pull request. */
async function startTrial(trialId: string): Promise<Run> {
  const packagePath = path.join(root, `${trialId}/case/artifacts/reference.json`);
  put(
    `${trialId}/reference.diff`,
    'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  const headSha = 'd'.repeat(40);
  const reference = await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({
      project,
      role: 'reference',
      taskProfile: 'fix-bug',
      source: {
        kind: 'merged-pr',
        repo: 'owner/repo',
        prNumber: PR,
        url: `https://github.com/owner/repo/pull/${PR}`,
        title: 'Order the payments',
        baseSha,
        headSha,
        mergeCommitSha: 'e'.repeat(40),
      },
      diff: {
        source: 'artifact',
        available: true,
        kind: 'contribution',
        baseSha,
        headSha,
        files: 1,
        additions: 1,
        deletions: 1,
        artifactPath: 'reference.diff',
      },
    }),
  );
  const experiment = await evalExperimentCreate({
    project,
    taskProfile: 'fix-bug',
    source: { kind: 'package', packagePath },
    objective: 'Show the latest payment first.',
  });
  const { run } = await evalTrialStart(
    {
      project,
      experimentManifestPath: experiment.experimentManifestPath,
      axes: { model: { name: 'gpt-5.5' } },
      candidateTemplatePath: put(`arms/${PR}-arm.md`, checklist),
      trialId,
      runner: 'codex',
      model: 'gpt-5.5',
      transport: 'tmux',
      review: false,
    },
    () => {},
  );
  assert.ok(run);
  store.updateRun(run.id, { slotId, status: 'writing-task' });
  const stored = store.getRun(run.id)!;
  // A merged-PR source needs GitHub, so the case is packaged; forbid what a merged PR forbids.
  stored.engineState!.evalExperiment!.blind!.forbiddenInputs = referenceInputMarkers(
    reference,
    experiment.experimentManifestPath,
    packagePath,
  );
  return stored;
}

test('a merged-PR trial keeps the PR number of its gateway directory away from its worker', async () => {
  const run = await startTrial('named');
  const trial = run.engineState?.evalExperiment;
  assert.ok(trial?.candidateTemplate && trial.blind);
  // A merged PR's experiment directory names it, as on attempt e0614a5e.
  trial.candidateTemplate.path = put(
    `tasks/evals/${PR}-payments/candidates/a/inputs/candidate-template.md`,
    checklist,
  );
  assert.ok(trial.blind.forbiddenInputs.includes(String(PR)));
  // Workers see their trial's opaque family, whose digest may start with any digit.
  for (const digit of '0123456789abcdef')
    assert.equal(
      blindMarkerIn(`eval-family-${digit}0123456789abcde`, trial.blind.forbiddenInputs),
      undefined,
    );

  const taskFile = await writeTaskFixture(run);
  const taskDir = path.dirname(taskFile);
  const { input } = await readFrozenTaskInit(taskFile);
  assert.equal(input.candidateTemplateMarkdown, checklist);
  assert.equal(input.template.entry.path, 'inputs/candidate-template.md');
  assert.equal(input.template.entry.relativePath, 'fix-bug/candidate-template.md');
  const provenance = input.task.handoff.templateProvenance;
  assert.equal(provenance?.templatePath, 'fix-bug/candidate-template.md');
  assert.equal(provenance?.templateName, 'fix-bug/candidate-template.md');
  assert.equal(provenance?.projectRepoPath, undefined);
  assert.equal(provenance?.contentHash, trial.candidateTemplate.reference.sha256);
  // The guard's own token match: a task timestamp or digest may hold the same digits.
  const named = (text: string) => blindMarkerIn(text, [String(PR)]);
  assert.equal(named(JSON.stringify(run.templateProvenance)), undefined);
  for (const file of readdirSync(taskDir, { recursive: true, withFileTypes: true }))
    if (file.isFile())
      assert.equal(
        named(readFileSync(path.join(file.parentPath, file.name), 'utf8')),
        undefined,
        file.name,
      );
  await auditBlindTrialTask({ ...run, taskFile }, taskDir);

  // The guard still refuses the number, and changed template bytes still fail their digest.
  const frozen = path.join(taskDir, TASK_INIT_INPUT);
  writeFileSync(
    frozen,
    readFileSync(frozen, 'utf8').replace('inputs/candidate', `${PR}/candidate`),
  );
  await assert.rejects(auditBlindTrialTask({ ...run, taskFile }, taskDir), /Reference material/);
  writeFileSync(trial.candidateTemplate.path, `${checklist}changed\n`);
  await assert.rejects(writeTaskFixture(run, { skipCollisionCheck: true }), /hash mismatch/);
});

test('a blind review task holds its own checklist and rules, and none of the pack', async () => {
  const run = await startTrial('review');
  const blind = run.engineState?.evalExperiment?.blind;
  assert.ok(blind);
  const packText = [/## Pack rules/, /## Diff scope/, /## Runtime capability proof plan/];
  const control = readFileSync(await writeTaskFixture(run, { skipCollisionCheck: true }), 'utf8');
  for (const text of packText) assert.match(control, text);

  blind.reviewInput = {
    version: 1,
    source: { baseSha, headSha: baseSha, treeSha: 'c'.repeat(40), diffSha256: 'd'.repeat(64) },
  };
  const taskFile = await writeTaskFixture(run, { skipCollisionCheck: true });
  const task = readFileSync(taskFile, 'utf8');
  for (const text of [...packText, /Required skills/i, /Read the pack skill/])
    assert.doesNotMatch(task, text);
  assert.match(task, /\n\n## Blind eval isolation\n/);
  assert.match(task, /\n\n## Blind code review\n/);
  assert.match(
    readFileSync(path.join(path.dirname(taskFile), 'CHECKLIST.md'), 'utf8'),
    /Only this step/,
  );
});

test('a neutral template name keeps the platform its file name selects', () => {
  const name = (file: string) => candidateTemplateName('dev', file);
  assert.equal(name(`dev/${PR}-arm.md`), 'dev/candidate-template.md');
  assert.equal(name(`dev/${PR}-arm.core.md`), 'dev/candidate-template.core.md');
  assert.equal(name(`dev/${PR}-arm.Mobile`), 'dev/candidate-template.mobile.md');
});
