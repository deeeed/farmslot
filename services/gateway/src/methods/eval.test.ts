import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_CURSOR_MODEL,
  type EvalExperimentManifest,
  type EvalTrialStartParams,
  type Principal,
  type ResultPackageManifest,
} from '@farmslot/protocol';

import { farmslotRoot } from '../core/config.js';
import {
  computeCandidateStrategyFingerprint,
  computeExperimentKey,
  packageIdFor,
  readEvalExperimentManifest,
  unavailableDiff,
  writeEvalExperimentManifest,
  writeResultPackageManifest,
} from '../evals/package-store.js';
import { candidateWriteLease } from '../evals/trial-admission.js';
import { resolveReviewRunnerModel } from '../review/orchestrator.js';
import { normalizeEvalReplayForTaskWrite } from '../run-engine/eval-replay-normalization.js';
import {
  createRun,
  deleteRun,
  getRun,
  persistRunNow,
  runRecordPath,
  updateRun,
} from '../runs/store.js';
import { runWithSessionOriginator } from '../security/work-originator.js';
import { writeTaskFixture } from '../tasks/writer.test-support.js';

import {
  harnessLifecycleForAxes,
  resolveCandidateTemplateProvenance,
} from './eval/candidate-setup.js';
import { candidateVariant, evalExperimentCreate, evalTrialStart } from './eval.js';

// These tests resolve the committed demo pool's slots (demo-ff-1), which the
// loaders hide unless explicitly opted in.
process.env.FARMSLOT_DEMO_POOL = '1';

async function writeEvalTestFile(root: string, relPath: string, content: string): Promise<void> {
  const filePath = path.join(root, relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf-8');
}

const REFERENCE_DIFF =
  'diff --git a/src/value.ts b/src/value.ts\nindex 1111111..2222222 100644\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+reference\n';

function makeReferencePackage(): ResultPackageManifest {
  return {
    version: 1,
    kind: 'result-package',
    packageId: 'pkg-reference-source',
    packageHash: '',
    status: 'final',
    createdAt: '2026-05-09T00:00:00.000Z',
    finalizedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'family-source',
    objectiveHash: 'objective-source',
    taskProfile: 'fix-bug',
    source: { kind: 'git-ref', ref: 'main', repository: 'owner/repo' },
    role: 'reference',
    diff: unavailableDiff('source-package-diff-missing'),
    axes: { template: { path: 'templates/fix-bug.md', hash: 'template-old' } },
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: ['visual-evidence-missing'],
  };
}

test('proof profile requires a committed QA source instead of starting without the implementation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-proof-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packagePath = path.join(root, 'reference.result-package.json');
  await writeResultPackageManifest(packagePath, makeReferencePackage());
  await assert.rejects(
    evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'proof',
      source: { kind: 'package', packagePath },
      objective: 'Validate the supplied implementation and retain proof.',
      acceptanceCriteria: ['The supplied behavior is observed.'],
      qaProfileId: 'pr',
    }),
    /proof.*committed|committed.*proof/i,
  );
});

test('evalExperimentCreate is idempotent for a package source', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-create-'));
  const evalRoots = new Set<string>();
  try {
    const packagePath = path.join(root, 'reference.result-package.json');
    const sourcePackage = await writeResultPackageManifest(packagePath, makeReferencePackage());
    const first = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source: { kind: 'package', packagePath },
    });
    evalRoots.add(path.dirname(path.dirname(first.experimentManifestPath)));
    const second = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source: { kind: 'package', packagePath },
    });
    const differentObjective = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source: { kind: 'package', packagePath },
      objective: 'Different objective',
    });
    evalRoots.add(path.dirname(path.dirname(differentObjective.experimentManifestPath)));

    assert.equal(first.experimentKey, second.experimentKey);
    assert.equal(first.experimentManifestPath, second.experimentManifestPath);
    assert.equal(first.referencePackage.packageHash, second.referencePackage.packageHash);
    assert.equal(
      first.referencePackage.packageId,
      packageIdFor({ experimentKey: first.experimentKey, role: 'reference' }),
    );
    assert.equal(
      differentObjective.referencePackage.packageId,
      packageIdFor({ experimentKey: differentObjective.experimentKey, role: 'reference' }),
    );
    assert.notEqual(first.referencePackage.packageId, sourcePackage.packageId);
    assert.notEqual(
      first.referencePackage.packageId,
      differentObjective.referencePackage.packageId,
    );
    assert.equal(first.referencePackage.source.kind, 'package');
    assert.equal(
      first.referencePackage.source.kind === 'package'
        ? first.referencePackage.source.packageHash
        : '',
      sourcePackage.packageHash,
    );
    assert.equal(
      first.experimentManifest.case.referencePackageId,
      first.referencePackage.packageId,
    );
    assert.equal(first.experimentManifest.candidateStrategies.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const evalRoot of evalRoots) {
      await rm(evalRoot, { recursive: true, force: true });
    }
  }
});

