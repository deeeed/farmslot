// @farmslot:serial — creates and removes real JSON under the shared repo `pool/`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ReviewStatus } from '@farmslot/protocol';

import '../core/private-pool.test-support.js';

import { poolDirectory } from '../core/config.js';
import { farmslotRoot } from '../fleet/state.js';
import { resourceRevisions } from '../resources/revisions.js';

import {
  pruneRecipeRunHistory,
  refreshArtifactMirror,
  shouldClearLocalRecipeRunCache,
} from './artifact-mirror.js';
import {
  publicationBaselineContext,
  resolvePublicationManifest,
  scanArtifacts,
} from './publication-artifacts.js';
import { createRunArtifactAcquisition } from './retained-artifacts.js';
import { makeRun } from './test-fixtures.js';

test('refreshArtifactMirror preserves gateway-owned review artifacts while clearing stale worker files', async (t) => {
  const testId = `mirror-gateway-owned-${process.pid}-${Date.now()}`;
  const poolFile = path.join(poolDirectory(), `${testId}.json`);
  const workerRepo = await mkdtemp(path.join(tmpdir(), `${testId}-worker-`));
  const taskRoot = path.join(farmslotRoot(), '.sandbox/farmslot-farm/tasks');
  const taskRelDir = `test/${testId}`;
  const taskDir = path.join(taskRoot, taskRelDir);
  const taskFile = path.join(taskDir, 'TASK.md');
  const workerTaskDir = path.join(workerRepo, '.sandbox/farmslot-farm/worker-task', taskRelDir);
  const slotId = `${testId}-slot`;
  t.after(async () => {
    await rm(taskDir, { recursive: true, force: true });
    await rm(workerRepo, { recursive: true, force: true });
    await rm(poolFile, { force: true });
  });

  await mkdir(path.join(workerTaskDir, 'artifacts'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(taskFile, '# mirror test\n');
  await writeFile(path.join(workerTaskDir, 'TASK.md'), '# mirror test\n');
  await writeFile(path.join(workerTaskDir, 'REVIEW-FIX.md'), '# Final fix\n- [x] **1. done**\n');
  await mkdir(path.join(workerTaskDir, 'artifacts/task-actions/actions'), { recursive: true });
  await writeFile(
    path.join(workerTaskDir, 'artifacts/task-actions/actions/probe.cjs'),
    'worker action\n',
  );
  await writeFile(path.join(workerTaskDir, 'artifacts/report.md'), 'worker report\n');
  await writeFile(path.join(workerTaskDir, 'artifacts/after.png'), 'fresh worker image\n');
  await mkdir(path.join(workerTaskDir, 'artifacts/publication-packages'), { recursive: true });
  await writeFile(
    path.join(workerTaskDir, 'artifacts/publication-packages/old.json'),
    '{"worker":true}',
  );
  await mkdir(path.join(taskDir, 'artifacts/publication-packages'), { recursive: true });
  await writeFile(
    path.join(taskDir, 'artifacts/publication-packages/old.json'),
    '{"gateway":true}',
  );
  await writeFile(path.join(workerTaskDir, 'artifacts/pr-package.json'), '{"worker":true}\n');
  await mkdir(path.join(workerTaskDir, 'artifacts/review-loop-1'), { recursive: true });
  await writeFile(path.join(workerTaskDir, 'artifacts/review-loop-1/review.diff'), 'worker diff\n');
  await writeFile(
    path.join(workerTaskDir, 'artifacts/latest-valid-recipe-run.json'),
    '{"version":1,"runId":"bad","relativeArtifactRoot":"../outside"}\n',
  );
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/cached-run'), { recursive: true });
  await writeFile(
    path.join(taskDir, 'artifacts/recipe-runs/cached-run/summary.json'),
    '{"status":"pass"}\n',
  );
  await mkdir(path.join(taskDir, 'artifacts/review-loop-1'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/review-loop-1/review.diff'), 'self diff\n');
  await writeFile(path.join(taskDir, 'artifacts/pr-package.json'), '{"gateway":true}\n');
  await mkdir(path.join(taskDir, 'artifacts/review-2/review-loop-1'), {
    recursive: true,
  });
  await writeFile(path.join(taskDir, 'artifacts/review-2.json'), '{}\n');
  await writeFile(path.join(taskDir, 'artifacts/review-2.md'), '# Review\n');
  await writeFile(path.join(taskDir, 'artifacts/review-2/review-loop-1/review.diff'), 'diff\n');
  await writeFile(path.join(taskDir, 'artifacts/publication-gate-hold-abc.md'), '# Hold\n');
  await writeFile(path.join(taskDir, 'artifacts/stale-worker-owned.png'), 'stale\n');
  // The frozen eval worker's copy survives the prune, and a slot copy never replaces it.
  await mkdir(path.join(taskDir, 'artifacts/eval-worker-evidence'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/eval-worker-evidence/learnings.md'), 'worker\n');
  await mkdir(path.join(workerTaskDir, 'artifacts/eval-worker-evidence'), { recursive: true });
  await writeFile(
    path.join(workerTaskDir, 'artifacts/eval-worker-evidence/learnings.md'),
    'judge\n',
  );
  await writeFile(
    poolFile,
    JSON.stringify(
      {
        machine: 'localhost',
        project: 'farmslot-farm',
        platform: 'cli',
        os: 'darwin',
        host: 'localhost',
        ssh_user: userInfo().username,
        slots: [{ id: slotId, enabled: true, repo: workerRepo, session: slotId }],
      },
      null,
      2,
    ),
  );

  const pipelineResult = 'artifacts/pipeline-review-loop-2/review-result.json';
  await mkdir(path.join(workerTaskDir, path.dirname(pipelineResult)), { recursive: true });
  const result = JSON.stringify({ schemaVersion: 1, verdict: 'pass', issues: [] });
  await writeFile(path.join(workerTaskDir, pipelineResult), result);
  const copied = await refreshArtifactMirror(
    makeRun({
      id: testId,
      project: 'farmslot-farm',
      slotId,
      taskFile,
      steps: [
        {
          name: 'review',
          status: 'done',
          outputs: {
            // Naming the slot's copy routes it through the copy filter, not only the prune.
            attempts: [
              { artifactPaths: [pipelineResult, 'artifacts/eval-worker-evidence/learnings.md'] },
            ],
          },
        },
      ],
    }),
  );
  assert.equal(
    await readFile(path.join(taskDir, 'REVIEW-FIX.md.worker'), 'utf8'),
    '# Final fix\n- [x] **1. done**\n',
  );
  assert.equal(await readFile(path.join(taskDir, pipelineResult), 'utf8'), result);

  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/publication-packages/old.json'), 'utf-8'),
    '{"gateway":true}',
  );
  assert.equal(copied >= 2, true);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/after.png')), true);
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/task-actions/actions/probe.cjs'), 'utf8'),
    'worker action\n',
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/review-2.json')), true);
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/eval-worker-evidence/learnings.md'), 'utf8'),
    'worker\n',
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/review-2.md')), true);
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts/recipe-runs/cached-run/summary.json')),
    true,
  );
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/review-loop-1/review.diff'), 'utf-8'),
    'self diff\n',
  );
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/pr-package.json'), 'utf-8'),
    '{"gateway":true}\n',
  );
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts/review-2/review-loop-1/review.diff')),
    true,
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/publication-gate-hold-abc.md')), true);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/stale-worker-owned.png')), false);

  execFileSync('git', ['init', '--quiet', '--initial-branch=fixture', workerRepo]);
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-verify',
      '-m',
      'test: seed QA source',
    ],
    { cwd: workerRepo },
  );
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: workerRepo,
    encoding: 'utf8',
  }).trim();
  const qa = {
    profile: { id: 'smoke', title: 'Smoke', template_id: 'qa/shared' },
    inputs: { scope: 'ref' },
  };
  const files = [
    'declared/suite/suite-result.json',
    'declared/scope.json',
    'aux/qa/live/current/summary.json',
    'discovery/binding.json',
  ];
  for (const file of files) {
    const full = path.join(workerTaskDir, 'artifacts', file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, JSON.stringify({ file }));
  }
  await writeFile(
    path.join(workerTaskDir, 'artifacts/qa-result.json'),
    JSON.stringify({
      version: 1,
      runId: testId,
      qa,
      source: { baseSha: headSha, headSha },
      suitePath: 'declared/suite',
      scope: {
        path: 'declared/scope.json',
        digest: 'sha256:' + 'a'.repeat(64),
        suiteDigest: 'sha256:' + 'b'.repeat(64),
      },
      packages: { smoke: 'aux/qa/live/current' },
      smoke: { caseId: 'smoke', proofTarget: 'behavior' },
    }),
  );
  await writeFile(
    path.join(workerTaskDir, 'artifacts/acceptance-status.json'),
    JSON.stringify({
      schemaVersion: 1,
      criteria: [
        {
          id: 'AC-1',
          text: 'Discovery identifies the configured provider.',
          verdict: 'proven',
          proofMode: 'state',
          evidence: ['artifacts/discovery/binding.json'],
          recipeNodes: [],
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  await refreshArtifactMirror({
    ...makeRun({ id: testId, project: 'farmslot-farm', slotId, taskFile }),
    flowType: 'qa',
    completionPolicy: 'artifact-only',
    qa,
  });
  for (const file of files)
    assert.equal(
      await readFile(path.join(taskDir, 'artifacts', file), 'utf8'),
      JSON.stringify({ file }),
    );
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/pr-package.json'), 'utf8'),
    '{"gateway":true}\n',
  );
  const refresh = () =>
    refreshArtifactMirror(makeRun({ id: testId, project: 'farmslot-farm', slotId, taskFile }));
  await rm(path.join(workerTaskDir, 'artifacts/task-actions/actions/probe.cjs'));
  await refresh();
  assert.equal(existsSync(path.join(taskDir, 'artifacts/task-actions/actions/probe.cjs')), false);
  await rm(path.join(workerTaskDir, 'artifacts/task-actions'), { recursive: true });
  await refresh();
  assert.equal(existsSync(path.join(taskDir, 'artifacts/task-actions')), false);
});

// Local-branch integrity for refreshArtifactMirror (fs.copyFile). Remote multi-chunk
// progress + byte equality is proven by diagnostics.fileTransfer.remoteE2e.artifactMirror
// against a connected node (see methods/file-transfer.ts).
test('refreshArtifactMirror copies a large multi-chunk fixture with local byte equality', async (t) => {
  const { createHash } = await import('node:crypto');
  const { FILE_TRANSFER_CHUNK_MAX_BYTES } = await import('@farmslot/protocol');
  const testId = `mirror-large-${process.pid}-${Date.now()}`;
  const poolFile = path.join(poolDirectory(), `${testId}.json`);
  const workerRepo = await mkdtemp(path.join(tmpdir(), `${testId}-worker-`));
  const taskRoot = path.join(farmslotRoot(), '.sandbox/farmslot-farm/tasks');
  const taskRelDir = `test/${testId}`;
  const taskDir = path.join(taskRoot, taskRelDir);
  const taskFile = path.join(taskDir, 'TASK.md');
  const workerTaskDir = path.join(workerRepo, '.sandbox/farmslot-farm/worker-task', taskRelDir);
  const slotId = `${testId}-slot`;
  t.after(async () => {
    await rm(taskDir, { recursive: true, force: true });
    await rm(workerRepo, { recursive: true, force: true });
    await rm(poolFile, { force: true });
  });

  await mkdir(path.join(workerTaskDir, 'artifacts'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(taskFile, '# large mirror test\n');
  await writeFile(path.join(workerTaskDir, 'TASK.md'), '# large mirror test\n');
  // Multi-chunk-sized fixture — production refreshArtifactMirror path must preserve bytes.
  // Top-level media is in the publish package at any size.
  const large = Buffer.alloc(FILE_TRANSFER_CHUNK_MAX_BYTES * 3 + 17);
  for (let i = 0; i < large.byteLength; i++) large[i] = i % 251;
  const largePath = path.join(workerTaskDir, 'artifacts/large-mirror.mp4');
  await writeFile(largePath, large);
  const expectedHash = createHash('sha256').update(large).digest('hex');

  await writeFile(
    poolFile,
    JSON.stringify(
      {
        machine: 'localhost',
        project: 'farmslot-farm',
        platform: 'cli',
        os: 'darwin',
        host: 'localhost',
        ssh_user: userInfo().username,
        slots: [{ id: slotId, enabled: true, repo: workerRepo, session: slotId }],
      },
      null,
      2,
    ),
  );

  const copied = await refreshArtifactMirror(
    makeRun({ id: testId, project: 'farmslot-farm', slotId, taskFile }),
  );
  assert.ok(copied >= 1);
  const dest = path.join(taskDir, 'artifacts/large-mirror.mp4');
  assert.equal(existsSync(dest), true);
  const got = await readFile(dest);
  assert.equal(got.byteLength, large.byteLength);
  assert.equal(createHash('sha256').update(got).digest('hex'), expectedHash);
});

test('shouldClearLocalRecipeRunCache only clears when the worker pointer is truly absent', () => {
  assert.equal(shouldClearLocalRecipeRunCache(false, null), true);
  assert.equal(shouldClearLocalRecipeRunCache(true, null), false);
  assert.equal(
    shouldClearLocalRecipeRunCache(true, {
      version: 1,
      runId: 'keep-run',
      relativeArtifactRoot: 'recipe-runs/keep-run',
    }),
    false,
  );
});

test('refreshArtifactMirror rejects evidence-manifest references to internal artifacts', async (t) => {
  const testId = `mirror-internal-manifest-${process.pid}-${Date.now()}`;
  const poolFile = path.join(poolDirectory(), `${testId}.json`);
  const workerRepo = await mkdtemp(path.join(tmpdir(), `${testId}-worker-`));
  const taskRoot = path.join(farmslotRoot(), '.sandbox/farmslot-farm/tasks');
  const taskRelDir = `test/${testId}`;
  const taskDir = path.join(taskRoot, taskRelDir);
  const taskFile = path.join(taskDir, 'TASK.md');
  const workerTaskDir = path.join(workerRepo, '.sandbox/farmslot-farm/worker-task', taskRelDir);
  const slotId = `${testId}-slot`;
  t.after(async () => {
    await rm(taskDir, { recursive: true, force: true });
    await rm(workerRepo, { recursive: true, force: true });
    await rm(poolFile, { force: true });
  });

  await mkdir(path.join(workerTaskDir, 'artifacts/runtime-relaunch/chrome-profile'), {
    recursive: true,
  });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(taskFile, '# mirror test\n');
  await writeFile(path.join(workerTaskDir, 'TASK.md'), '# mirror test\n');
  await writeFile(
    path.join(workerTaskDir, 'artifacts/evidence-manifest.json'),
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Internal', file: 'runtime-relaunch/chrome-profile/cache.png' }],
    }),
  );
  await writeFile(
    path.join(workerTaskDir, 'artifacts/runtime-relaunch/chrome-profile/cache.png'),
    'png',
  );
  await writeFile(
    poolFile,
    JSON.stringify(
      {
        machine: 'localhost',
        project: 'farmslot-farm',
        platform: 'cli',
        os: 'darwin',
        host: 'localhost',
        ssh_user: userInfo().username,
        slots: [{ id: slotId, enabled: true, repo: workerRepo, session: slotId }],
      },
      null,
      2,
    ),
  );

  await assert.rejects(
    () =>
      refreshArtifactMirror(makeRun({ id: testId, project: 'farmslot-farm', slotId, taskFile })),
    /evidence-manifest references internal artifact: artifacts\/runtime-relaunch\/chrome-profile\/cache\.png/,
  );
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts/runtime-relaunch/chrome-profile/cache.png')),
    false,
  );
});

test('pruneRecipeRunHistory skips symlinked recipe run entries', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-run-completion-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const artifactsDir = path.join(root, 'artifacts');
  const recipeRunsDir = path.join(artifactsDir, 'recipe-runs');
  const keepRunDir = path.join(recipeRunsDir, 'keep-run');
  const oldRunDir = path.join(recipeRunsDir, 'old-run');
  const externalDir = path.join(root, 'outside-run');
  await mkdir(keepRunDir, { recursive: true });
  await mkdir(oldRunDir, { recursive: true });
  await mkdir(externalDir, { recursive: true });
  await writeFile(path.join(oldRunDir, 'summary.json'), '{"status":"fail"}', 'utf-8');
  await writeFile(path.join(externalDir, 'sentinel.txt'), 'keep me', 'utf-8');
  await symlink(externalDir, path.join(recipeRunsDir, 'linked-run'));
  await writeFile(
    path.join(artifactsDir, 'latest-valid-recipe-run.json'),
    JSON.stringify({
      version: 1,
      runId: 'keep-run',
      relativeArtifactRoot: 'recipe-runs/keep-run',
    }),
    'utf-8',
  );

  await pruneRecipeRunHistory(artifactsDir);

  assert.equal(existsSync(keepRunDir), true);
  assert.equal(existsSync(oldRunDir), false);
  assert.equal(existsSync(path.join(recipeRunsDir, 'linked-run')), true);
  assert.equal(existsSync(path.join(externalDir, 'sentinel.txt')), true);
});

