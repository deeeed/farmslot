// Operator-only provenance of a stored case stays with the operator. Real dataset store, experiment,
// trial start, task writer and task-init over temporary files. No run is dispatched: task-init runs in
// this process instead of on a slot.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { taskInit } from '@farmslot/agent-runtime';
import {
  EVAL_CASE_PROVENANCE_KEYS,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  type EvalMetadata,
} from '@farmslot/protocol';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'eval-provenance-')));
after(() => rm(root, { recursive: true, force: true }));
const project = 'provenance-farm';
const slotId = 'provenance-slot';
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: root,
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_EVAL_DATASET_STORE_DIR: path.join(root, 'datasets'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
const put = (file: string, content: unknown) => {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  return target;
};
const worker = path.join(root, 'worker');
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-C', worker, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { encoding: 'utf8' },
  ).trim();
put('worker/src/value.ts', 'old\n');
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-q', '--no-gpg-sign', '-m', 'init');
const startSha = git('rev-parse', 'HEAD');
put('pool/local.json', {
  machine: 'local',
  host: 'localhost',
  project,
  platform: 'cli',
  slots: [{ id: slotId, repo: worker, session: slotId }],
});
put(`projects/${project}/project.json`, {
  name: project,
  task_dir: 'tasks',
  hooks: {},
  execution_templates: { sources: [] },
});
put(
  `projects/${project}/templates/worker/fix-bug.md`,
  '---\nplatforms: [cli]\n---\n# Fix the bug\n\n- [ ] 1. Reproduce.\n- [ ] 2. Fix it.\n',
);

const { makeEvalResultPackage } = await import('../run-engine/test-fixtures.js');
const { writeResultPackageManifest } = await import('../evals/package-store.js');
const { buildBlindInputAuditCommand } = await import('../evals/blind-inputs.js');
const { evalDatasetCaseUpsert, evalDatasetCreate, evalDatasetGet, evalDatasetUpdate } =
  await import('./eval-datasets.js');
const { evalExperimentCreate, evalTrialStart } = await import('./eval.js');
const { initializeWrittenTask, writeTaskFile } = await import('../tasks/writer.js');
const store = await import('../runs/store.js');

// Values no other input holds, so finding one in a worker input can only be a leak.
const provenance = {
  prUrl: 'https://github.com/original/answer/pull/98765',
  jiraKey: 'LEAK-4242',
  jiraUrl: 'https://jira.example.com/browse/LEAK-4242',
  baseSha: '1234567890'.repeat(4),
  mergeCommitSha: 'abcdef0123'.repeat(4),
  mergedAt: '2026-03-04T05:06:07.000Z',
};
const tags = { dataset: 'leak-dataset-tag', case: 'leak-case-tag', added: 'leak-added-tag' };
const problemStatement = 'Show the latest payment in Activity.';

async function referencePackage(name: string, prNumber = 7123) {
  // Three levels below the diff it retains, as experiments store their packages.
  const file = path.join(root, name, 'case/artifacts/reference.json');
  put(
    `${name}/reference.diff`,
    'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  const pkg = await writeResultPackageManifest(
    file,
    makeEvalResultPackage({
      project,
      role: 'reference',
      taskProfile: 'fix-bug',
      source: {
        kind: 'merged-pr',
        repo: 'owner/repo',
        prNumber,
        url: `https://github.com/owner/repo/pull/${prNumber}`,
        baseSha: startSha,
        headSha: 'd'.repeat(40),
        headRef: 'fix/payment-order',
        mergeCommitSha: 'e'.repeat(40),
        mergedAt: '2026-02-03T00:00:00Z',
      },
      diff: {
        source: 'artifact',
        available: true,
        kind: 'contribution',
        baseSha: startSha,
        headSha: 'd'.repeat(40),
        files: 1,
        additions: 1,
        deletions: 1,
        artifactPath: 'reference.diff',
      },
    }),
  );
  return { file, pkg };
}

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