test('evalExperimentCreate persists dataset hooks and separates experiment keys by dataset item', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-dataset-hooks-'));
  const evalRoots = new Set<string>();
  try {
    const packagePath = path.join(root, 'reference.result-package.json');
    await writeResultPackageManifest(packagePath, makeReferencePackage());
    const source = { kind: 'package' as const, packagePath };
    const first = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
      datasetId: 'template-regression-smoke',
      datasetItemId: 'bugfix-pr-123',
    });
    evalRoots.add(path.dirname(path.dirname(first.experimentManifestPath)));
    const repeat = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
      datasetId: 'template-regression-smoke',
      datasetItemId: 'bugfix-pr-123',
    });
    const differentDataset = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
      datasetId: 'template-regression-expanded',
      datasetItemId: 'bugfix-pr-123',
    });
    const otherDatasetItem = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
      datasetId: 'template-regression-smoke',
      datasetItemId: 'bugfix-pr-456',
    });
    evalRoots.add(path.dirname(path.dirname(otherDatasetItem.experimentManifestPath)));

    // Relabelling waits for a trial that is being recorded, and keeps what it wrote.
    const file = first.experimentManifestPath;
    const recording = candidateWriteLease();
    await recording.acquire(path.dirname(path.dirname(file)), undefined);
    const latest = await readEvalExperimentManifest(file);
    const relabelled = evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
      datasetId: 'relabelled',
      datasetItemId: 'bugfix-pr-123',
    });
    await Promise.race([relabelled, delay(300)]);
    const strategy = { strategyId: 's', label: 's', axes: {}, candidateStrategyFingerprint: 'f' };
    await writeEvalExperimentManifest(file, { ...latest, candidateStrategies: [strategy] });
    recording.release();
    const { experimentManifest } = await relabelled;
    assert.deepEqual(
      [experimentManifest.datasetId, experimentManifest.candidateStrategies.length],
      ['relabelled', 1],
    );

    assert.equal(first.experimentKey, repeat.experimentKey);
    assert.equal(first.experimentKey, differentDataset.experimentKey);
    assert.equal(first.experimentManifest.datasetId, 'template-regression-smoke');
    assert.equal(differentDataset.experimentManifest.datasetId, 'template-regression-expanded');
    assert.equal(first.experimentManifest.datasetItemId, 'bugfix-pr-123');
    assert.equal(first.experimentManifest.case.caseId, 'bugfix-pr-123');
    assert.notEqual(first.experimentKey, otherDatasetItem.experimentKey);
    assert.equal(otherDatasetItem.experimentManifest.datasetItemId, 'bugfix-pr-456');
    assert.equal(
      computeExperimentKey({
        project: first.experimentManifest.project,
        source: first.experimentManifest.case.source,
        taskProfile: first.experimentManifest.case.taskProfile,
        objectiveHash: first.experimentManifest.case.objectiveHash,
        rubricId: first.experimentManifest.rubric.rubricId,
        rubricVersion: first.experimentManifest.rubric.rubricVersion,
        datasetId: first.experimentManifest.datasetId,
        datasetItemId: first.experimentManifest.datasetItemId,
      }),
      first.experimentKey,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const evalRoot of evalRoots) {
      await rm(evalRoot, { recursive: true, force: true });
    }
  }
});

test('evalExperimentCreate hydrates prior-run references from the original PR family diff and evidence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-prior-run-family-reference-'));
  const evalRoots = new Set<string>();
  const runIds: string[] = [];
  t.after(async () => {
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) await deleteRun(runId);
    }
    await rm(root, { recursive: true, force: true });
    for (const evalRoot of evalRoots) {
      await rm(evalRoot, { recursive: true, force: true });
    }
  });

  const familyId = 'family-prior-reference';
  const originalDir = path.join(root, 'original');
  const prCompleteDir = path.join(root, 'pr-complete');
  await writeEvalTestFile(originalDir, 'TASK.md', '# Original');
  await writeEvalTestFile(originalDir, 'artifacts/report.md', 'original report');
  await writeEvalTestFile(originalDir, 'artifacts/after.png', 'png');
  await writeEvalTestFile(prCompleteDir, 'TASK.md', '# PR complete');
  await writeEvalTestFile(prCompleteDir, 'inputs/diff.txt', 'diff --git a/src/a.ts b/src/a.ts');
  await writeEvalTestFile(
    prCompleteDir,
    'inputs/diff-stat.json',
    JSON.stringify({
      source: 'artifact',
      available: true,
      files: 3,
      additions: 236,
      deletions: 66,
      kind: 'review-input',
      artifactPath: 'inputs/diff.txt',
      repository: 'example-org/example-browser',
      prNumber: 42284,
      baseRef: 'main',
      baseSha: 'base-sha',
      headSha: 'head-sha',
      capturedAt: '2026-05-01T00:00:00.000Z',
    }),
  );

  const original = createRun({
    project: 'farmslot-farm',
    flowType: 'fix-bug',
    mode: 'interactive',
    ticketOrPr: 'PROJ-2947',
    familyId,
    taskFile: path.join(originalDir, 'TASK.md'),
    runner: 'codex',
  });
  runIds.push(original.id);
  updateRun(original.id, {
    status: 'done',
    prNumber: 42284,
    completedAt: '2026-05-01T00:00:00.000Z',
  });
  const follow = createRun({
    project: 'farmslot-farm',
    flowType: 'pr-complete',
    mode: 'interactive',
    ticketOrPr: 'example-org/example-browser#42284',
    familyId,
    parentRunId: original.id,
    taskFile: path.join(prCompleteDir, 'TASK.md'),
    runner: 'codex',
  });
  runIds.push(follow.id);
  updateRun(follow.id, {
    status: 'done',
    prNumber: 42284,
    completedAt: '2026-05-01T00:10:00.000Z',
  });

  const result = await evalExperimentCreate({
    project: 'farmslot-farm',
    taskProfile: 'fix-bug',
    source: { kind: 'prior-run', runId: original.id },
    datasetItemId: 'bugfix-pr-42284',
  });
  evalRoots.add(path.dirname(path.dirname(result.experimentManifestPath)));

  assert.equal(result.referencePackage.diff.files, 3);
  assert.equal(result.referencePackage.diff.additions, 236);
  assert.equal(result.referencePackage.diff.kind, 'review-input');
  assert.equal(result.referencePackage.missingData.includes('reference-diff-missing'), false);
  assert.equal(
    result.referencePackage.validationEvidence.some(
      (artifact) => artifact.runId === original.id && artifact.path === 'artifacts/report.md',
    ),
    true,
  );
  assert.equal(
    result.referencePackage.visualEvidence.some(
      (media) =>
        media.artifact.runId === original.id && media.artifact.path === 'artifacts/after.png',
    ),
    true,
  );

  // The same run, once it says no gateway dispatched it, is not a reference.
  updateRun(original.id, {
    importProvenance: {
      importedFromRunId: original.id,
      importedAt: '2026-05-02T00:00:00.000Z',
      mode: 'seed',
      origin: { kind: 'skill-only', attemptId: 'a', repo: null, baseSha: null, headSha: null },
    },
  });
  await assert.rejects(
    evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source: { kind: 'prior-run', runId: original.id },
      datasetItemId: 'bugfix-pr-42284-skill-only',
    }),
    /skill-only run cannot be an eval reference/,
  );
});