test('pruneRecipeRunHistory warns when latest-valid recipe-run pointer is invalid', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-run-completion-invalid-pointer-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const artifactsDir = path.join(root, 'artifacts');
  await mkdir(artifactsDir, { recursive: true });
  await writeFile(
    path.join(artifactsDir, 'latest-valid-recipe-run.json'),
    JSON.stringify({
      version: 1,
      runId: 'bad-run',
      relativeArtifactRoot: '../outside',
    }),
    'utf-8',
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown, ...rest: unknown[]) => {
    warnings.push([message, ...rest].map((part) => String(part)).join(' '));
  };
  t.after(() => {
    console.warn = originalWarn;
  });

  await pruneRecipeRunHistory(artifactsDir);

  assert.ok(
    warnings.some((warning) => warning.includes('invalid latest valid recipe-run pointer')),
  );
});

test('pruneRecipeRunHistory keeps cached history when promoted run cache is missing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-run-completion-missing-promoted-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const artifactsDir = path.join(root, 'artifacts');
  const recipeRunsDir = path.join(artifactsDir, 'recipe-runs');
  const oldRunDir = path.join(recipeRunsDir, 'old-run');
  const anotherRunDir = path.join(recipeRunsDir, 'another-run');
  await mkdir(oldRunDir, { recursive: true });
  await mkdir(anotherRunDir, { recursive: true });
  await writeFile(path.join(oldRunDir, 'summary.json'), '{"status":"pass"}', 'utf-8');
  await writeFile(path.join(anotherRunDir, 'summary.json'), '{"status":"fail"}', 'utf-8');
  await writeFile(
    path.join(artifactsDir, 'latest-valid-recipe-run.json'),
    JSON.stringify({
      version: 1,
      runId: 'missing-run',
      relativeArtifactRoot: 'recipe-runs/missing-run',
    }),
    'utf-8',
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown, ...rest: unknown[]) => {
    warnings.push([message, ...rest].map((part) => String(part)).join(' '));
  };
  t.after(() => {
    console.warn = originalWarn;
  });

  await pruneRecipeRunHistory(artifactsDir);

  assert.equal(existsSync(oldRunDir), true);
  assert.equal(existsSync(anotherRunDir), true);
  assert.ok(warnings.some((warning) => warning.includes('promoted run cache is missing')));
});