test('provenance and tags reach the operator and never a worker input', async () => {
  const { file, pkg } = await referencePackage('eval');
  const { dataset } = await evalDatasetCreate({
    project,
    label: 'Payments',
    tags: [tags.dataset],
  });
  const fields = {
    taskProfile: 'fix-bug' as const,
    source: { kind: 'package' as const, packageId: pkg.packageId, packagePath: file },
    referencePackagePath: file,
    referencePackageHash: pkg.packageHash,
    problemStatement,
  };
  const plain = await evalDatasetCaseUpsert({ datasetId: dataset.datasetId, case: fields });
  const { case: entry } = await evalDatasetCaseUpsert({
    datasetId: dataset.datasetId,
    case: {
      ...fields,
      caseId: plain.case.caseId,
      metadata: { ...provenance, split: 'dev' },
    },
    tags: [tags.case],
  });
  await evalDatasetUpdate({ datasetId: dataset.datasetId, tags: [tags.dataset, tags.added] });
  const shown = await evalDatasetGet({ datasetId: dataset.datasetId });
  assert.deepEqual(shown.dataset.tags, [tags.added, tags.dataset]);
  assert.deepEqual(shown.cases[0]?.tags, [tags.case]);
  assert.equal(entry.problemStatement, problemStatement);
  assert.equal(entry.objectiveHash, plain.case.objectiveHash);
  assert.equal(entry.objectiveHash, createHash('sha256').update(problemStatement).digest('hex'));

  const launch = evalDatasetLaunchCase(entry);
  assert.ok(launch);
  const experiment = await evalExperimentCreate(
    evalExperimentCreateParams(launch, dataset.datasetId),
  );
  assert.equal(experiment.experimentManifest.case.objectiveHash, entry.objectiveHash);
  const started = await evalTrialStart(
    {
      project,
      experimentManifestPath: experiment.experimentManifestPath,
      axes: { model: { name: 'gpt-5.5' } },
      runner: 'codex',
      model: 'gpt-5.5',
      transport: 'tmux',
      review: false,
    },
    () => {},
  );
  assert.ok(started.run);
  store.updateRun(started.run.id, { slotId, status: 'writing-task' });
  const run = store.getRun(started.run.id)!;
  const taskFile = await writeTaskFile(run);
  await initializeWrittenTask(
    { ...run, taskFile },
    {
      initializeTask: async (_slot, directory, input) => {
        const result = await taskInit({
          ...input.task,
          template: { sources: [], selection: input.template },
        });
        await cp(input.task.taskDir, directory, { recursive: true });
        return result.executionTemplate;
      },
    },
  );
  assert.match(readFileSync(taskFile, 'utf8'), /Show the latest payment in Activity/);

  const markers = [
    ...EVAL_CASE_PROVENANCE_KEYS.map((key) => provenance[key]),
    'original/answer',
    provenance.baseSha.slice(0, 8),
    provenance.mergeCommitSha.slice(0, 8),
    ...EVAL_CASE_PROVENANCE_KEYS.filter((key) => key !== 'baseSha'),
    ...Object.values(tags),
  ];
  const taskDir = path.dirname(taskFile);
  // Every file handed to the worker, and every run field its prompt, branch and capsule are made of.
  const surfaces = [
    ...filesUnder(taskDir).map((name) => [name, readFileSync(name, 'utf8')]),
    ['run', JSON.stringify(run)],
    ['launch', JSON.stringify(launch)],
    ['experiment', JSON.stringify(experiment.experimentManifest)],
  ];
  for (const [name, content] of surfaces)
    for (const marker of markers)
      assert.ok(!content.includes(marker), `${marker} leaked into ${name}`);
  // The audit that admits a capsule finds none either, and does find one that is put there.
  const audit = () =>
    spawnSync('bash', ['-c', buildBlindInputAuditCommand(taskDir, markers)], { encoding: 'utf8' });
  const clean = audit();
  assert.equal(clean.status, 0, clean.stderr);
  for (const leak of [provenance.jiraKey, tags.case, tags.dataset]) {
    writeFileSync(path.join(taskDir, 'note.md'), `See ${leak}`);
    assert.notEqual(audit().status, 0, leak);
  }
});