test('evalExperimentCreate rejects stale manifests with mismatched experiment keys', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-stale-manifest-'));
  const evalRoots = new Set<string>();
  try {
    const packagePath = path.join(root, 'reference.result-package.json');
    await writeResultPackageManifest(packagePath, makeReferencePackage());
    const source = { kind: 'package' as const, packagePath };
    const first = await evalExperimentCreate({
      project: 'farmslot-farm',
      taskProfile: 'fix-bug',
      source,
    });
    evalRoots.add(path.dirname(path.dirname(first.experimentManifestPath)));
    await writeEvalExperimentManifest(first.experimentManifestPath, {
      ...first.experimentManifest,
      experimentKey: 'stale-dataset-folded-key',
    });
    await assert.rejects(
      () => evalExperimentCreate({ project: 'farmslot-farm', taskProfile: 'fix-bug', source }),
      /stale experimentKey.*Delete the stale eval experiment directory/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const evalRoot of evalRoots) {
      await rm(evalRoot, { recursive: true, force: true });
    }
  }
});

test('evalTrialStart rejects malformed axes before dispatch', async () => {
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {
            // @ts-expect-error negative runtime validation: template axes require structured metadata.
            template: 'bad-shape',
          },
        },
        () => {},
      ),
    /Invalid candidate axes/,
  );
});

test('evalTrialStart rejects a transport that is not tmux or native', async () => {
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {},
          // @ts-expect-error negative runtime validation: transport is only tmux or native.
          transport: 'ssh',
        },
        () => {},
      ),
    /transport must be tmux or native/,
  );
});

test('evalTrialStart rejects a native profile without native transport', async () => {
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {},
          runner: 'pi',
          transport: 'tmux',
          nativeProfile: {
            executionNodeId: 'local',
            runner: 'pi',
            profileId: 'sparks',
            accountContextId: '00000000-0000-4000-8000-000000000001',
          },
        },
        () => {},
      ),
    /Native profile selection requires native worker transport/,
  );
});

test('evalTrialStart rejects a prepare profile that is not a string', async () => {
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {},
          // @ts-expect-error negative runtime validation: prepareProfile is a string profile name.
          prepareProfile: 1,
        },
        () => {},
      ),
    /prepareProfile must be a string/,
  );
});

test('evalTrialStart rejects a domain that is not a lowercase slug', async () => {
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {},
          // @ts-expect-error negative runtime validation: domain is a string slug.
          domain: 1,
        },
        () => {},
      ),
    /domain must be a string/,
  );
  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/missing-eval.json',
          axes: {},
          domain: 'Trading',
        },
        () => {},
      ),
    /domain must be a lowercase slug/,
  );
});

test('evalTrialStart selects a domain-gated catalog template', async (t) => {
  const name = `eval-domain-catalog-${process.pid}-farm`;
  const projectRoot = path.join(farmslotRoot(), 'projects', name);
  const templatePath = 'fix-bug/sentry-cuf-autonomous.mobile.md';
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-domain-catalog-'));
  const runIds: string[] = [];
  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  t.after(async () => {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) {
        updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(runId);
      }
    }
    await rm(root, { recursive: true, force: true });
    await rm(projectRoot, { recursive: true, force: true });
  });

  await mkdir(path.join(projectRoot, 'team/checklists/fix-bug'), { recursive: true });
  await mkdir(path.join(projectRoot, 'catalog/fix-bug'), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'project.json'),
    JSON.stringify({
      name,
      command_env: { domains: { perps: { set: { FEATURE: 'perps' } } } },
      execution_templates: {
        sources: [
          { id: 'package:synthetic', kind: 'package', root: { projectPath: 'catalog' } },
          {
            id: 'team:perps',
            kind: 'workspace',
            root: { projectPath: 'team' },
            subpath: 'checklists',
            domains: ['perps'],
          },
        ],
      },
    }),
  );
  await writeFile(
    path.join(projectRoot, 'catalog/fix-bug/general.md'),
    '---\nid: fix-bug/general\nflow: fix-bug\n---\n\n# General\n\n- [ ] Check the general path.\n',
  );
  const gated = `---
id: fix-bug/sentry-cuf-autonomous.mobile
title: Sentry CUF
description: Perps checklist
flow: fix-bug
platforms: [ios]
---

# Sentry CUF

- [ ] Check the perps flow.
`;
  await writeFile(path.join(projectRoot, 'team/checklists', templatePath), gated);

  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    project: name,
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 123,
      baseSha,
      headSha,
      baseRef: 'main',
      headRef: 'fix/perps',
    },
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 2,
      deletions: 1,
      kind: 'contribution',
      baseRef: 'main',
      baseSha,
      headRef: 'fix/perps',
      headSha,
      capturedAt: '2026-05-09T00:00:01.000Z',
      artifactPath: path.basename(root) + '/reference.diff',
      repository: 'owner/repo',
      prNumber: 123,
    },
  });
  await writeEvalTestFile(root, 'reference.diff', REFERENCE_DIFF);
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-domain-catalog',
    experimentKey: `experiment-key-domain-catalog-${Date.now()}`,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: name,
    familyId: 'eval-family-domain-catalog',
    case: {
      caseId: 'case-domain-catalog',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  });
  await writeEvalTestFile(
    root,
    'inputs/reference-pr.json',
    JSON.stringify({
      title: 'Show the latest payment in Activity.',
      url: 'https://github.com/owner/repo/pull/123',
      body: 'Manual testing steps: Activity shows most recent funding payments.',
    }),
  );

  const trialBase: EvalTrialStartParams = {
    project: name,
    experimentManifestPath,
    axes: { template: { path: templatePath }, model: { name: 'gpt-5.5' } },
    label: 'domain gated candidate',
    runner: 'codex',
    model: 'gpt-5.5',
    transport: 'tmux',
  };
  await assert.rejects(
    () => evalTrialStart(trialBase, () => {}),
    /Candidate template is unavailable in the project catalog: fix-bug\/sentry-cuf-autonomous\.mobile\.md/,
  );

  const started = await evalTrialStart({ ...trialBase, domain: ' perps ' }, () => {});
  if (started.run) runIds.push(started.run.id);
  assert.equal(started.deduped, false);
  assert.equal(started.run?.domain, 'perps');
  assert.equal(started.run?.executionTemplate?.relativePath, templatePath);
  assert.equal(started.run?.executionTemplate?.sourceId, 'team:perps');
  assert.equal(started.run?.templateProvenance?.templateName, templatePath);
  assert.equal(
    started.run?.templateProvenance?.contentHash,
    started.run?.executionTemplate?.sha256,
  );
  assert.equal(started.candidatePackage.axes.template?.path, templatePath);
});