async function publishPackageFixture(t: test.TestContext, name: string) {
  const testId = `${name}-${process.pid}-${Date.now()}`;
  const poolFile = path.join(poolDirectory(), `${testId}.json`);
  const workerRepo = await mkdtemp(path.join(tmpdir(), `${testId}-worker-`));
  const taskRelDir = `test/${testId}`;
  const taskDir = path.join(farmslotRoot(), '.sandbox/farmslot-farm/tasks', taskRelDir);
  const taskFile = path.join(taskDir, 'TASK.md');
  const workerTaskDir = path.join(workerRepo, '.sandbox/farmslot-farm/worker-task', taskRelDir);
  const workerArtifacts = path.join(workerTaskDir, 'artifacts');
  const slotId = `${testId}-slot`;
  t.after(async () => {
    // The pool entry goes first: a leftover one breaks other suites' slot lookups.
    await rm(poolFile, { force: true });
    await rm(taskDir, { recursive: true, force: true });
    await rm(workerRepo, { recursive: true, force: true });
  });
  await mkdir(workerArtifacts, { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(taskFile, '# publish package test\n');
  await writeFile(path.join(workerTaskDir, 'TASK.md'), '# publish package test\n');
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'localhost',
      project: 'farmslot-farm',
      platform: 'cli',
      os: 'darwin',
      host: 'localhost',
      ssh_user: userInfo().username,
      slots: [{ id: slotId, enabled: true, repo: workerRepo, session: slotId }],
    }),
  );
  const put = async (relativePath: string, content: string | Buffer = 'x\n') => {
    await mkdir(path.dirname(path.join(workerArtifacts, relativePath)), { recursive: true });
    await writeFile(path.join(workerArtifacts, relativePath), content);
  };
  const run = makeRun({ id: testId, project: 'farmslot-farm', slotId, taskFile });
  return { taskDir, workerArtifacts, put, run };
}

function captureWarnings(t: test.TestContext): string[] {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown, ...rest: unknown[]) => {
    warnings.push([message, ...rest].map((part) => String(part)).join(' '));
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  return warnings;
}

test('incremental mirror keeps matches, removes stale files and accepts a zero-transfer refresh', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(
    t,
    'mirror-incremental',
  );
  await put('report.md', 'first');
  await put('evidence/keep.log', 'kept');
  await put('evidence/removed.log', 'old');
  const options = { requireSourceArtifacts: true };
  const key = { family: 'artifacts', runId: run.id } as const;
  const revision = resourceRevisions.revision(key);
  assert.equal(await refreshArtifactMirror(run, options), 3);
  assert.equal(resourceRevisions.revision(key), revision + 1, 'Actual mirror arrival must notify');
  const artifacts = path.join(taskDir, 'artifacts');
  const kept = path.join(artifacts, 'evidence/keep.log');
  await utimes(kept, 1, 1);
  await writeFile(path.join(artifacts, 'pr-package.json'), 'gateway-owned');
  await rm(path.join(workerArtifacts, 'evidence/removed.log'));
  await put('report.md', 'other');
  assert.equal(await refreshArtifactMirror(run, options), 1);
  assert.equal((await stat(kept)).mtimeMs, 1000);
  assert.equal(existsSync(path.join(artifacts, 'evidence/removed.log')), false);
  assert.equal(await readFile(path.join(artifacts, 'pr-package.json'), 'utf8'), 'gateway-owned');
  const unchanged = resourceRevisions.revision(key);
  assert.equal(await refreshArtifactMirror(run, options), 0);
  assert.equal(resourceRevisions.revision(key), unchanged, 'An unchanged mirror must stay quiet');
  await writeFile(path.join(artifacts, 'report.md'), 'wrong');
  assert.equal(await refreshArtifactMirror(run, options), 1);
  assert.equal(await readFile(path.join(artifacts, 'report.md'), 'utf8'), 'other');
});