test('a dataset shows what its reference packages record, and skips the ones it cannot read', async () => {
  const { file, pkg } = await referencePackage('read');
  const { dataset } = await evalDatasetCreate({ project, label: 'References' });
  const add = async (caseId: string, packagePath: string, hash?: string) =>
    evalDatasetCaseUpsert({
      datasetId: dataset.datasetId,
      case: {
        caseId,
        taskProfile: 'fix-bug',
        source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 7123 },
        problemStatement: `Case ${caseId}.`,
        referencePackagePath: packagePath,
        ...(hash ? { referencePackageHash: hash } : {}),
      },
    });
  await add('known', file, pkg.packageHash);
  await add('missing', path.join(root, 'nowhere.json'));
  await add('damaged', put('damaged.json', '{"version":'));
  await add('directory', root);
  await add('rewritten', file, 'another-hash');
  await add('relative', 'reference.json');
  const { cases, references } = await evalDatasetGet({ datasetId: dataset.datasetId });
  assert.equal(cases.length, 6);
  assert.deepEqual(references, {
    known: {
      url: 'https://github.com/owner/repo/pull/7123',
      baseSha: startSha,
      mergeCommitSha: 'e'.repeat(40),
      headRef: 'fix/payment-order',
      mergedAt: '2026-02-03T00:00:00Z',
      diff: { files: 1, additions: 1, deletions: 1 },
    },
  });
});

test('a package replaced or deleted after it was read stops showing its old facts', async () => {
  const { file, pkg } = await referencePackage('replaced');
  const other = await referencePackage('replacement', 7124);
  const { dataset } = await evalDatasetCreate({ project, label: 'Replaced' });
  // Far more cases than are read at once, half of them pinned to the package as first stored.
  const ids = Array.from({ length: 40 }, (_, index) => `shared-${index}`);
  for (const [index, caseId] of ids.entries())
    await evalDatasetCaseUpsert({
      datasetId: dataset.datasetId,
      case: {
        caseId,
        taskProfile: 'fix-bug',
        source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 7123 },
        problemStatement: `Case ${caseId}.`,
        referencePackagePath: index < 20 ? file : path.join(root, `absent-${index}.json`),
        ...(index < 10 ? { referencePackageHash: pkg.packageHash } : {}),
      },
    });
  const urls = async () => {
    const { references } = await evalDatasetGet({ datasetId: dataset.datasetId });
    return Object.values(references ?? {}).map(({ url }) => url?.split('/').pop());
  };
  const together = await Promise.all(Array.from({ length: 5 }, urls));
  for (const seen of together) assert.deepEqual(seen, Array(20).fill('7123'));
  await rename(other.file, file);
  assert.deepEqual(await urls(), Array(10).fill('7124'), 'only the cases that pin no hash');
  await rm(file);
  assert.deepEqual(await urls(), []);
});

test('an unsafe address or a malformed commit is refused before anything is stored', async () => {
  const { dataset } = await evalDatasetCreate({ project, label: 'Refused' });
  const unsafe: EvalMetadata[] = [
    { prUrl: 'javascript:alert(1)' },
    { jiraUrl: 'data:text/html,x' },
    { mergeCommitSha: 'abc' },
  ];
  for (const metadata of unsafe)
    await assert.rejects(
      evalDatasetCaseUpsert({
        datasetId: dataset.datasetId,
        case: {
          taskProfile: 'fix-bug',
          source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 1 },
          problemStatement: 'Refused.',
          metadata,
        },
      }),
      { code: 'EVAL_DATASET_INVALID' },
    );
  assert.equal((await evalDatasetGet({ datasetId: dataset.datasetId })).cases.length, 0);
});