test('harnessLifecycleForAxes preserves explicit local harness paths', () => {
  const lifecycle = harnessLifecycleForAxes('example-mobile-farm', {
    harness: { path: '/tmp/recipe-harness', version: 'mobile' },
  });

  assert.equal(lifecycle?.source, '/tmp/recipe-harness');
  assert.equal(lifecycle?.adapter, 'mobile');
});

test('harnessLifecycleForAxes treats full sha harness refs as resolved provenance', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const lifecycle = harnessLifecycleForAxes('example-mobile-farm', {
    harness: { ref: sha, version: 'mobile' },
  });

  assert.equal(lifecycle?.requestedRef, sha);
  assert.equal(lifecycle?.resolvedSha, sha);
});

test('harnessLifecycleForAxes rejects abbreviated harness commit refs early', () => {
  assert.throws(
    () =>
      harnessLifecycleForAxes('example-mobile-farm', {
        harness: { ref: 'cb82213', version: 'mobile' },
      }),
    /abbreviated commit SHA/,
  );
});

test('evalTrialStart persists its judge override and creates a catalog candidate without parent binding', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-startref-'));
  const runIds: string[] = [];
  const taskDirs: string[] = [];
  t.after(async () => {
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) {
        updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(runId);
      }
    }
    await rm(root, { recursive: true, force: true });
    for (const taskDir of taskDirs) {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  const original = createRun({
    project: 'farmslot-farm',
    flowType: 'dev',
    ticketOrPr: 'owner/repo#123',
    ticketData: {
      source: 'manual',
      title: 'Reference answer #123',
      description: 'Answer details',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  });
  runIds.push(original.id);
  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    source: { kind: 'prior-run', runId: original.id, familyId: original.familyId },
    baseline: {
      source: 'local-git',
      baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      capturedAt: '2026-05-09T00:00:00.000Z',
    },
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
      baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      artifactPath: path.basename(root) + '/reference.diff',
    },
  });
  await writeEvalTestFile(root, 'reference.diff', REFERENCE_DIFF);
  const experimentKey = `experiment-key-startref-${Date.now()}`;
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  const experimentManifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-startref',
    experimentKey,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-startref',
    case: {
      caseId: 'case-original-run',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);

  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  const trialParams: EvalTrialStartParams = {
    project: 'farmslot-farm',
    experimentManifestPath,
    axes: {
      harness: {
        version: 'mobile',
        ref: '2ceae4a099afcb183ae475d8b2724dd87a3f8645',
        hash: '2ceae4a099afcb183ae475d8b2724dd87a3f8645',
      },
      model: { name: 'gpt-5.5' },
    },
    reviewRunner: 'pi',
    reviewModel: 'litellm/claude-sonnet-5-5',
    label: 'candidate start ref',
    variant: 'candidate-start-ref',
    startRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    runner: 'codex',
    model: 'gpt-5.5',
    transport: 'tmux',
    slotId: 'demo-ff-1',
  };
  let result: Awaited<ReturnType<typeof evalTrialStart>>;
  try {
    for (const invalid of [
      { reviewRunner: 'missing-review-runner', reviewModel: 'opus' },
      { reviewRunner: 'codex', reviewModel: 'opus' },
      { reviewRunner: 'pi', reviewModel: '-unsafe' },
      { reviewRunner: '', reviewModel: 'opus' },
      { reviewRunner: 'pi', reviewModel: '' },
    ]) {
      await assert.rejects(
        evalTrialStart({ ...trialParams, ...invalid }, () => {}),
        /reviewRunner must be|reviewModel must be|Unknown review runner|does not support model/,
      );
    }
    result = await evalTrialStart(trialParams, () => {});
    if (result.run) runIds.push(result.run.id);
    const retainedReview = structuredClone(getRun(result.run!.id)?.engineState?.evalExperiment);
    const retainedManifest = await readFile(experimentManifestPath, 'utf8');
    await assert.rejects(
      evalTrialStart({ ...trialParams, reviewRunner: 'claude', reviewModel: 'opus' }, () => {}),
      /reviewer override conflicts with retained trial/i,
    );
    await assert.rejects(
      evalTrialStart({ ...trialParams, reviewRunner: 'codex', reviewModel: 'opus' }, () => {}),
      /does not support model/,
    );
    assert.deepEqual(getRun(result.run!.id)?.engineState?.evalExperiment, retainedReview);
    assert.equal(await readFile(experimentManifestPath, 'utf8'), retainedManifest);
    const resumed = await evalTrialStart(trialParams, () => {});
    const withoutOverride = { ...trialParams };
    delete withoutOverride.reviewRunner;
    delete withoutOverride.reviewModel;
    assert.equal((await evalTrialStart(withoutOverride, () => {})).deduped, true);
    assert.equal(resumed.deduped, true);
    assert.equal(resumed.run?.id, result.run?.id);
    assert.equal(resumed.run?.engineState?.evalExperiment?.reviewRunner, 'pi');
    assert.equal(
      resumed.run?.engineState?.evalExperiment?.reviewModel,
      'litellm/claude-sonnet-5-5',
    );
    for (const unknown of [{ reviewer: 'x' }, { reveiw: false }])
      await t.test(
        `rejects unknown trial parameter ${Object.keys(unknown)[0]} before idempotent reuse`,
        async () => {
          await assert.rejects(
            evalTrialStart({ ...trialParams, ...unknown }, () => {}),
            /Invalid eval.trial.start params: unknown key\(s\): .*; allowed: .*project.*review/,
          );
        },
      );
    await t.test(
      'persists review:false and rejects contradictory or conflicting starts',
      async () => {
        const disabledParams = {
          ...withoutOverride,
          review: false as const,
          trialId: 'worker-only',
        };
        const disabled = await evalTrialStart(disabledParams, () => {});
        assert.ok(disabled.run);
        runIds.push(disabled.run.id);
        assert.equal(disabled.run.engineState?.evalExperiment?.review, false);
        for (const override of [{ reviewRunner: 'pi' }, { reviewModel: 'gpt-5.5' }])
          await assert.rejects(
            evalTrialStart({ ...withoutOverride, review: false, ...override }, () => {}),
            /review:false cannot be combined with reviewRunner or reviewModel/,
          );
        for (const review of [true, null, 'false', 0])
          await assert.rejects(
            // @ts-expect-error Runtime RPC inputs must reject values other than false.
            evalTrialStart({ ...withoutOverride, review }, () => {}),
            /review must be false/,
          );
        await assert.rejects(
          evalTrialStart({ ...withoutOverride, review: false }, () => {}),
          /Reviewer override conflicts with retained trial/,
        );
        await persistRunNow(disabled.run);
        const persistedRun = JSON.parse(await readFile(runRecordPath(disabled.run.id), 'utf8'));
        assert.equal(persistedRun.engineState.evalExperiment.review, false);
        const retained = await readFile(experimentManifestPath, 'utf8');
        assert.equal(
          JSON.parse(retained).trials.find(
            (trial: { trialId: string }) => trial.trialId === disabled.trialId,
          ).review,
          false,
        );
        for (const params of [disabledParams, { ...disabledParams, review: undefined }]) {
          const reused = await evalTrialStart(params, () => {});
          assert.equal(reused.deduped, true);
          assert.equal(reused.run?.id, disabled.run.id);
          assert.equal(reused.run?.engineState?.evalExperiment?.review, false);
        }
        await assert.rejects(
          evalTrialStart({ ...trialParams, trialId: 'worker-only' }, () => {}),
          /Reviewer override conflicts with retained trial/,
        );
        assert.equal(await readFile(experimentManifestPath, 'utf8'), retained);
      },
    );
  } finally {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
  }
  assert.ok(result.run);
  const reviewer = { reviewRunner: 'pi', model: 'litellm/claude-sonnet-5-5' };
  const link = result.run.engineState!.evalExperiment!;
  assert.deepEqual(
    resolveReviewRunnerModel(
      {},
      {
        reviewRunner: link.reviewRunner,
        model: link.reviewModel,
      },
    ),
    reviewer,
    'the eval judge must use the trial override instead of codex/default',
  );
  const stored = JSON.parse(await readFile(experimentManifestPath, 'utf8'));
  assert.equal(stored.trials[0].reviewRunner, reviewer.reviewRunner);
  assert.equal(stored.trials[0].reviewModel, reviewer.model);
  const normalized = await normalizeEvalReplayForTaskWrite(result.run.id, result.run);
  assert.equal(normalized.ticketOrPr, result.run.ticketOrPr);
  assert.deepEqual(normalized.ticketData, result.run.ticketData);
  assert.equal(normalized.branch, result.run.branch);
  assert.doesNotMatch(normalized.ticketData?.description ?? '', /Answer details|#123/);
  assert.equal(result.deduped, false);
  assert.equal(result.run?.familyId, 'eval-family-startref');
  assert.equal(result.run?.parentRunId, null);
  assert.equal(result.run?.lane, 'comparison');
  assert.equal(result.run?.completionPolicy, 'artifact-only');
  assert.equal(result.run?.flowType, 'fix-bug');
  assert.equal(result.run?.executionTemplate?.id, 'fix-bug/default');
  assert.equal(result.run?.taskTemplate, undefined);
  assert.equal(result.run?.ticketOrPr.startsWith('EVAL-'), true);
  assert.deepEqual(result.run?.engineState?.evalExperiment?.display, {
    caseId: 'case-original-run',
    caseLabel: `#run/${original.id.slice(0, 8)}`,
    sourceKind: 'prior-run',
    trialLabel: 'candidate start ref',
    armLibraries: [],
    blind: true,
    taskSummary: 'Show the latest payment in Activity.',
  });
  assert.equal(result.run?.startRef?.requestedRef, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(result.run?.startRef?.source, { kind: 'manual' });
  assert.equal(result.candidatePackage.source.kind, 'prior-run');
  assert.deepEqual(result.candidatePackage.productRef, {
    requestedRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    source: 'eval-candidate',
  });
  assert.equal(result.candidatePackage.harnessLifecycle?.adapter, 'mobile');
  assert.equal(result.candidatePackage.harnessLifecycle?.source, 'recipe-harness');
  assert.equal(
    result.candidatePackage.harnessLifecycle?.requestedRef,
    '2ceae4a099afcb183ae475d8b2724dd87a3f8645',
  );
  assert.equal(result.candidatePackage.harnessLifecycle?.installStatus, 'pending');
  assert.equal(result.candidatePackage.harnessLifecycle?.verifyStatus, 'pending');
  assert.equal(result.candidatePackage.harnessLifecycle?.cleanupStatus, 'pending');
  assert.equal(result.candidatePackage.missingData.includes('harness-install-pending'), true);
  assert.equal(result.candidatePackage.missingData.includes('harness-verify-pending'), true);
  assert.equal(result.candidatePackage.missingData.includes('harness-cleanup-pending'), true);
  assert.equal(result.experimentManifest.trials[0]?.runId, result.run?.id);
  const candidateDir = path.dirname(path.dirname(path.dirname(result.candidatePackagePath)));
  const startRefInput = JSON.parse(
    await readFile(path.join(candidateDir, 'inputs', 'candidate-start-ref.json'), 'utf-8'),
  ) as Record<string, unknown>;
  assert.deepEqual(startRefInput, {
    requestedRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    source: 'eval-candidate',
  });
  assert.equal(result.taskPath, undefined);
  const normalTaskPath = await writeTaskFixture(result.run!, { skipCollisionCheck: true });
  taskDirs.push(path.dirname(normalTaskPath));
  const normalTask = await readFile(normalTaskPath, 'utf-8');
  assert.match(normalTask, /^# /);
  assert.match(normalTask, /Artifact-only replay guardrails/);
  assert.doesNotMatch(normalTask, /Worker: Eval Candidate Replay/);
  assert.doesNotMatch(normalTask, /Candidate axes/);
  assert.doesNotMatch(normalTask, /Experiment manifest:/);
  const templateInput = await readFile(
    path.join(candidateDir, 'inputs', 'candidate-template.md'),
    'utf-8',
  );
  // The candidate template is the execution checklist (no ticket header anymore).
  assert.match(templateInput, /^# .+checklist/im);
  assert.match(templateInput, /## Checklist/);
  assert.equal(typeof result.candidatePackage.templateProvenance?.contentHash, 'string');
});

test('evalTrialStart rejects auto replay when the Reference has no base commit', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-missing-startref-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    source: { kind: 'git-ref', ref: 'main', repository: 'owner/repo' },
    baseline: undefined,
    diff: unavailableDiff('reference-base-missing'),
  });
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-missing-startref',
    experimentKey: `experiment-key-missing-startref-${Date.now()}`,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-missing-startref',
    case: {
      caseId: 'case-missing-startref',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  });

  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath,
          axes: {
            template: { path: 'templates/fix-bug.md' },
            model: { name: 'gpt-5.5' },
          },
          runner: 'codex',
          model: 'gpt-5.5',
        },
        () => {},
      ),
    /verified full base commit/,
  );
});