// Run 942d189f: task init mirrored the frozen runtime receipt to the gateway, then the
// worker never launched and the slot's artifacts were lost. Its final retention must keep
// the gateway copy, not prune it to match the empty source.
test('an empty source keeps the gateway mirror when the caller keeps it without a source', async (t) => {
  const { taskDir, workerArtifacts, run } = await publishPackageFixture(t, 'mirror-empty-source');
  await mkdir(workerArtifacts, { recursive: true });
  const receipt = path.join(taskDir, 'artifacts/harness-provenance.json');
  await mkdir(path.dirname(receipt), { recursive: true });
  await writeFile(receipt, '{"frozen":true}\n');
  let emptySource = 0;
  const keep = { keepMirrorWithoutSource: true, onEmptySource: () => void emptySource++ };
  assert.equal(await refreshArtifactMirror(run, keep), 0);
  assert.equal(emptySource, 1);
  assert.equal(await readFile(receipt, 'utf8'), '{"frozen":true}\n');
  await assert.rejects(
    refreshArtifactMirror(run, { requireSourceArtifacts: true }),
    /no source artifacts/,
  );
  assert.equal(await refreshArtifactMirror(run), 0);
  assert.equal(existsSync(receipt), false, 'an ordinary refresh mirrors the empty source');
  await writeFile(path.join(workerArtifacts, 'report.md'), 'slot report');
  assert.equal(await refreshArtifactMirror(run, keep), 1);
  assert.equal(emptySource, 1, 'a non-empty source is not reported empty');
});

test('a task the mirror cannot inspect on the slot is reported as an empty source', async (t) => {
  const { run } = await publishPackageFixture(t, 'mirror-uninspectable-source');
  let emptySource = 0;
  const keep = { keepMirrorWithoutSource: true, onEmptySource: () => void emptySource++ };
  assert.equal(await refreshArtifactMirror({ ...run, slotId: null }, keep), 0);
  assert.equal(emptySource, 1, 'no slot');
  const authored = {
    ...run,
    taskFile: path.join(path.parse(run.taskFile!).root, 'authored', 'AUTHORED.md'),
  };
  assert.equal(await refreshArtifactMirror(authored, keep), 0);
  assert.equal(emptySource, 2, 'a task outside the task root');
});

test('a prune-only mirror notifies even when it transfers no files', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(
    t,
    'mirror-prune-notice',
  );
  await put('report.md', 'kept');
  await put('evidence/removed.log', 'removed later');
  assert.equal(await refreshArtifactMirror(run), 2);
  const key = { family: 'artifacts', runId: run.id } as const;
  const revision = resourceRevisions.revision(key);
  await rm(path.join(workerArtifacts, 'evidence/removed.log'));
  assert.equal(await refreshArtifactMirror(run), 0);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/evidence/removed.log')), false);
  assert.equal(resourceRevisions.revision(key), revision + 1);
  assert.equal(await refreshArtifactMirror(run), 0);
  assert.equal(resourceRevisions.revision(key), revision + 1);
});

test('a refused media copy still publishes its completed pruning without claiming success', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(
    t,
    'mirror-failed-notice',
  );
  await put('obsolete.log', 'old');
  assert.equal(await refreshArtifactMirror(run), 1);
  await rm(path.join(workerArtifacts, 'obsolete.log'));
  await put('fresh.png', 'new media');
  // This run is absent from the live store: the real acquisition fence must refuse it.
  const acquisition = createRunArtifactAcquisition(run);
  const key = { family: 'artifacts', runId: run.id } as const;
  const revision = resourceRevisions.revision(key);
  await assert.rejects(
    refreshArtifactMirror(run, { acquisition }),
    /Run attempt changed while acquiring retained media/,
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/obsolete.log')), false);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/fresh.png')), false);
  assert.equal(resourceRevisions.revision(key), revision + 1);
  await assert.rejects(
    refreshArtifactMirror(run, { acquisition }),
    /Run attempt changed while acquiring retained media/,
  );
  assert.equal(resourceRevisions.revision(key), revision + 1, 'An unchanged refusal stays quiet');
});

test('publication preflight refuses a missing selected engine manifest before touching the mirror', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-preflight');
  const attempt = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: attempt, relativeArtifactRoot: `recipe-runs/${attempt}` }),
  );
  await put(`recipe-runs/${attempt}/summary.json`, '{}');
  await put('report.md', 'fresh report');
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  const retained = path.join(taskDir, 'artifacts/report.md');
  await writeFile(retained, 'previous mirror');
  await assert.rejects(
    refreshArtifactMirror({ ...run, recordedEvidenceContractVersion: 1 }, { forPublication: true }),
    (error: unknown) => (error as { code?: string }).code === 'evidence-selection-missing',
  );
  assert.equal(await readFile(retained, 'utf8'), 'previous mirror');
  assert.equal(existsSync(path.join(taskDir, 'artifacts/latest-valid-recipe-run.json')), false);
  // No-code completion still captures the fresh report for an inspectable gate.
  assert.ok(await refreshArtifactMirror({ ...run, recordedEvidenceContractVersion: 1 }));
  assert.equal(await readFile(retained, 'utf8'), 'fresh report');
});

test('publication preflight admits a clean base-commit before attempt the run has not captured yet', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-before-attempt');
  const baseSha = 'a'.repeat(40);
  const before = 'recipe-runs/base-attempt';
  const selected = 'recipe-runs/head-attempt';
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: 'head-attempt', relativeArtifactRoot: selected }),
  );
  await put(`${selected}/evidence-manifest.json`, JSON.stringify({ version: 1, standalone: [] }));
  await put(`${selected}/after.png`, 'after');
  await put(
    `${before}/artifact-manifest.json`,
    JSON.stringify({ version: 1, artifacts: [{ path: 'before.png', type: 'screenshot' }] }),
  );
  await put(`${before}/before.png`, 'before');
  await put(`${before}/summary.json`, JSON.stringify({ taskActions: [] }));
  await put(`${selected}/summary.json`, JSON.stringify({ taskActions: [] }));
  const provenance = { schemaVersion: 1, git_ref: baseSha, dirty: false, branch: 'detached' };
  await put(`${before}/product-provenance.json`, JSON.stringify(provenance));
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      version: 1,
      before_after_pairs: [
        { label: 'Screen', before: `${before}/before.png`, after: `${selected}/after.png` },
      ],
    }),
  );
  // No earlier capture: the run inventory cannot list the newly declared attempt yet.
  const uncaptured = {
    ...run,
    recordedEvidenceContractVersion: 1,
    worktreeHeadAtDispatch: baseSha,
  };
  assert.equal(uncaptured.output, undefined);
  await refreshArtifactMirror(uncaptured, { forPublication: true });
  assert.equal(existsSync(path.join(taskDir, 'artifacts', before, 'before.png')), true);
  // Capture admission still pins the copied bytes and provenance.
  const inventory = await scanArtifacts(taskDir);
  assert.ok(
    await resolvePublicationManifest(
      taskDir,
      undefined,
      undefined,
      1,
      publicationBaselineContext(uncaptured, inventory),
    ),
  );
  await put(
    `${selected}/summary.json`,
    JSON.stringify({
      taskActions: [{ action: 'task.read_text', digest: `sha256:${'a'.repeat(64)}` }],
    }),
  );
  await assert.rejects(
    refreshArtifactMirror(uncaptured, { forPublication: true }),
    /Cannot publish recipe.*task-action.*task.read_text/,
  );
  await put(`${selected}/summary.json`, JSON.stringify({ taskActions: [] }));
  // A dirty before attempt is still refused on the worker, before the mirror changes.
  await put(`${before}/product-provenance.json`, JSON.stringify({ ...provenance, dirty: true }));
  await assert.rejects(
    refreshArtifactMirror(uncaptured, { forPublication: true }),
    /comes from recipe attempt recipe-runs\/base-attempt, recorded with uncommitted changes\. .*--action attest-before-attempt --recipe-run base-attempt/,
  );
  assert.deepEqual(
    JSON.parse(
      await readFile(path.join(taskDir, 'artifacts', before, 'product-provenance.json'), 'utf8'),
    ),
    provenance,
  );
});

test('refreshArtifactMirror collects named, step-dir and top-level text and media files, not scratch trees', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-scope');
  const warnings = captureWarnings(t);
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Deep shot', file: 'goal/session/round-3/shots/deep.png' }],
    }),
  );
  await put('goal/session/round-3/shots/deep.png', 'png');
  await put('goal/repo-copy/src/index.ts', 'export {};\n');
  await put('goal/repo-copy/notes.md', '# scratch\n');
  await put('pr-body.md', '# PR\n');
  await put('report.md', '# Report\n');
  await put('after.png', 'png');
  await put('report.html', Buffer.alloc(13 * 1024 * 1024, 'a'));
  await put('dump.bin', 'binary');
  await put('experiment-manifest.json', '{"worker":true}\n');
  await put('recipe-run/report.md', '# Recipe run\n');
  await put('recipe-run/after-step.png', 'png');
  await put('recipe-run-baseline/summary.json', '{}\n');
  await put('recipe-library/recipes/flow.recipe.json', '{}\n');
  await put('recipe-library/node_modules/dep/index.js', 'module.exports = 1;\n');
  await put('recipe-library/vendor/.git/HEAD', 'ref: refs/heads/main\n');
  await put('recipe-harness/verify/result.json', '{}\n');
  await put('recipe-harness/source/node_modules/x/index.js', 'x\n');
  await symlink(path.join(workerArtifacts, 'report.md'), path.join(workerArtifacts, 'linked.md'));

  await refreshArtifactMirror(run);

  const has = (relativePath: string) => existsSync(path.join(taskDir, 'artifacts', relativePath));
  assert.equal(has('goal/session/round-3/shots/deep.png'), true);
  assert.equal(has('goal/repo-copy'), false);
  assert.equal(has('pr-body.md'), true);
  assert.equal(has('report.md'), true);
  assert.equal(has('evidence-manifest.json'), true);
  assert.equal(has('after.png'), true);
  assert.equal(has('report.html'), true, 'a 13 MB report is kept');
  assert.equal(has('dump.bin'), false);
  assert.equal(has('experiment-manifest.json'), false);
  assert.equal(has('linked.md'), false);
  assert.equal(has('recipe-run/report.md'), true);
  assert.equal(has('recipe-run/after-step.png'), true);
  assert.equal(has('recipe-run-baseline/summary.json'), true);
  assert.equal(has('recipe-library/recipes/flow.recipe.json'), true);
  assert.equal(has('recipe-library/node_modules'), false);
  assert.equal(has('recipe-library/vendor/.git'), false);
  assert.equal(has('recipe-harness/verify/result.json'), true);
  assert.equal(has('recipe-harness/source'), false);
  assert.ok(
    warnings.some(
      (warning) =>
        warning.includes('left out 1 top-level file(s) that are not text or media (dump.bin)') &&
        warning.includes('1 symlink(s) (linked.md)'),
    ),
    warnings.join('\n'),
  );
});

test('refreshArtifactMirror keeps subdirectory media the PR body cites without a manifest', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-cited');
  await put(
    'pr-description.md',
    [
      '## Evidence',
      '![after](artifacts/proof/after-fix.png)',
      'Recording: `.task/fix/abc/artifacts/videos/walkthrough.mp4`',
      '[Full iOS recording](scale-e2e-run/videos/recipe-run.mp4)',
      '![linked](proof/linked.png)',
      '![remote](https://example.com/artifacts/remote.png)',
      '![escape](../outside.png)',
    ].join('\n'),
  );
  await put('proof/after-fix.png', 'png');
  await put('proof/unrelated.png', 'png');
  await put('proof/real.png', 'real png');
  await symlink('real.png', path.join(workerArtifacts, 'proof/linked.png'));
  await put('videos/walkthrough.mp4', 'mp4');
  await put('scale-e2e-run/videos/recipe-run.mp4', 'mp4');
  await writeFile(path.join(path.dirname(workerArtifacts), 'outside.png'), 'outside');

  await refreshArtifactMirror(run);

  const has = (relativePath: string) => existsSync(path.join(taskDir, 'artifacts', relativePath));
  assert.equal(has('proof/after-fix.png'), true);
  assert.equal(has('videos/walkthrough.mp4'), true);
  assert.equal(has('scale-e2e-run/videos/recipe-run.mp4'), true);
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/proof/linked.png'), 'utf-8'),
    'real png',
    'a cited symlink is copied as its target',
  );
  assert.equal(has('proof/unrelated.png'), false);
  assert.equal(existsSync(path.join(taskDir, 'outside.png')), false);
});

test('refreshArtifactMirror retains selected screenshots and both referenced attempt packages', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(
    t,
    'mirror-selected-attempts',
  );
  for (const id of ['first', 'second']) {
    await put(`recipe-runs/${id}/artifact-manifest.json`, '{"version":1,"artifacts":[]}');
    await put(`recipe-runs/${id}/summary.json`, '{"status":"pass"}');
    await put(`recipe-runs/${id}/trace.json`, '[]');
    await put(`recipe-runs/${id}/screenshots/result.png`, `${id} screenshot`);
  }
  await put('recipe-runs/unselected/summary.json', '{}');
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/second' }),
  );
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      standalone: ['first', 'second'].map((id) => ({
        label: id,
        file: `artifacts/recipe-runs/${id}/screenshots/result.png`,
      })),
    }),
  );
  await refreshArtifactMirror(run);
  for (const id of ['first', 'second']) {
    for (const file of [
      'artifact-manifest.json',
      'summary.json',
      'trace.json',
      'screenshots/result.png',
    ]) {
      assert.ok(existsSync(path.join(taskDir, 'artifacts/recipe-runs', id, file)), `${id}/${file}`);
    }
    assert.equal(
      await readFile(
        path.join(taskDir, 'artifacts/recipe-runs', id, 'screenshots/result.png'),
        'utf8',
      ),
      `${id} screenshot`,
    );
  }
  assert.equal(existsSync(path.join(taskDir, 'artifacts/recipe-runs/unselected')), false);
  await put('recipe-runs/second/screenshots/new.png', 'new screenshot');
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      standalone: [{ label: 'new', file: 'artifacts/recipe-runs/second/screenshots/new.png' }],
    }),
  );
  await refreshArtifactMirror(run);
  assert.ok(existsSync(path.join(taskDir, 'artifacts/recipe-runs/second/screenshots/new.png')));
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts/recipe-runs/second/screenshots/result.png')),
    false,
  );
  assert.ok(existsSync(path.join(workerArtifacts, 'recipe-runs/second/screenshots/result.png')));
});