test('evalTrialStart rejects a prior run requested ref without verified package provenance', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-prior-run-startref-'));
  const originalRun = createRun({
    project: 'farmslot-farm',
    flowType: 'fix-bug',
    ticketOrPr: 'BUG-123',
    lane: 'comparison',
    variant: 'original-startref',
    completionPolicy: 'artifact-only',
    startRef: '0123456789abcdef0123456789abcdef01234567',
    runner: 'codex',
    model: 'gpt-5.5',
  });
  updateRun(originalRun.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    startRef: {
      requestedRef: '0123456789abcdef0123456789abcdef01234567',
      source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 123 },
    },
  });
  t.after(async () => {
    if (getRun(originalRun.id)) {
      updateRun(originalRun.id, { status: 'done', completedAt: new Date().toISOString() });
      await deleteRun(originalRun.id);
    }
    await rm(root, { recursive: true, force: true });
  });

  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    source: { kind: 'prior-run', runId: originalRun.id, familyId: originalRun.familyId },
    baseline: undefined,
    diff: unavailableDiff('prior-run-diff-missing'),
  });
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-prior-run-startref',
    experimentKey: `experiment-key-prior-run-startref-${Date.now()}`,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-prior-run-startref',
    case: {
      caseId: 'case-prior-run-startref',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  });

  await assert.rejects(
    () =>
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath,
          axes: { model: { name: 'gpt-5.5' } },
          runner: 'codex',
          model: 'gpt-5.5',
        },
        () => {},
      ),
    /verified full base commit/,
  );
});