test('refreshArtifactMirror retains every indexed screenshot beyond the curated evidence selection', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-indexed-screenshots');
  const root = 'recipe-runs/recorded';
  const screenshots = Array.from({ length: 16 }, (_, i) => `screenshots/step-${i + 1}.png`);
  await put(
    `${root}/artifact-manifest.json`,
    JSON.stringify({
      version: 1,
      artifacts: screenshots.map((file) => ({ type: 'screenshot', path: file })),
    }),
  );
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({
      version: 1,
      relativeArtifactRoot: root,
    }),
  );
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      standalone: screenshots
        .slice(0, 14)
        .map((file) => ({ label: file, file: `${root}/${file}` })),
    }),
  );
  await put(
    `${root}/evidence-manifest.json`,
    JSON.stringify({
      standalone: screenshots.slice(0, 14).map((file) => ({ label: file, file })),
    }),
  );
  for (const file of screenshots) await put(`${root}/${file}`, file);
  await put(`${root}/screenshots/unindexed.png`, 'raw spool');

  await refreshArtifactMirror(run);

  for (const file of screenshots) {
    assert.equal(await readFile(path.join(taskDir, 'artifacts', root, file), 'utf8'), file);
  }
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts', root, 'screenshots/unindexed.png')),
    false,
  );
});

test('refreshArtifactMirror keeps recipe packages whole by marker, within the depth bound', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-packages');
  await put('recipe-run-1/artifact-manifest.json', '{"version":1,"artifacts":[]}\n');
  await put('recipe-run-1/summary.json', '{}\n');
  await put('recipe-run-1/trace.json', '[]\n');
  await put('recipe-run-1/report.md', '# Run\n');
  await put('recipe-run-1/videos/recipe-run.mp4', 'mp4');
  await put('recipe-run-1/videos/recipe-run.mp4.timeline.json', '[]\n');
  await put('recipe-run-1/network/run-summary.json', '{}\n');
  await put('goal/repo-copy/src/index.ts', 'export {};\n');
  await put('goal/repo-copy/videos/clip.mp4', 'mp4');
  await put('deep/a/b/c/artifact-manifest.json', '{}\n');
  await put('deep/a/b/c/clip.mp4', 'mp4');

  await refreshArtifactMirror(run);

  const has = (relativePath: string) => existsSync(path.join(taskDir, 'artifacts', relativePath));
  for (const file of [
    'artifact-manifest.json',
    'summary.json',
    'trace.json',
    'report.md',
    'videos/recipe-run.mp4',
    'videos/recipe-run.mp4.timeline.json',
    'network/run-summary.json',
  ]) {
    assert.equal(has(`recipe-run-1/${file}`), true, file);
  }
  assert.equal(has('goal'), false, 'a scratch tree without markers is dropped');
  assert.equal(has('deep'), false, 'a marker past the depth bound is ignored');
});

test('refreshArtifactMirror keeps a worker package under a review-like name and any manifest-named file', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-worker-review');
  const pkg = 'review-fix-20261009/after-flag-off';
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      version: 1,
      standalone: [
        { label: 'Flag off', file: `${pkg}/screenshots/flag-off.png` },
        { label: 'Repro input', file: 'repro/before-broken-timeline.json' },
        { label: 'Missing log', file: 'repro/missing.log' },
      ],
    }),
  );
  await put(`${pkg}/screenshots/flag-off.png`, 'png');
  await put(`${pkg}/artifact-manifest.json`, '{"version":1,"artifacts":[]}\n');
  await put(`${pkg}/summary.json`, '{}\n');
  await put(`${pkg}/trace.json`, '[]\n');
  await put('repro/before-broken-timeline.json', '{}\n');
  await put('review-1/review.md', 'gateway review\n');

  await refreshArtifactMirror(run);

  const has = (relativePath: string) => existsSync(path.join(taskDir, 'artifacts', relativePath));
  for (const file of [
    'screenshots/flag-off.png',
    'artifact-manifest.json',
    'summary.json',
    'trace.json',
  ]) {
    assert.equal(has(`${pkg}/${file}`), true, file);
  }
  assert.equal(has('repro/before-broken-timeline.json'), true);
  assert.equal(has('review-1'), false, "a numbered review directory is the gateway's");
});

test('refreshArtifactMirror retains every gate review result, whatever started the review', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-gate-reviews');
  const result = JSON.stringify({ schemaVersion: 1, verdict: 'pass', issues: [] });
  const sources = ['dispatch', 'human-gate', 'pipeline'] as const;
  const paths = sources.map(
    (source) => `artifacts/review-${run.id}-${source}/review-loop-1/review-result.json`,
  );
  for (const artifactPath of paths) await put(artifactPath.slice('artifacts/'.length), result);
  const reviews: ReviewStatus[] = sources.map((source, index) => ({
    id: `${source}-review`,
    source,
    mode: 'cold',
    loopNumber: 1,
    verdict: 'pass',
    unresolvedCount: 0,
    attempts: [
      {
        mode: 'cold',
        loopNumber: 1,
        verdict: 'pass',
        unresolvedCount: 0,
        artifactPaths: [paths[index]!],
      },
    ],
  }));

  await refreshArtifactMirror({ ...run, engineState: { publishGate: { reviews } } });

  for (const artifactPath of paths)
    assert.equal(await readFile(path.join(taskDir, artifactPath), 'utf8'), result, artifactPath);
});

test('refreshArtifactMirror fails when a snapshot link cannot be resolved for a reason other than dangling', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-realpath');
  await put('report.md', '# Report\n');
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: 'run-1', relativeArtifactRoot: 'recipe-runs/run-1' }),
  );
  await put('recipe-runs/run-1/summary.json', '{}\n');
  // The link leads through a directory the gateway may not search: realpath
  // fails with EACCES, which is not a dangling link, so the count is unknown.
  const locked = path.join(path.dirname(workerArtifacts), 'locked');
  await mkdir(path.join(locked, 'inner'), { recursive: true });
  await symlink(path.join(locked, 'inner'), path.join(workerArtifacts, 'recipe-runs/run-1/link'));
  await chmod(locked, 0o600);
  try {
    await assert.rejects(() => refreshArtifactMirror(run), /EACCES/);
  } finally {
    // Restored here: the fixture's own cleanup runs first among the t.after hooks.
    await chmod(locked, 0o700);
  }
  assert.equal(existsSync(path.join(taskDir, 'artifacts/report.md')), false);
});

test('a rejected publication declaration cannot prune selected attempt screenshots', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-selected-retention');
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/current' }),
  );
  await put('recipe-runs/current/summary.json', '{}');
  await put('recipe-runs/current/screenshots/first-proof.png', 'selected first capture');
  await put(
    'recipe-runs/current/evidence-manifest.json',
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Current', file: 'screenshots/first-proof.png' }],
    }),
  );
  await put('recipe-runs/prior/prior.png', 'prior capture');
  await put(
    'recipe-runs/prior/artifact-manifest.json',
    JSON.stringify({ version: 1, artifacts: [{ path: 'prior.png', type: 'screenshot' }] }),
  );
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Prior', file: 'recipe-runs/prior/prior.png' }],
    }),
  );
  run.recordedEvidenceContractVersion = 1;
  await refreshArtifactMirror(run);
  assert.equal(
    await readFile(
      path.join(taskDir, 'artifacts/recipe-runs/current/screenshots/first-proof.png'),
      'utf8',
    ),
    'selected first capture',
  );
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/recipe-runs/prior/prior.png'), 'utf8'),
    'prior capture',
  );
});