test('evalTrialStart automatically replays from the reference base commit when available', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-auto-startref-'));
  const runIds: string[] = [];
  t.after(async () => {
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) {
        updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(runId);
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 123,
      baseSha,
      headSha,
      baseRef: 'main',
      headRef: 'fix/perps',
    },
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 2,
      deletions: 1,
      kind: 'contribution',
      baseRef: 'main',
      baseSha,
      headRef: 'fix/perps',
      headSha,
      capturedAt: '2026-05-09T00:00:01.000Z',
      artifactPath: path.basename(root) + '/reference.diff',
      repository: 'owner/repo',
      prNumber: 123,
    },
  });
  await writeEvalTestFile(root, 'reference.diff', REFERENCE_DIFF);
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  const experimentManifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-auto-startref',
    experimentKey: `experiment-key-auto-startref-${Date.now()}`,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-auto-startref',
    case: {
      caseId: 'case-merged-pr',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);
  await writeEvalTestFile(
    root,
    'inputs/reference-pr.json',
    JSON.stringify({
      title: 'Show the latest payment in Activity.',
      url: 'https://github.com/owner/repo/pull/123',
      body: 'Manual testing steps: Activity shows most recent funding payments.',
    }),
  );

  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  const started: Array<{
    runner: string;
    model: string;
    result: Awaited<ReturnType<typeof evalTrialStart>>;
  }> = [];
  const startCandidate = async (runner: string, model: string, variant: string) => {
    const result = await evalTrialStart(
      {
        project: 'farmslot-farm',
        experimentManifestPath,
        axes: {
          template: { path: 'templates/fix-bug.md' },
          model: { name: model },
        },
        label: `${runner} replay candidate`,
        variant,
        runner,
        model,
        transport: 'tmux',
      },
      () => {},
    );
    started.push({ runner, model, result });
    return result;
  };
  try {
    await startCandidate('codex', 'gpt-5.5', 'codex-replay-candidate');
    await startCandidate('cursor', DEFAULT_CURSOR_MODEL, 'cursor-replay-candidate');
    // An interactive template axis must not make a blind trial wait for an operator.
    const workerDir = path.join(farmslotRoot(), 'projects', 'farmslot-farm', 'templates', 'worker');
    const interactiveTemplate = path.join(workerDir, 'fix-bug-interactive.md');
    // Restore any operator-owned copy of this supported template after the test.
    const existing = await readFile(interactiveTemplate, 'utf-8').catch(() => undefined);
    await writeFile(
      interactiveTemplate,
      await readFile(path.join(workerDir, 'fix-bug.md'), 'utf-8'),
    );
    t.after(() =>
      existing === undefined
        ? rm(interactiveTemplate, { force: true })
        : writeFile(interactiveTemplate, existing, 'utf-8'),
    );
    const interactive = await evalTrialStart(
      {
        project: 'farmslot-farm',
        experimentManifestPath,
        axes: {
          template: { path: 'templates/worker/fix-bug-interactive.md' },
          model: { name: 'gpt-5.5' },
        },
        label: 'interactive template candidate',
        variant: 'interactive-template-candidate',
        runner: 'codex',
        model: 'gpt-5.5',
        transport: 'tmux',
      },
      () => {},
    );
    if (interactive.run) runIds.push(interactive.run.id);
    assert.equal(interactive.run?.mode, 'autonomous');
  } finally {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
  }
  assert.equal(started.length, 2);
  for (const candidate of started) {
    if (candidate.result.run) runIds.push(candidate.result.run.id);
    assert.equal(candidate.result.run?.metrics.runner, candidate.runner);
    assert.equal(candidate.result.run?.metrics.model, candidate.model);
    assert.equal(candidate.result.run?.completionPolicy, 'artifact-only');
    assert.equal(candidate.result.run?.lane, 'comparison');
    assert.equal(candidate.result.run?.mode, 'autonomous');
    assert.equal(candidate.result.run?.startRef?.requestedRef, baseSha);
    assert.deepEqual(candidate.result.candidatePackage.productRef, {
      requestedRef: baseSha,
      source: 'eval-reference',
    });
    assert.deepEqual(candidate.result.run?.startRef?.source, { kind: 'manual' });
    assert.equal(candidate.result.run?.ticketData?.title, 'Show the latest payment in Activity.');
    assert.match(
      candidate.result.run?.ticketData?.description ?? '',
      /Show the latest payment in Activity/,
    );
  }
  const candidateDir = path.dirname(
    path.dirname(path.dirname(started[0].result.candidatePackagePath)),
  );
  const startRefInput = JSON.parse(
    await readFile(path.join(candidateDir, 'inputs', 'candidate-start-ref.json'), 'utf-8'),
  ) as Record<string, unknown>;
  assert.deepEqual(startRefInput, { requestedRef: baseSha, source: 'eval-reference' });
});