test('refreshArtifactMirror counts the promoted snapshot before clearing the mirror', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-snapshot');
  await put('report.md', '# Report\n');
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: 'run-1', relativeArtifactRoot: 'recipe-runs/run-1' }),
  );
  await put('recipe-runs/run-1/summary.json', '{}\n');
  await put('recipe-runs/run-1/videos/run.mp4', '');
  // Sparse: the guard reads sizes from stat, so no data is written.
  await truncate(path.join(workerArtifacts, 'recipe-runs/run-1/videos/run.mp4'), 700 * 1024 ** 2);
  await put('recipe-runs/run-1/screenshots/raw.png', '');
  await truncate(
    path.join(workerArtifacts, 'recipe-runs/run-1/screenshots/raw.png'),
    2 * 1024 ** 3,
  );
  await symlink('videos', path.join(workerArtifacts, 'recipe-runs/run-1/videos-again'));
  await writeFile(path.join(taskDir, 'artifacts/previous.md'), 'previous mirror\n');

  await assert.rejects(
    () => refreshArtifactMirror(run),
    (error: Error) => {
      assert.match(error.message, /would mirror 5 file\(s\), 1\.4 GB /);
      assert.match(
        error.message,
        /Largest directories by size: artifacts\/recipe-runs\/run-1\/ 1\.4 GB in 3 file\(s\); artifacts\/ \(top-level files\)/,
      );
      return true;
    },
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/report.md')), false);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/previous.md')), true);
});

test('refreshArtifactMirror fails fast on an oversized package, listing the five largest directories', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-cap');
  await put('report.md', '# Report\n');
  // Sparse files: the size guard reads sizes from stat, so no data is written.
  for (let i = 1; i <= 6; i++) {
    await put(`recipe-library/scratch-${i}/blob.bin`, '');
    await truncate(
      path.join(workerArtifacts, `recipe-library/scratch-${i}/blob.bin`),
      i * 100 * 1024 ** 2,
    );
  }
  await writeFile(path.join(taskDir, 'artifacts/previous.md'), 'previous mirror\n');

  await assert.rejects(
    () => refreshArtifactMirror(run),
    (error: Error) => {
      assert.match(error.message, /publish package would mirror 7 file\(s\), 2\.1 GB from /);
      assert.match(error.message, /over the size cap of 1\.0 GB\./);
      assert.match(
        error.message,
        /Largest directories by size: artifacts\/recipe-library\/scratch-6\/ 600\.0 MB in 1 file\(s\); artifacts\/recipe-library\/scratch-5\/ 500\.0 MB/,
      );
      assert.match(error.message, /scratch-2\/ 200\.0 MB in 1 file\(s\)\. Keep clones/);
      assert.doesNotMatch(error.message, /scratch-1\//);
      return true;
    },
  );
  assert.equal(existsSync(path.join(taskDir, 'artifacts/report.md')), false);
  assert.equal(existsSync(path.join(taskDir, 'artifacts/previous.md')), true);
});

test('recipe replay delivers canonical task actions and modes in its input batch', async (t) => {
  const { taskDir, workerArtifacts, run } = await publishPackageFixture(t, 'task-action-replay');
  const { loadSlotVars } = await import('../core/config.js');
  const { pushRunRecipeToSlot } = await import('./artifact-mirror.js');
  const { stat } = await import('node:fs/promises');
  const relative = 'task-actions/actions/mobile/task/probe.mjs';
  await mkdir(path.join(taskDir, 'artifacts', path.dirname(relative)), { recursive: true });
  const source = path.join(taskDir, 'artifacts', relative);
  await writeFile(source, 'export default () => true;\n', { mode: 0o750 });
  await writeFile(path.join(taskDir, 'artifacts/recipe.json'), '{}');
  assert.ok(run.slotId);
  assert.equal(await pushRunRecipeToSlot(run, await loadSlotVars(run.slotId)), 2);
  assert.equal(
    await readFile(path.join(workerArtifacts, relative), 'utf8'),
    'export default () => true;\n',
  );
  assert.equal((await stat(path.join(workerArtifacts, relative))).mode & 0o777, 0o750);
});

// Run 09501e29 (TAT-4671): the worker's five task-local actions were retained and
// the selected attempt (proof-09) referenced the current library, but publication
// flattened the task-action references of EVERY publication root, so the earlier
// attempts' stale digest (proof-04..07) was expected too. `expected.size !== 1`
// then refused with "library digest does not match the recorded recipe: expected
// <new>, <stale>, found <new>" — a run blocked by its own superseded evidence,
// with the found digest matching the selected attempt. Only the selected latest
// valid run's references may be validated; retained attempts are never pruned.
test('publication validates the selected attempt’s task-action references only', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(
    t,
    'mirror-selected-actions',
  );
  const selected = 'recipe-runs/head-attempt';
  const superseded = 'recipe-runs/base-attempt';
  await put(
    'task-actions/manifests/terminal.action-manifest.json',
    JSON.stringify({
      $schema: 'action-manifest-v1',
      actions: { 'container.inspect': { description: 'inspect' } },
    }),
  );
  await put('task-actions/actions/terminal/container/inspect.mjs', 'export default () => true;\n');
  const { digestRecipeLibrary, readRecipeLibraryManifest } =
    await import('@farmslot/recipe-runner');
  const libraryRoot = path.join(workerArtifacts, 'task-actions');
  const digest = await digestRecipeLibrary(
    libraryRoot,
    await readRecipeLibraryManifest(libraryRoot),
  );
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: 'head-attempt', relativeArtifactRoot: selected }),
  );
  await put(`${selected}/evidence-manifest.json`, JSON.stringify({ version: 1, standalone: [] }));
  await put(`${selected}/after.png`, 'after');
  await put(
    `${selected}/summary.json`,
    JSON.stringify({ taskActions: [{ action: 'container.inspect', digest }] }),
  );
  // The superseded attempt ran before the library moved, so it records the old digest.
  await put(
    `${superseded}/artifact-manifest.json`,
    JSON.stringify({ version: 1, artifacts: [{ path: 'before.png', type: 'screenshot' }] }),
  );
  await put(`${superseded}/before.png`, 'before');
  await put(
    `${superseded}/summary.json`,
    JSON.stringify({
      taskActions: [{ action: 'container.inspect', digest: `sha256:${'0'.repeat(64)}` }],
    }),
  );
  const baseSha = 'a'.repeat(40);
  await put(
    `${superseded}/product-provenance.json`,
    JSON.stringify({ schemaVersion: 1, git_ref: baseSha, dirty: false, branch: 'detached' }),
  );
  await put(
    'evidence-manifest.json',
    JSON.stringify({
      version: 1,
      before_after_pairs: [
        { label: 'Screen', before: `${superseded}/before.png`, after: `${selected}/after.png` },
      ],
    }),
  );

  await refreshArtifactMirror(
    { ...run, recordedEvidenceContractVersion: 1, worktreeHeadAtDispatch: baseSha },
    { forPublication: true },
  );

  // Both attempts stay retained; only the selected one gates publication.
  assert.equal(existsSync(path.join(taskDir, 'artifacts', superseded, 'before.png')), true);
  assert.equal(existsSync(path.join(taskDir, 'artifacts', selected, 'after.png')), true);
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts/task-actions/actions/terminal/container/inspect.mjs')),
    true,
  );
});