test('evalTrialStart defaults to native and keeps explicit tmux a distinct candidate', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-native-'));
  const runIds: string[] = [];
  t.after(async () => {
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) {
        updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(runId);
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  const baseSha = 'dddddddddddddddddddddddddddddddddddddddd';
  const headSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    ...makeReferencePackage(),
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 123,
      baseSha,
      headSha,
      baseRef: 'main',
      headRef: 'fix/perps',
    },
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 2,
      deletions: 1,
      kind: 'contribution',
      baseRef: 'main',
      baseSha,
      headRef: 'fix/perps',
      headSha,
      capturedAt: '2026-05-09T00:00:01.000Z',
      artifactPath: path.basename(root) + '/reference.diff',
      repository: 'owner/repo',
      prNumber: 123,
    },
  });
  await writeEvalTestFile(root, 'reference.diff', REFERENCE_DIFF);
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  const experimentManifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-native-transport',
    experimentKey: `experiment-key-native-transport-${Date.now()}`,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-native-transport',
    case: {
      caseId: 'case-merged-pr',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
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
  await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);
  await writeEvalTestFile(
    root,
    'inputs/reference-pr.json',
    JSON.stringify({
      title: 'Show the latest payment in Activity.',
      url: 'https://github.com/owner/repo/pull/123',
      body: 'Manual testing steps: Activity shows most recent funding payments.',
    }),
  );

  const nativeProfile = {
    executionNodeId: 'local',
    runner: 'pi',
    profileId: 'sparks',
    accountContextId: '00000000-0000-4000-8000-000000000001',
  };
  const owner: Principal = {
    id: 'eval-native-transport-owner',
    subject: { type: 'person', displayName: 'Owner' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
  const trialBase: EvalTrialStartParams = {
    project: 'farmslot-farm',
    experimentManifestPath,
    axes: {
      template: { path: 'templates/fix-bug.md' },
      model: { name: 'gpt-5.5' },
    },
    label: 'native transport candidate',
    variant: 'native-transport-candidate',
    runner: 'pi',
    model: 'gpt-5.5',
    transport: 'tmux',
  };
  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  const previousOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
  try {
    const tmux = await evalTrialStart(trialBase, () => {});
    if (tmux.run) runIds.push(tmux.run.id);
    assert.equal(tmux.run?.transport, 'tmux');
    assert.equal(tmux.candidatePackage.axes.transport, undefined);

    const native = await runWithSessionOriginator(owner, () =>
      evalTrialStart(
        { ...trialBase, transport: 'native', nativeProfile, isolation: 'exposed' },
        () => {},
      ),
    );
    if (native.run) runIds.push(native.run.id);
    assert.equal(native.deduped, false);
    assert.notEqual(native.run?.id, tmux.run?.id);
    assert.equal(native.run?.transport, 'native');
    assert.equal(native.run?.metrics.runner, 'pi');
    assert.deepEqual(native.run?.nativeProfile, nativeProfile);
    assert.equal(native.candidatePackage.axes.transport, 'native');
    const axesInput = JSON.parse(
      await readFile(
        path.join(
          path.dirname(path.dirname(path.dirname(native.candidatePackagePath))),
          'inputs',
          'candidate-axes.json',
        ),
        'utf8',
      ),
    ) as { transport?: string };
    assert.equal(axesInput.transport, 'native');

    const again = await runWithSessionOriginator(owner, () =>
      evalTrialStart(
        { ...trialBase, transport: 'native', nativeProfile, isolation: 'exposed' },
        () => {},
      ),
    );
    assert.equal(again.deduped, true);
    assert.equal(again.run?.id, native.run?.id);
    const omitted = await runWithSessionOriginator(owner, () =>
      evalTrialStart(
        { ...trialBase, transport: undefined, nativeProfile, isolation: 'exposed' },
        () => {},
      ),
    );
    assert.equal(omitted.deduped, true, 'an omitted transport is the native candidate');
    assert.equal(omitted.run?.id, native.run?.id);

    const profiled = await evalTrialStart({ ...trialBase, prepareProfile: ' mobile ' }, () => {});
    if (profiled.run) runIds.push(profiled.run.id);
    assert.equal(profiled.deduped, false);
    assert.notEqual(profiled.run?.id, tmux.run?.id);
    assert.equal(profiled.run?.prepareProfile, 'mobile');
    const sameProfile = await evalTrialStart({ ...trialBase, prepareProfile: 'mobile' }, () => {});
    assert.equal(sameProfile.deduped, true);
    assert.equal(sameProfile.run?.id, profiled.run?.id);
    const blankProfile = await evalTrialStart({ ...trialBase, prepareProfile: '   ' }, () => {});
    assert.equal(blankProfile.deduped, true);
    assert.equal(blankProfile.run?.id, tmux.run?.id);
    assert.equal(tmux.run?.prepareProfile, undefined);

    const domained = await evalTrialStart({ ...trialBase, domain: ' trading ' }, () => {});
    if (domained.run) runIds.push(domained.run.id);
    assert.equal(domained.deduped, false);
    assert.notEqual(domained.run?.id, tmux.run?.id);
    assert.equal(domained.run?.domain, 'trading');
    const sameDomain = await evalTrialStart({ ...trialBase, domain: 'trading' }, () => {});
    assert.equal(sameDomain.deduped, true);
    assert.equal(sameDomain.run?.id, domained.run?.id);
    const blankDomain = await evalTrialStart({ ...trialBase, domain: '   ' }, () => {});
    assert.equal(blankDomain.deduped, true);
    assert.equal(blankDomain.run?.id, tmux.run?.id);
    assert.equal(tmux.run?.domain, undefined);
  } finally {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
    if (previousOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previousOwner;
  }
});

test('candidateVariant is opaque: no operator label, variant or trial id reaches it', () => {
  const fingerprint = 'abcdef1234567890fedcba9876543210';
  assert.equal(candidateVariant(fingerprint), 'eval-abcdef12');
  const trial = candidateVariant(fingerprint, 'pr-4821-retry');
  assert.match(trial, /^eval-abcdef12-[0-9a-f]{8}$/u);
  assert.doesNotMatch(trial, /4821|retry/u);
  assert.notEqual(candidateVariant(fingerprint, 'pr-4822-retry'), trial);
});

test('evalTrialStart treats explicit trialId as an idempotency key', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-trial-dedupe-'));
  try {
    const baseSha = 'cccccccccccccccccccccccccccccccccccccccc';
    const referencePackagePath = path.join(root, 'reference.result-package.json');
    const referencePackage = await writeResultPackageManifest(referencePackagePath, {
      ...makeReferencePackage(),
      source: { kind: 'git-ref', ref: 'main', repository: 'owner/repo', baseSha },
      baseline: { baseSha, capturedAt: '2026-05-09T00:00:01.000Z', source: 'local-git' },
    });
    const { axes } = await resolveCandidateTemplateProvenance('farmslot-farm', 'fix-bug', {
      template: { path: 'templates/fix-bug.md' },
      model: { name: 'gpt-5.5' },
    });
    const candidateStrategyFingerprint = computeCandidateStrategyFingerprint({
      axes,
      taskProfile: 'fix-bug',
      startRef: baseSha,
    });
    const trialId = 'trial-1';
    const candidatePackagePath = path.join(root, 'candidate.result-package.json');
    const candidatePackage = await writeResultPackageManifest(candidatePackagePath, {
      ...makeReferencePackage(),
      packageId: packageIdFor({
        experimentKey: 'experiment-key-1',
        role: 'candidate',
        candidateStrategyFingerprint,
        trialId: `trial-${candidateStrategyFingerprint.slice(0, 12)}-${trialId}`,
      }),
      status: 'draft',
      finalizedAt: undefined,
      role: 'candidate',
      axes,
      missingData: ['candidate-run-pending'],
    });
    const normalizedTrialId = `trial-${candidateStrategyFingerprint.slice(0, 12)}-${trialId}`;
    const strategyId = `strategy-${candidateStrategyFingerprint.slice(0, 12)}`;
    const experimentManifestPath = path.join(root, 'experiment-manifest.json');
    const experimentManifest: EvalExperimentManifest = {
      version: 1,
      kind: 'eval-experiment',
      experimentId: 'experiment-1',
      experimentKey: 'experiment-key-1',
      createdAt: '2026-05-09T00:00:00.000Z',
      updatedAt: '2026-05-09T00:00:01.000Z',
      project: 'farmslot-farm',
      familyId: 'family-1',
      case: {
        caseId: 'case-1',
        source: referencePackage.source,
        taskProfile: 'fix-bug',
        objectiveHash: 'objective-1',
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
      candidateStrategies: [{ strategyId, label: 'candidate', candidateStrategyFingerprint, axes }],
      trials: [
        {
          trialId: normalizedTrialId,
          strategyId,
          caseId: 'case-1',
          status: 'running',
          packageId: candidatePackage.packageId,
          packageHash: candidatePackage.packageHash,
          packagePath: candidatePackagePath,
          runId: 'missing-run',
          missingData: ['candidate-run-pending'],
        },
      ],
      missingData: [],
    };
    await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);

    const result = await evalTrialStart(
      { project: 'farmslot-farm', experimentManifestPath, axes, trialId },
      () => {},
    );

    assert.equal(result.deduped, true);
    assert.equal(result.strategyId, strategyId);
    assert.equal(result.trialId, normalizedTrialId);
    assert.equal(result.candidatePackagePath, candidatePackagePath);
    assert.equal(result.candidatePackage.packageId, candidatePackage.packageId);
    const retainedManifest = await readFile(experimentManifestPath, 'utf8');
    for (const override of [
      { reviewRunner: 'pi', reviewModel: 'litellm/claude-sonnet-5-5' },
      { reviewModel: 'gpt-5.5' },
      { review: false as const },
    ]) {
      await assert.rejects(
        evalTrialStart(
          { project: 'farmslot-farm', experimentManifestPath, axes, trialId, ...override },
          () => {},
        ),
        /reviewer override conflicts with retained trial/i,
      );
    }
    await assert.rejects(
      evalTrialStart(
        {
          project: 'farmslot-farm',
          experimentManifestPath,
          axes,
          trialId,
          reviewRunner: 'codex',
          reviewModel: 'opus',
        },
        () => {},
      ),
      /does not support model/,
    );
    assert.equal(await readFile(experimentManifestPath, 'utf8'), retainedManifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