// The narrowing must not weaken the check it narrows: one attempt that records
// two library digests for its own actions is still an incoherent claim.
test('publication still refuses when the selected attempt itself spans two digests', async (t) => {
  const { workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-selected-split');
  const selected = 'recipe-runs/head-attempt';
  await put(
    'task-actions/manifests/terminal.action-manifest.json',
    JSON.stringify({
      $schema: 'action-manifest-v1',
      actions: {
        'container.inspect': { description: 'inspect' },
        'container.kics': { description: 'kics' },
      },
    }),
  );
  await put('task-actions/actions/terminal/container/inspect.mjs', 'export default () => true;\n');
  const { digestRecipeLibrary, readRecipeLibraryManifest } =
    await import('@farmslot/recipe-runner');
  const libraryRoot = path.join(workerArtifacts, 'task-actions');
  const digest = await digestRecipeLibrary(
    libraryRoot,
    await readRecipeLibraryManifest(libraryRoot),
  );
  await put(
    'latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, runId: 'head-attempt', relativeArtifactRoot: selected }),
  );
  await put(`${selected}/evidence-manifest.json`, JSON.stringify({ version: 1, standalone: [] }));
  await put(
    `${selected}/summary.json`,
    JSON.stringify({
      taskActions: [
        { action: 'container.inspect', digest },
        { action: 'container.kics', digest: `sha256:${'0'.repeat(64)}` },
      ],
    }),
  );

  await assert.rejects(
    refreshArtifactMirror({ ...run, recordedEvidenceContractVersion: 1 }, { forPublication: true }),
    /library digest does not match the recorded recipe/,
  );
});

test('refreshArtifactMirror excludes artifacts/calls/* while mirroring recipe packages concurrently', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-excludes-calls');
  // Simulate ad-hoc `recipe-runner call` debug output that contains package markers.
  for (let i = 0; i < 6; i++) {
    await put(`calls/tool-${i}-uuid/summary.json`, '{"ok":true}');
    await put(`calls/tool-${i}-uuid/trace.json`, '[]');
    await put(`calls/tool-${i}-uuid/artifact-manifest.json`, '{"version":1,"artifacts":[]}');
    await put(`calls/tool-${i}-uuid/step.log`, `call ${i}`);
  }
  // Genuine recipe packages under recipes/ and runs/ must still be mirrored completely.
  await put('recipes/flow/artifact-manifest.json', '{"version":1,"artifacts":[]}');
  for (let i = 0; i < 12; i++) {
    await put(`recipes/flow/evidence-${i}.txt`, `payload-${i}`);
  }
  await put('runs/smoke-1/summary.json', '{"ok":true}');
  await put('runs/smoke-1/trace.json', '[]');

  const copied = await refreshArtifactMirror(run);
  assert.equal(copied, 15);
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'calls')), false);
  assert.equal(
    existsSync(path.join(taskDir, 'artifacts', 'recipes/flow/artifact-manifest.json')),
    true,
  );
  for (let i = 0; i < 12; i++) {
    assert.equal(
      await readFile(path.join(taskDir, 'artifacts', `recipes/flow/evidence-${i}.txt`), 'utf8'),
      `payload-${i}`,
    );
  }
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'runs/smoke-1/summary.json')), true);
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'runs/smoke-1/trace.json')), true);
});

const failedLearnings = (...receipts: string[]) =>
  [
    '# Learnings v1',
    '',
    ...receipts.flatMap((receipt) => [
      '- recipe-broken: The close selector moved.',
      '  recipe: artifacts/recipe.json#close',
      `  failed: ${receipt}`,
    ]),
    '',
  ].join('\n');

for (const promoted of [true, false]) {
  test(`refreshArtifactMirror keeps failed runs the learnings cite, ${promoted ? 'beside' : 'without'} a promoted run`, async (t) => {
    const { taskDir, put, run } = await publishPackageFixture(t, `mirror-cited-${promoted}`);
    for (const id of ['passed', 'cited', 'uncited']) {
      await put(`recipe-runs/${id}/summary.json`, '{}');
      await put(`recipe-runs/${id}/trace.json`, `${id} trace`);
    }
    if (promoted)
      await put(
        'latest-valid-recipe-run.json',
        JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/passed' }),
      );
    await put(
      'learnings.md',
      failedLearnings(
        'artifacts/recipe-runs/cited/trace.json:4',
        'artifacts/recipe-runs/already-gone/trace.json',
      ),
    );
    const local = (file: string) => path.join(taskDir, 'artifacts/recipe-runs', file);
    for (let refresh = 0; refresh < 2; refresh++) {
      await refreshArtifactMirror(run);
      assert.equal(await readFile(local('cited/trace.json'), 'utf8'), 'cited trace');
      assert.ok(existsSync(local('cited/summary.json')));
      assert.equal(existsSync(local('passed/trace.json')), promoted);
      assert.equal(existsSync(local('uncited')), false);
      assert.equal(existsSync(local('already-gone')), false);
    }
  });
}

test('refreshArtifactMirror keeps a cited failed run whole when the evidence manifest names a file in it', async (t) => {
  const { taskDir, put, run } = await publishPackageFixture(t, 'mirror-cited-manifest');
  await put('recipe-runs/cited/trace.json', 'cited trace');
  await put('recipe-runs/cited/shot.png', 'shot');
  await put(
    'evidence-manifest.json',
    JSON.stringify({ standalone: [{ label: 'x', file: 'artifacts/recipe-runs/cited/shot.png' }] }),
  );
  await put('learnings.md', failedLearnings('artifacts/recipe-runs/cited/trace.json'));
  await refreshArtifactMirror(run);
  for (const file of ['trace.json', 'shot.png'])
    assert.ok(existsSync(path.join(taskDir, 'artifacts/recipe-runs/cited', file)), file);
});

test('a cited failed run that breaks the size caps or cannot be listed never fails the mirror', async (t) => {
  const { taskDir, workerArtifacts, put, run } = await publishPackageFixture(t, 'mirror-cited-cap');
  const warnings = captureWarnings(t);
  const local = (file: string) => existsSync(path.join(taskDir, 'artifacts', file));
  await put('report.md', '# Report\n');
  await put('recipe-runs/large/video.mp4', '');
  // Sparse: the guard reads sizes from stat, so no data is written.
  await truncate(path.join(workerArtifacts, 'recipe-runs/large/video.mp4'), 2 * 1024 ** 3);
  await put('recipe-runs/small/trace.json', 'small trace');
  await put(
    'learnings.md',
    failedLearnings(
      'artifacts/recipe-runs/large/trace.json',
      'artifacts/recipe-runs/small/trace.json',
    ),
  );
  await refreshArtifactMirror(run);
  assert.ok(local('report.md') && local('recipe-runs/small/trace.json'));
  assert.equal(local('recipe-runs/large'), false);
  assert.ok(warnings.some((line) => /\(recipe-runs\/large\).*size caps/.test(line)));

  await put('report.md', '# Second report\n');
  const locked = path.join(workerArtifacts, 'recipe-runs/small/locked');
  await mkdir(locked, { mode: 0o000 });
  await refreshArtifactMirror(run);
  assert.match(await readFile(path.join(taskDir, 'artifacts/report.md'), 'utf8'), /Second/);
  assert.ok(warnings.some((line) => /recipe-runs\/small.*scan failed/.test(line)));
});
