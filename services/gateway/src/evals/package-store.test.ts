import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  evalComparisonEligibility,
  type EvalExperimentManifest,
  formatHarnessModelLabel,
  isResultPackageManifest,
  resolveEvalHarnessIdentity,
  type ResultPackageManifest,
  type Run,
} from '@farmslot/protocol';

import { resolveEvalSource } from '../methods/eval/source-resolution.js';
import { resolveHarnessProfile } from '../runners/registry.js';
import { TEMPLATE_PROVENANCE_INPUT } from '../tasks/writer.js';

import { firstOutputFixture } from './first-output.test-support.js';
import { FINAL_OUTPUT_DIFF_COPY, FIRST_OUTPUT_DIFF_COPY } from './output-diff-files.js';
import {
  computeCandidateStrategyFingerprint,
  computeExperimentKey,
  computePackageHash,
  finalizeEvalResultPackageForRun,
  freezeEvalFirstOutputPackage,
  MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES,
  packageIdFor,
  readFrozenEvalFirstOutputPackage,
  readResultPackageManifest,
  scanResultPackageArtifacts,
  stableJson,
  unavailableDiff,
  writeEvalExperimentManifest,
  writeResultPackageManifest,
} from './package-store.js';
import {
  distinctMp4,
  distinctPng,
  SHORT_MP4,
  VALID_WEBP,
} from './visual-integrity.test-support.js';

function makeRun(root: string, overrides: Partial<Run> = {}): Run {
  return {
    id: overrides.id ?? 'run-1',
    familyId: overrides.familyId ?? 'family-1',
    parentRunId: overrides.parentRunId ?? null,
    familyRootTicketOrPr: overrides.familyRootTicketOrPr ?? 'owner/repo#123',
    lane: overrides.lane ?? 'validation',
    variant: overrides.variant ?? null,
    flowType: overrides.flowType ?? 'dev',
    mode: overrides.mode ?? 'validation',
    status: overrides.status ?? 'done',
    project: overrides.project ?? 'example-mobile-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'owner/repo#123',
    slotId: overrides.slotId ?? 'slot-1',
    branch: overrides.branch ?? 'dev/eval',
    completionPolicy: overrides.completionPolicy ?? 'artifact-only',
    taskFile: overrides.taskFile ?? path.join(root, 'TASK.md'),
    steps: overrides.steps ?? [],
    decisions: overrides.decisions ?? [],
    metrics: overrides.metrics ?? {
      nudgeCount: 0,
      model: 'gpt-5.5',
      runner: 'codex',
      runnerSessionId: null,
      runnerSessionPath: null,
      costEstimate: 0.25,
      sessionTurns: 4,
      sessionInputTokens: 1000,
      sessionOutputTokens: 500,
      sessionTotalTokens: 1500,
    },
    createdAt: overrides.createdAt ?? '2026-05-09T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-05-09T00:01:00.000Z',
    completedAt: overrides.completedAt ?? '2026-05-09T00:02:00.000Z',
    engineState: overrides.engineState,
  };
}

function makePackage(overrides: Partial<ResultPackageManifest> = {}): ResultPackageManifest {
  return {
    version: 1,
    kind: 'result-package',
    packageId: 'pkg-candidate',
    packageHash: '',
    status: 'draft',
    createdAt: '2026-05-09T00:00:00.000Z',
    project: 'example-mobile-farm',
    familyId: 'family-1',
    objectiveHash: 'objective-1',
    taskProfile: 'fix-bug',
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 123,
      mergedAt: '2026-05-08T00:00:00.000Z',
      headSha: 'abc123',
    },
    runId: 'run-1',
    role: 'candidate',
    diff: unavailableDiff('pending'),
    axes: { template: { path: 'templates/fix-bug.md', hash: 'old' } },
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: ['candidate-run-pending', 'eval-diff-pending', 'validation-evidence-missing'],
    ...overrides,
  };
}

test('writeResultPackageManifest strips control-plane paths from draft packages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-result-package-portable-'));
  const filePath = path.join(root, 'candidate.result-package.json');
  try {
    const written = await writeResultPackageManifest(
      filePath,
      makePackage({
        axes: {
          template: {
            path: '/control-plane/projects/example/templates/worker/fix-bug.md',
          },
        },
        templateProvenance: {
          kind: 'task-template',
          flowType: 'fix-bug',
          taskProfile: 'fix-bug',
          project: 'example',
          role: 'eval-candidate',
          templatePath: '/control-plane/projects/example/templates/worker/fix-bug.md',
          templateName: 'fix-bug.md',
          templateVariant: null,
          templateIsDefault: true,
          contentHash: 'template-content-hash',
          projectRepoPath: '/control-plane/projects/example/templates',
          source: 'current-project',
          renderedAt: '2026-07-25T00:00:00.000Z',
        },
      } as unknown as Partial<ResultPackageManifest>),
    );

    assert.equal(written.axes.template?.path, 'fix-bug.md');
    assert.equal(written.templateProvenance?.templatePath, 'fix-bug.md');
    assert.equal(
      written.templateProvenance && 'projectRepoPath' in written.templateProvenance,
      false,
    );
    assert.doesNotMatch(await readFile(filePath, 'utf8'), /control-plane/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('readResultPackageManifest normalizes pre-portability control-plane paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-result-package-legacy-read-'));
  const filePath = path.join(root, 'candidate.result-package.json');
  try {
    await writeFile(
      filePath,
      JSON.stringify(
        makePackage({
          packageHash: 'historical-package-hash',
          axes: {
            template: {
              path: '/control-plane/projects/example/templates/worker/fix-bug.md',
            },
          },
          templateProvenance: {
            kind: 'task-template',
            flowType: 'fix-bug',
            taskProfile: 'fix-bug',
            project: 'example',
            role: 'eval-candidate',
            templatePath: '/control-plane/projects/example/templates/worker/fix-bug.md',
            templateName: 'fix-bug.md',
            templateVariant: null,
            templateIsDefault: true,
            contentHash: 'template-content-hash',
            projectRepoPath: '/control-plane/projects/example/templates',
            source: 'current-project',
            renderedAt: '2026-07-24T00:00:00.000Z',
          },
        } as unknown as Partial<ResultPackageManifest>),
      ),
    );

    const read = await readResultPackageManifest(filePath);
    assert.equal(read.packageHash, 'historical-package-hash');
    assert.equal(read.axes.template?.path, 'fix-bug.md');
    assert.equal(read.templateProvenance?.templatePath, 'fix-bug.md');
    assert.equal(read.templateProvenance && 'projectRepoPath' in read.templateProvenance, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('eval package sources normalize pre-portability paths before validation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-source-legacy-read-'));
  const filePath = path.join(root, 'candidate.result-package.json');
  try {
    await writeFile(
      filePath,
      JSON.stringify(
        makePackage({
          packageHash: 'historical-package-hash',
          axes: {
            template: {
              path: '/control-plane/projects/example/templates/worker/fix-bug.md',
            },
          },
          templateProvenance: {
            kind: 'task-template',
            flowType: 'fix-bug',
            taskProfile: 'fix-bug',
            project: 'example',
            role: 'eval-candidate',
            templatePath: '/control-plane/projects/example/templates/worker/fix-bug.md',
            templateName: 'fix-bug.md',
            templateVariant: null,
            templateIsDefault: true,
            contentHash: 'template-content-hash',
            projectRepoPath: '/control-plane/projects/example/templates',
            source: 'current-project',
            renderedAt: '2026-07-24T00:00:00.000Z',
          },
        } as unknown as Partial<ResultPackageManifest>),
      ),
    );

    const resolved = await resolveEvalSource('example-mobile-farm', {
      kind: 'package',
      packagePath: filePath,
    });
    assert.equal(resolved.package?.axes.template?.path, 'fix-bug.md');
    assert.equal(resolved.package?.templateProvenance?.templatePath, 'fix-bug.md');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stableJson normalizes key order for deterministic hashes', () => {
  assert.equal(stableJson({ b: 2, a: { d: 4, c: 3 } }), stableJson({ a: { c: 3, d: 4 }, b: 2 }));
  assert.equal(stableJson({ a: 1, b: undefined }), stableJson({ a: 1 }));
});

test('experimentKey and candidateStrategyFingerprint are content-addressed', () => {
  const source = {
    kind: 'merged-pr' as const,
    repo: 'Owner/Repo',
    prNumber: 123,
    mergeCommitSha: 'merge',
    headSha: 'head',
  };
  const a = computeExperimentKey({
    project: 'p',
    source,
    taskProfile: 'fix-bug',
    objectiveHash: 'obj',
    rubricId: 'r',
    rubricVersion: '1',
  });
  const b = computeExperimentKey({
    project: 'p',
    source: { ...source, repo: 'owner/repo' },
    taskProfile: 'fix-bug',
    objectiveHash: 'obj',
    rubricId: 'r',
    rubricVersion: '1',
  });
  assert.equal(a, b);

  const oldTemplate = computeCandidateStrategyFingerprint({
    taskProfile: 'fix-bug',
    axes: { template: { path: 'fix-bug.md', hash: 'old' }, model: { name: 'gpt-5.5' } },
  });
  const newTemplate = computeCandidateStrategyFingerprint({
    taskProfile: 'fix-bug',
    axes: { template: { path: 'fix-bug.md', hash: 'new' }, model: { name: 'gpt-5.5' } },
  });
  assert.notEqual(oldTemplate, newTemplate);
  const startA = computeCandidateStrategyFingerprint({
    taskProfile: 'fix-bug',
    axes: { model: { name: 'gpt-5.5' } },
    startRef: 'aaa111',
  });
  const startB = computeCandidateStrategyFingerprint({
    taskProfile: 'fix-bug',
    axes: { model: { name: 'gpt-5.5' } },
    startRef: 'bbb222',
  });
  assert.notEqual(startA, startB);
  const plain = computeCandidateStrategyFingerprint({
    taskProfile: 'fix-bug',
    axes: { model: { name: 'gpt-5.5' } },
  });
  assert.equal(
    computeCandidateStrategyFingerprint({
      taskProfile: 'fix-bug',
      axes: { model: { name: 'gpt-5.5' } },
      prepareProfile: '   ',
    }),
    plain,
  );
  assert.notEqual(
    computeCandidateStrategyFingerprint({
      taskProfile: 'fix-bug',
      axes: { model: { name: 'gpt-5.5' } },
      prepareProfile: 'mobile',
    }),
    plain,
  );
  assert.equal(
    computeCandidateStrategyFingerprint({
      taskProfile: 'fix-bug',
      axes: { model: { name: 'gpt-5.5' } },
      domain: '   ',
    }),
    plain,
  );
  assert.notEqual(
    computeCandidateStrategyFingerprint({
      taskProfile: 'fix-bug',
      axes: { model: { name: 'gpt-5.5' } },
      domain: 'trading',
    }),
    plain,
  );
  assert.equal(
    packageIdFor({
      experimentKey: a,
      role: 'candidate',
      candidateStrategyFingerprint: oldTemplate,
    }),
    packageIdFor({
      experimentKey: a,
      role: 'candidate',
      candidateStrategyFingerprint: oldTemplate,
    }),
  );
});

test('package hashes ignore volatile source paths and capture timestamps', () => {
  const first = makePackage({
    source: {
      kind: 'package',
      packageId: 'pkg-ref',
      packageHash: 'hash-ref',
      packagePath: '/tmp/a/ref.json',
    },
    diff: {
      source: 'unavailable',
      available: false,
      files: 0,
      additions: 0,
      deletions: 0,
      kind: 'contribution',
      missingReason: 'pending',
      capturedAt: '2026-05-09T00:00:00.000Z',
    },
    baseline: {
      capturedAt: '2026-05-09T00:00:00.000Z',
      source: 'local-git',
      repository: 'owner/repo',
      headSha: 'base',
    },
    head: {
      capturedAt: '2026-05-09T00:00:00.000Z',
      source: 'local-git',
      repository: 'owner/repo',
      headSha: 'head',
    },
  });
  const second = makePackage({
    source: {
      kind: 'package',
      packageId: 'pkg-ref',
      packageHash: 'hash-ref',
      packagePath: '/tmp/b/ref.json',
    },
    diff: {
      source: 'unavailable',
      available: false,
      files: 0,
      additions: 0,
      deletions: 0,
      kind: 'contribution',
      missingReason: 'pending',
      capturedAt: '2026-05-10T00:00:00.000Z',
    },
    baseline: {
      capturedAt: '2026-05-10T00:00:00.000Z',
      source: 'local-git',
      repository: 'owner/repo',
      headSha: 'base',
    },
    head: {
      capturedAt: '2026-05-10T00:00:00.000Z',
      source: 'local-git',
      repository: 'owner/repo',
      headSha: 'head',
    },
  });
  assert.equal(computePackageHash(first), computePackageHash(second));
});

const SKILLS_BINDING = {
  mode: 'path' as const,
  resolvedSha: 'b'.repeat(40),
  dirty: false,
  digest: 'd'.repeat(64),
};

test('finalizeEvalResultPackageForRun hashes artifacts and updates experiment trial package hash', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-package-'));
  try {
    await mkdir(path.join(root, 'artifacts', 'packages'), { recursive: true });
    await writeFile(path.join(root, 'TASK.md'), '# Task\n');
    await writeFile(path.join(root, 'artifacts', 'report.md'), 'candidate report\n');
    await writeFile(path.join(root, 'artifacts', 'after.png'), distinctPng('after'));
    await writeFile(path.join(root, 'artifacts', 'notes-before-fix.png'), distinctPng('notes'));
    await writeFile(
      path.join(root, 'artifacts', 'diff-stat.json'),
      JSON.stringify({
        source: 'artifact',
        available: true,
        files: 1,
        additions: 2,
        deletions: 0,
        kind: 'contribution',
      }),
    );
    await mkdir(path.join(root, 'inputs'), { recursive: true });
    await writeFile(
      path.join(root, TEMPLATE_PROVENANCE_INPUT),
      JSON.stringify({
        kind: 'task-template',
        flowType: 'fix-bug',
        taskProfile: 'fix-bug',
        project: 'example-mobile-farm',
        role: 'eval-candidate',
        templatePath: '/control-plane/consensys/templates/fix-bug/autonomous.mobile.md',
        templateName: 'autonomous.mobile.md',
        contentHash: 'template-hash-123',
        projectRepoPath: '/control-plane/consensys',
        projectRepoHeadSha: 'project-sha-123',
        executionTemplate: {
          id: 'fix-bug/autonomous.mobile',
          sourceId: 'package:consensys-recipe-cook',
          flow: 'fix-bug',
          runMode: 'autonomous',
          platforms: ['mobile'],
          labels: [],
          relativePath: 'fix-bug/autonomous.mobile.md',
          sha256: 'a'.repeat(64),
        },
        source: 'current-project',
        renderedAt: '2026-05-09T00:00:00.000Z',
        skillsSourceOverride: SKILLS_BINDING,
      }),
    );

    const packagePath = path.join(root, 'artifacts', 'packages', 'candidate.result-package.json');
    const draftPackage = await writeResultPackageManifest(
      packagePath,
      makePackage({
        evidenceRequirements: [
          { id: 'diff', label: 'Local diff captured', state: 'missing' },
          { id: 'report', label: 'Worker report captured', state: 'missing' },
          { id: 'visuals', label: 'Visual evidence captured when applicable', state: 'missing' },
        ],
      }),
    );
    const experimentManifestPath = path.join(root, 'artifacts', 'experiment-manifest.json');
    const referencePackagePath = path.join(
      root,
      'artifacts',
      'packages',
      'reference.result-package.json',
    );
    const referencePackage = await writeResultPackageManifest(
      referencePackagePath,
      makePackage({
        packageId: 'pkg-ref',
        status: 'final',
        finalizedAt: '2026-05-09T00:00:01.000Z',
        role: 'reference',
        source: {
          kind: 'merged-pr',
          repo: 'owner/repo',
          prNumber: 123,
          url: 'https://github.com/owner/repo/pull/123',
          title: 'Reference PR',
          mergedAt: '2026-05-08T00:00:00.000Z',
          headSha: 'abc123',
          baseRef: 'main',
          headRef: 'feat/ref',
        },
        diff: {
          source: 'artifact',
          available: true,
          files: 2,
          additions: 4,
          deletions: 1,
          kind: 'contribution',
        },
        missingData: [],
      }),
    );
    const experimentManifest: EvalExperimentManifest = {
      version: 1,
      kind: 'eval-experiment',
      experimentId: 'experiment-1',
      experimentKey: 'experiment-key-1',
      createdAt: '2026-05-09T00:00:00.000Z',
      updatedAt: '2026-05-09T00:00:00.000Z',
      project: 'example-mobile-farm',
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
      rubric: { taskProfile: 'fix-bug', rubricId: 'r', rubricVersion: '1', requiredEvidence: [] },
      candidateStrategies: [
        {
          strategyId: 'strategy-1',
          label: 'candidate',
          candidateStrategyFingerprint: 'axis-1',
          axes: draftPackage.axes,
        },
      ],
      trials: [
        {
          trialId: 'trial-1',
          strategyId: 'strategy-1',
          caseId: 'case-1',
          status: 'running',
          packageId: draftPackage.packageId,
          packageHash: draftPackage.packageHash,
          packagePath,
          runId: 'run-1',
          missingData: draftPackage.missingData,
        },
      ],
      missingData: [],
    };
    await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);

    const run = makeRun(root, {
      engineState: {
        evalExperiment: {
          experimentId: 'experiment-1',
          experimentKey: 'experiment-key-1',
          experimentManifestPath,
          packagePath,
          candidateStrategyFingerprint: 'axis-1',
          trialId: 'trial-1',
        },
      },
    });
    const finalized = await finalizeEvalResultPackageForRun(run);
    assert(finalized);
    assert.equal(finalized.status, 'final');
    assert.equal(finalized.diff.available, true);
    assert.equal(
      finalized.validationEvidence.some(
        (artifact) => artifact.path === 'artifacts/report.md' && artifact.sha256,
      ),
      true,
    );
    assert.equal(finalized.missingData.includes('candidate-run-pending'), false);
    assert.equal(finalized.missingData.includes('template-provenance-missing'), false);
    assert.equal(finalized.axes.template?.hash, 'template-hash-123');
    assert.equal(finalized.axes.template?.path, 'fix-bug/autonomous.mobile.md');
    assert.equal(finalized.templateProvenance?.contentHash, 'template-hash-123');
    assert.equal(finalized.templateProvenance?.templatePath, 'fix-bug/autonomous.mobile.md');
    // The authored task's Skills binding survives final package capture.
    assert.deepEqual(finalized.templateProvenance?.skillsSourceOverride, SKILLS_BINDING);
    assert.equal(
      finalized.templateProvenance && 'projectRepoPath' in finalized.templateProvenance,
      false,
    );
    assert.equal(JSON.stringify(finalized).includes('/control-plane/consensys'), false);
    assert.equal(isResultPackageManifest(finalized), true);
    assert.deepEqual(
      finalized.evidenceRequirements?.map((requirement) => [
        requirement.id,
        requirement.state,
        requirement.artifactPaths,
      ]),
      [
        ['diff', 'present', undefined],
        ['report', 'present', ['artifacts/report.md']],
        ['visuals', 'present', ['artifacts/after.png', 'artifacts/notes-before-fix.png']],
      ],
    );
    assert.equal(
      finalized.visualEvidence.some(
        (entry) =>
          entry.artifact.path === 'artifacts/notes-before-fix.png' && entry.role === 'eval-before',
      ),
      false,
    );
    assert.equal(
      finalized.visualEvidence.some(
        (entry) =>
          entry.artifact.path === 'artifacts/notes-before-fix.png' && entry.role === 'eval-after',
      ),
      true,
    );
    await t.test(
      'finalized legacy package bytes and hash survive changed artifacts on retry',
      async () => {
        const legacy = { ...finalized };
        delete legacy.comparisonEligibility;
        const original = await writeResultPackageManifest(packagePath, legacy);
        const bytes = await readFile(packagePath);
        await writeFile(path.join(root, 'artifacts', 'report.md'), 'changed after finalization\n');
        const retried = await finalizeEvalResultPackageForRun(run);
        assert(retried);
        assert.deepEqual(await readFile(packagePath), bytes);
        assert.equal(retried.packageHash, original.packageHash);
        assert.equal(
          (await readResultPackageManifest(packagePath)).packageHash,
          original.packageHash,
        );
        assert.equal(
          evalComparisonEligibility(await readResultPackageManifest(packagePath)).status,
          'invalid',
        );
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const verdict of ['pass', 'issues'] as const) {
  test(`final ${verdict} eval retains frozen worker facts and separate judge evidence`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'eval-worker-freeze-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const run = await firstOutputFixture(root, makeRun(root));
    const metrics = { costEstimate: 0.25, sessionTotalTokens: 1500, durationMs: 60_000 };
    const first = await freezeEvalFirstOutputPackage(run, metrics);
    assert.equal(first.diff.headSha, 'a'.repeat(40));
    const workerReport = first.validationEvidence.find(
      ({ path: file }) => file === 'artifacts/report.md',
    );
    assert.ok(workerReport?.sha256);
    run.metrics.costEstimate = 99;
    run.metrics.sessionTotalTokens = 99999;
    assert.deepEqual(
      (await freezeEvalFirstOutputPackage(run, { costEstimate: 99 })).metrics,
      metrics,
    );
    const reportPath = path.join(root, 'task/artifacts/report.md');
    await writeFile(reportPath, 'Reviewer overwrote the worker report\n');
    await assert.rejects(
      finalizeEvalResultPackageForRun(run),
      /Frozen eval worker evidence changed/,
    );
    await writeFile(reportPath, 'First worker report\n');
    await assert.rejects(finalizeEvalResultPackageForRun(run), /judge has no completed verdict/);
    run.steps = [
      {
        name: 'review',
        status: 'done',
        outputs: {
          skipped: true,
          reason: 'eval-first-output-invalid',
        },
      },
    ];
    await assert.rejects(finalizeEvalResultPackageForRun(run), /judge has no completed verdict/);
    const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
    await mkdir(path.join(root, 'task/artifacts/eval-first-output/review-loop-1'), {
      recursive: true,
    });
    await writeFile(
      path.join(root, 'task', judgePath),
      JSON.stringify({
        verdict,
        issues:
          verdict === 'issues'
            ? [{ file: 'value.ts', severity: 'major', description: 'Wrong answer' }]
            : [],
      }),
    );
    run.steps = [
      {
        name: 'review',
        status: 'done',
        outputs: {
          verdict,
          retryCount: 0,
          attempts: [{ artifactPaths: [judgePath] }],
        },
      },
    ];
    const finalized = await finalizeEvalResultPackageForRun(run);
    assert.ok(finalized);
    assert.deepEqual(finalized.metrics, metrics);
    assert.deepEqual(finalized.validationEvidence, first.validationEvidence);
    assert.equal(finalized.reviewEvidence.length, 1);
    assert.equal(finalized.reviewEvidence[0]?.path, judgePath);
    assert.deepEqual(finalized.diff, first.diff);
    assert.equal(finalized.comparisonEligibility?.status, 'eligible');
    assert.equal(finalized.packageHash, computePackageHash(finalized));
    assert.equal((await readFrozenEvalFirstOutputPackage(run))?.packageHash, first.packageHash);
  });
}

test('a review package has its report once both of its files are captured', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-review-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const { packagePath, blind } = run.engineState!.evalExperiment!;
  const [baseSha, headSha, treeSha] = ['1', '2', '3'].map((digit) => digit.repeat(40));
  const source = { baseSha, headSha, treeSha, diffSha256: 'f'.repeat(64) };
  blind!.reviewInput = { version: 1, source };
  await writeResultPackageManifest(packagePath, {
    ...(await readResultPackageManifest(packagePath)),
    evidenceRequirements: [{ id: 'report', label: 'Report', state: 'missing' }],
  });
  const report = path.join(root, 'task/artifacts/review-report.md');
  await writeFile(report, '# Review\n');
  const comments = path.join(root, 'task/artifacts/line-comments.json');
  await writeFile(comments, '{"comments":[]}');
  const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  const taskDir = path.join(root, 'task');
  const artifacts = await scanResultPackageArtifacts(taskDir, run);
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const { ref } = await materializeRunBundle({
    store: await runBundleStore(),
    farmslotRoot: root,
    run,
    taskDir,
    artifacts,
    manifestDigest: createHash('sha256').update(JSON.stringify(artifacts)).digest('hex'),
    captureKey: 'eval-review-first-output',
    commit: async () => {},
  });
  blind!.firstOutput!.artifactBundle = ref;
  // The reviewer rewrites its answer after the capture its judge reads.
  await writeFile(comments, '{"comments":[{"late":true}]}');
  const { evidenceRequirements, validationEvidence } = await freezeEvalFirstOutputPackage(run, {});
  const digest = (items: typeof artifacts) =>
    items.find(({ path: file }) => file === 'artifacts/line-comments.json')?.sha256;
  assert.ok(digest(artifacts));
  assert.equal(digest(validationEvidence), digest(artifacts), 'the package lists what was judged');
  run.steps = [
    { name: 'review', status: 'done', outputs: { verdict: 'pass', retryCount: 0, attempts: [] } },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.equal(digest(finalized?.validationEvidence ?? []), digest(artifacts));
  assert.deepEqual(evidenceRequirements, [
    {
      id: 'report',
      label: 'Report',
      state: 'present',
      artifactPaths: ['artifacts/review-report.md', 'artifacts/line-comments.json'],
    },
  ]);
});

for (const retained of [true, false]) {
  test(`a fix turn is packaged beside the first output; frozen bundle retained: ${retained}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'eval-fix-turn-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const run = await firstOutputFixture(root, makeRun(root));
    const taskDir = path.join(root, 'task');
    const link = run.engineState!.evalExperiment!;
    const blind = link.blind!;
    blind.firstOutput!.diff = { ...blind.firstOutput!.diff, artifactPath: FIRST_OUTPUT_DIFF_COPY };
    const draft = await readResultPackageManifest(link.packagePath);
    await writeResultPackageManifest(link.packagePath, {
      ...draft,
      evidenceRequirements: [
        { id: 'diff', label: 'Diff', state: 'missing' },
        { id: 'report', label: 'Report', state: 'missing' },
        { id: 'visuals', label: 'Visuals', state: 'missing' },
      ],
    });
    const shot = 'artifacts/recipe-runs/run-1/screenshots/after-home.png';
    await mkdir(path.join(taskDir, path.dirname(shot)), { recursive: true });
    await writeFile(path.join(taskDir, shot), distinctPng('after'));
    await writeFile(path.join(taskDir, 'artifacts/untouched.md'), 'Kept by the fix\n');
    if (retained) {
      const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
      const { runBundleHome, runBundleStore } =
        await import('../run-completion/retained-artifacts.js');
      const { runsDirectory } = await import('../runs/store.js');
      const artifacts = await scanResultPackageArtifacts(taskDir, run);
      await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
      const bundle = await materializeRunBundle({
        store: await runBundleStore(),
        farmslotRoot: root,
        run,
        taskDir,
        artifacts,
        manifestDigest: createHash('sha256').update(JSON.stringify(artifacts)).digest('hex'),
        captureKey: 'eval-fix-turn-first-output',
        commit: async () => {},
      });
      run.artifactBundle = bundle.ref;
    }
    const metrics = { costEstimate: 0.25, durationMs: 60_000 };
    const first = await freezeEvalFirstOutputPackage(run, metrics);
    assert.equal(first.visualEvidence.length, 1);
    // The fix turn rewrote worker files the judge had already read.
    await writeFile(path.join(taskDir, 'artifacts/report.md'), 'Report after the fix\n');
    await writeFile(path.join(taskDir, shot), distinctPng('fixed'));
    const fixTurn = {
      completedAt: '2026-10-30T00:05:00Z',
      verdict: 'pass' as const,
      finalOutput: {
        headSha: 'a'.repeat(40),
        capturedAt: '2026-10-30T00:05:00Z',
        diffSha256: 'd'.repeat(64),
        patchId: 'fixed-patch',
        diff: { ...blind.firstOutput!.diff, additions: 2, artifactPath: FINAL_OUTPUT_DIFF_COPY },
      },
    };
    blind.fixTurn = { ...fixTurn, attempts: [], delivered: true };
    run.steps = [
      { name: 'review', status: 'done', outputs: { verdict: 'pass', retryCount: 1, attempts: [] } },
    ];
    const finalized = await finalizeEvalResultPackageForRun(run);
    assert.ok(finalized);
    assert.deepEqual(finalized.fixTurn, fixTurn, 'without what only the run keeps');
    assert.deepEqual(finalized.diff, first.diff);
    assert.deepEqual(finalized.head, first.head);
    assert.deepEqual(finalized.metrics, metrics);
    const kept = new Map(finalized.validationEvidence.map((entry) => [entry.path, entry.sha256]));
    assert.ok(kept.has('artifacts/untouched.md'));
    for (const file of ['artifacts/report.md', shot])
      assert.equal(
        kept.get(file),
        retained
          ? first.validationEvidence.find((entry) => entry.path === file)?.sha256
          : undefined,
      );
    assert.deepEqual(finalized.visualEvidence, retained ? first.visualEvidence : []);
    assert.equal(finalized.missingData.includes('frozen-worker-evidence-unavailable'), !retained);
    assert.deepEqual(
      finalized.evidenceRequirements?.map(({ id, state, artifactPaths }) => [
        id,
        state,
        artifactPaths,
      ]),
      [
        ['diff', 'present', [FIRST_OUTPUT_DIFF_COPY]],
        ['report', ...(retained ? ['present', ['artifacts/report.md']] : ['missing', []])],
        ['visuals', ...(retained ? ['present', [shot]] : ['missing', []])],
      ],
    );
    assert.deepEqual(await readResultPackageManifest(link.packagePath), finalized);
  });
}

test('a judge recipe run that rewrites the harness execution record still finalizes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-execution-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const record = path.join(root, 'task/artifacts/provider-execution.json');
  await writeFile(record, '{"recordedAt":"worker"}\n');
  const first = await freezeEvalFirstOutputPackage(run, {});
  assert.ok(
    first.validationEvidence.some(
      ({ path: file }) => file === 'artifacts/eval-worker-evidence/provider-execution.json',
    ),
  );
  await writeFile(record, '{"recordedAt":"judge recipe run"}\n');
  const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
  await mkdir(path.join(root, 'task/artifacts/eval-first-output/review-loop-1'), {
    recursive: true,
  });
  await writeFile(
    path.join(root, 'task', judgePath),
    JSON.stringify({ verdict: 'pass', issues: [] }),
  );
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { verdict: 'pass', retryCount: 0, attempts: [{ artifactPaths: [judgePath] }] },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  assert.deepEqual(finalized.validationEvidence, first.validationEvidence);
});

test('a judge that appends to the shared learnings still finalizes with the worker learnings', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-judge-learnings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const learnings = path.join(root, 'task/artifacts/learnings.md');
  await writeFile(learnings, '- workflow: worker lesson\n');
  const first = await freezeEvalFirstOutputPackage(run, {});
  const workerLearnings = first.validationEvidence.find(
    ({ path: file }) => file === 'artifacts/eval-worker-evidence/learnings.md',
  );
  assert.ok(workerLearnings?.sha256);
  assert.ok(!first.validationEvidence.some(({ path: file }) => file === 'artifacts/learnings.md'));
  await writeFile(learnings, '- workflow: worker lesson\n- workflow: judge lesson\n');
  const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
  await mkdir(path.join(root, 'task/artifacts/eval-first-output/review-loop-1'), {
    recursive: true,
  });
  await writeFile(
    path.join(root, 'task', judgePath),
    JSON.stringify({ verdict: 'pass', issues: [] }),
  );
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { verdict: 'pass', retryCount: 0, attempts: [{ artifactPaths: [judgePath] }] },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  assert.deepEqual(finalized.validationEvidence, first.validationEvidence);
  // The entry's path resolves to the worker's bytes, so a digest-checked read accepts it.
  const bytes = await readFile(path.join(root, 'task', workerLearnings.path));
  assert.equal(bytes.toString(), '- workflow: worker lesson\n');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), workerLearnings.sha256);
  assert.equal(bytes.length, workerLearnings.sizeBytes);
});

test('a package frozen at the shared paths before the worker copies still finalizes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-legacy-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const record = path.join(root, 'task/artifacts/provider-execution.json');
  const learnings = path.join(root, 'task/artifacts/learnings.md');
  await writeFile(record, '{"recordedAt":"worker"}\n');
  await writeFile(learnings, '- workflow: worker lesson\n');
  const pinned = await freezeEvalFirstOutputPackage(run, {});
  // Rewrite the frozen package as an earlier gateway wrote it: entries name the shared files.
  const legacyEvidence = pinned.validationEvidence.map((entry) => ({
    ...entry,
    path: entry.path.replace('artifacts/eval-worker-evidence/', 'artifacts/'),
  }));
  assert.ok(legacyEvidence.some(({ path: file }) => file === 'artifacts/learnings.md'));
  await rm(path.join(root, 'task/artifacts/eval-worker-evidence'), { recursive: true });
  const frozenFile = path.join(
    path.dirname(run.engineState!.evalExperiment!.packagePath),
    'first-output.result-package.json',
  );
  await writeResultPackageManifest(frozenFile, { ...pinned, validationEvidence: legacyEvidence });
  await writeFile(record, '{"recordedAt":"judge recipe run"}\n');
  await writeFile(learnings, '- workflow: worker lesson\n- workflow: judge lesson\n');
  const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
  await mkdir(path.join(root, 'task/artifacts/eval-first-output/review-loop-1'), {
    recursive: true,
  });
  await writeFile(
    path.join(root, 'task', judgePath),
    JSON.stringify({ verdict: 'pass', issues: [] }),
  );
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { verdict: 'pass', retryCount: 0, attempts: [{ artifactPaths: [judgePath] }] },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  // The judge replaced the shared bytes, so the final package drops those entries instead of
  // advertising digests no file serves; the frozen first-output package keeps them.
  assert.deepEqual(
    finalized.validationEvidence,
    legacyEvidence.filter(
      ({ path: file }) =>
        !['artifacts/learnings.md', 'artifacts/provider-execution.json'].includes(file),
    ),
  );
  assert.ok(finalized.missingData.includes('frozen-worker-evidence-unavailable'));
  const kept = await readResultPackageManifest(frozenFile);
  assert.deepEqual(kept.validationEvidence, legacyEvidence);
});

test('rejected visuals never satisfy the visuals requirement or the visual count', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-rejected-visuals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const link = run.engineState!.evalExperiment!;
  const draft = await readResultPackageManifest(link.packagePath);
  await writeResultPackageManifest(link.packagePath, {
    ...draft,
    evidenceRequirements: [{ id: 'visuals', label: 'Visual evidence', state: 'missing' }],
  });
  const artifactsDir = path.join(root, 'task/artifacts');
  await mkdir(path.join(artifactsDir, 'recipe-baseline-run'), { recursive: true });
  await mkdir(path.join(artifactsDir, 'recipe-fixed-proof'), { recursive: true });
  await writeFile(path.join(artifactsDir, 'recipe-fixed-proof/run.mp4'), SHORT_MP4);
  await writeFile(path.join(artifactsDir, 'recipe-baseline-run/still.png'), distinctPng('base'));
  await writeFile(
    path.join(artifactsDir, 'recipe-baseline-run/result.json'),
    JSON.stringify({
      status: 'fail',
      error: 'TypeError: bad value\n    at addedByPatch (a.js:1:1)',
    }),
  );
  // The gateway-frozen patch decides, not the copy in the worker's own artifacts.
  await writeFile(path.join(artifactsDir, 'diff.txt'), '');
  await writeFile(
    link.blind!.firstOutput!.diffPath,
    'diff --git a/a.js b/a.js\n@@ -0,0 +1 @@\n+function addedByPatch() {}\n',
  );
  const frozen = await freezeEvalFirstOutputPackage(run, {});
  assert.deepEqual(frozen.visualEvidence, []);
  assert.deepEqual(
    frozen.rejectedVisualEvidence?.map((entry) => entry.visualIntegrity?.reasons),
    [['dirty_baseline'], ['sub_1s_clip']],
  );
  assert.deepEqual(frozen.evidenceRequirements, [
    {
      id: 'visuals',
      label: 'Visual evidence',
      state: 'failed',
      note: 'Every visual was rejected: dirty_baseline, sub_1s_clip',
    },
  ]);
  assert.ok(frozen.missingData.includes('visual-evidence-rejected'));
  assert.ok(frozen.missingData.includes('visual-evidence-missing'));
  // Rejected bytes stay in the archive for inspection.
  assert.ok(
    frozen.validationEvidence.some(({ path: file }) => file.endsWith('recipe-fixed-proof/run.mp4')),
  );
});

test('unavailable first-output measurements stay unknown instead of inheriting later run metrics', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-worker-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  const frozen = await freezeEvalFirstOutputPackage(run, {});
  assert.deepEqual(frozen.metrics, {});
});

test('an invalid blind trial retains its frozen package and reason without a judge', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-invalid-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.engineState!.evalExperiment!.blind!.invalidReason = 'Reference isolation was not preserved';
  run.agentContexts = [
    {
      id: 'late-judge',
      role: 'review',
      runId: run.id,
      slotId: run.slotId!,
      label: 'Review before the output was frozen',
      status: 'complete',
      runnerSessionId: 'old-session',
      updatedAt: run.updatedAt,
    },
  ];
  const frozen = await freezeEvalFirstOutputPackage(run, {});
  assert.equal(frozen.comparisonEligibility?.status, 'invalid');
  assert.equal(
    frozen.comparisonEligibility?.reason,
    run.engineState!.evalExperiment!.blind!.invalidReason,
  );
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: {
        skipped: true,
        reason: 'eval-first-output-invalid',
      },
    },
  ];
  const final = await finalizeEvalResultPackageForRun(run);
  assert.ok(final);
  assert.equal(final.status, 'final');
  assert.deepEqual(final.comparisonEligibility, frozen.comparisonEligibility);
  assert.deepEqual(final.validationEvidence, frozen.validationEvidence);
  assert.deepEqual(final.reviewEvidence, []);
});

test('finalizeEvalResultPackageForRun rejects removed evalPackage engine state loudly', async () => {
  const run = makeRun('/tmp');
  run.engineState = {} as Run['engineState'];
  (run.engineState as Record<string, unknown>).evalPackage = {
    evalManifestPath: '/tmp/old-eval-manifest.json',
    packagePath: '/tmp/old-candidate.result-package.json',
  };

  await assert.rejects(
    () => finalizeEvalResultPackageForRun(run),
    /removed engineState\.evalPackage eval schema; recreate the experiment trial with eval\.trial\.start/,
  );
});

test('scanResultPackageArtifacts caps recursive artifact hashing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-eval-artifact-cap-'));
  try {
    const artifactDir = path.join(root, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    for (let index = 0; index < MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES + 5; index += 1) {
      await writeFile(
        path.join(artifactDir, `artifact-${String(index).padStart(4, '0')}.txt`),
        `artifact ${index}\n`,
      );
    }

    const artifacts = await scanResultPackageArtifacts(root, {
      id: 'run-cap',
      familyId: 'family-cap',
    });

    assert.equal(artifacts.length, MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES);
    assert.equal(
      artifacts.every((artifact) => artifact.sha256),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a judge skipped by review config finalizes without a verdict or review evidence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-disabled-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  await freezeEvalFirstOutputPackage(run, {});
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.equal(finalized?.status, 'final');
  assert.deepEqual(finalized?.reviewEvidence, []);
});

test('finalizeEvalResultPackageForRun prefers the launched run harnessProfile and records actualModel', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-harness-actual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseRun = makeRun(root);
  baseRun.metrics.runner = 'claude';
  baseRun.metrics.model = 'opus';
  baseRun.metrics.actualModel = 'claude-opus-5-20260601';
  baseRun.harnessProfile = {
    id: 'claude-official',
    runner: 'claude',
    label: 'Claude Code',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  };
  const run = await firstOutputFixture(root, baseRun);
  const pkgPath = run.engineState!.evalExperiment!.packagePath;
  const draft = await readResultPackageManifest(pkgPath);
  await writeResultPackageManifest(pkgPath, {
    ...draft,
    axes: { runner: { name: 'codex' } },
    harnessProfile: {
      id: 'codex-official',
      runner: 'codex',
      label: 'Codex CLI',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: true,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
  });
  await freezeEvalFirstOutputPackage(run, {});
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.equal(finalized?.harnessProfile?.id, 'claude-official');
  assert.equal(finalized?.axes.runner?.name, 'claude');
  assert.equal(finalized?.axes.model?.name, 'opus');
  assert.equal(finalized?.axes.actualModel?.name, 'claude-opus-5-20260601');
});

test('finalizeEvalResultPackageForRun distinguishes pi-stock vs pi-farmslot-v1 receipts for the same model', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-harness-pi-ab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = 'localsparks/DeepSeek-V4.1-Flash';

  const makeArm = async (armDir: string, profileId: 'pi-stock' | 'pi-farmslot-v1') => {
    await mkdir(armDir, { recursive: true });
    const baseRun = makeRun(armDir);
    baseRun.id = `run-${profileId}`;
    baseRun.metrics.runner = 'pi';
    baseRun.metrics.model = model;
    baseRun.harnessProfile = resolveHarnessProfile('pi', { harnessProfileId: profileId });
    const run = await firstOutputFixture(armDir, baseRun);
    await freezeEvalFirstOutputPackage(run, {});
    run.steps = [
      {
        name: 'review',
        status: 'done',
        outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
      },
    ];
    return finalizeEvalResultPackageForRun(run);
  };

  const stockPkg = await makeArm(path.join(root, 'stock'), 'pi-stock');
  const v1Pkg = await makeArm(path.join(root, 'v1'), 'pi-farmslot-v1');

  assert.equal(stockPkg?.harnessProfile?.id, 'pi-stock');
  assert.equal(v1Pkg?.harnessProfile?.id, 'pi-farmslot-v1');
  assert.ok(v1Pkg?.harnessProfile?.extensionVersion);
  assert.equal(stockPkg?.axes.model?.name, model);
  assert.equal(v1Pkg?.axes.model?.name, model);

  const stockIdentity = resolveEvalHarnessIdentity({
    harnessProfile: stockPkg?.harnessProfile,
    runner: stockPkg?.axes.runner?.name,
  });
  const v1Identity = resolveEvalHarnessIdentity({
    harnessProfile: v1Pkg?.harnessProfile,
    runner: v1Pkg?.axes.runner?.name,
  });
  assert.equal(
    formatHarnessModelLabel(stockIdentity.id, stockPkg!.axes.model!.name),
    `pi-stock × ${model}`,
  );
  assert.equal(
    formatHarnessModelLabel(v1Identity.id, v1Pkg!.axes.model!.name),
    `pi-farmslot-v1 × ${model}`,
  );

  // Strategy fingerprints stay unchanged when omitted and distinguish pi-stock vs pi-farmslot-v1.
  const axes = { runner: { name: 'pi' }, model: { name: model } };
  const fpDefault = computeCandidateStrategyFingerprint({ axes, taskProfile: 'fix-bug' });
  const fpStock = computeCandidateStrategyFingerprint({
    axes,
    taskProfile: 'fix-bug',
    harnessProfile: 'pi-stock',
  });
  const fpV1 = computeCandidateStrategyFingerprint({
    axes,
    taskProfile: 'fix-bug',
    harnessProfile: 'pi-farmslot-v1',
  });
  assert.notEqual(fpStock, fpV1);
  assert.notEqual(fpDefault, fpV1);
});

test('an experiment manifest is replaced whole, never rewritten under a reader', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'experiment-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'experiment.json');
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-1',
    experimentKey: 'experiment-key-1',
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:00.000Z',
    project: 'example-project',
    familyId: 'family-1',
    case: {
      caseId: 'case-1',
      source: {
        kind: 'merged-pr',
        repo: 'owner/repo',
        prNumber: 123,
        mergedAt: '2026-05-08T00:00:00.000Z',
        headSha: 'abc123',
      },
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
      referencePackageId: 'reference-1',
      referencePackageHash: 'hash-1',
      referencePackagePath: path.join(root, 'reference.json'),
    },
    rubric: { taskProfile: 'fix-bug', rubricId: 'r', rubricVersion: '1', requiredEvidence: [] },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };
  await writeEvalExperimentManifest(manifestPath, manifest);
  const before = await readFile(manifestPath, 'utf8');
  // A reader that opened the manifest before a trial finalizes still reads the complete prior file.
  const reader = await open(manifestPath, 'r');
  t.after(() => reader.close());
  await writeEvalExperimentManifest(manifestPath, {
    ...manifest,
    updatedAt: '2026-05-10T00:00:00.000Z',
  });
  assert.equal(await reader.readFile('utf8'), before);
  assert.match(await readFile(manifestPath, 'utf8'), /2026-05-10/);
});

test('eval candidate packages archive retained recipe media into validationEvidence and visualEvidence when staging media was released', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-retained-visuals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.id = path.basename(root);

  const packagePath = run.engineState!.evalExperiment!.packagePath;
  const draft = await readResultPackageManifest(packagePath);
  await writeResultPackageManifest(packagePath, {
    ...draft,
    evidenceRequirements: [
      { id: 'diff', label: 'Local diff captured', state: 'missing' },
      { id: 'report', label: 'Worker report captured', state: 'missing' },
      { id: 'visuals', label: 'Visual evidence captured when applicable', state: 'missing' },
    ],
    missingData: [
      'candidate-run-pending',
      'eval-diff-pending',
      'validation-evidence-missing',
      'visual-evidence-missing',
    ],
  });

  const taskDir = path.dirname(run.taskFile!);
  const videoRel = 'artifacts/recipe-runs/run-1/videos/recipe-run.mp4';
  const captureRel = 'artifacts/recipe-runs/run-1/videos/recipe-run.mp4.capture.json';
  const timelineRel = 'artifacts/recipe-runs/run-1/videos/recipe-run.mp4.timeline.json';
  const beforeShotRel = 'artifacts/recipe-runs/run-1/screenshots/before-home.png';
  const afterShotRel = 'artifacts/recipe-runs/run-1/screenshots/after-home.webp';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/run-1/videos'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/run-1/screenshots'), { recursive: true });
  await writeFile(path.join(taskDir, videoRel), distinctMp4('proof'));
  await writeFile(path.join(taskDir, captureRel), '{"ok":true}\n');
  await writeFile(path.join(taskDir, timelineRel), '[{"t":0}]\n');
  await writeFile(path.join(taskDir, beforeShotRel), distinctPng('before'));
  await writeFile(path.join(taskDir, afterShotRel), VALID_WEBP);

  const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  const initialArtifacts = await scanResultPackageArtifacts(taskDir, run);
  const manifestDigest = createHash('sha256')
    .update(JSON.stringify(initialArtifacts))
    .digest('hex');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();
  const workerBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: initialArtifacts,
    manifestDigest,
    captureKey: 'eval-visual-worker-first-output',
    commit: async () => {},
  });
  run.artifactBundle = workerBundle.ref;
  run.output = {
    workerFinished: true,
    capturedAt: new Date().toISOString(),
    artifactManifest: initialArtifacts,
    manifestDigest,
    artifactBundle: workerBundle.ref,
  };

  // Mirror real captureRunOutput behavior: staging media is removed from taskDir while JSON
  // sidecars (.capture.json / .timeline.json) remain in taskDir/artifacts.
  await rm(path.join(taskDir, videoRel));
  await rm(path.join(taskDir, beforeShotRel));
  await rm(path.join(taskDir, afterShotRel));

  const frozen = await freezeEvalFirstOutputPackage(run, { durationMs: 12_000 });
  assert.equal(frozen.missingData.includes('visual-evidence-missing'), false);
  assert.equal(
    frozen.validationEvidence.some((entry) => entry.path === videoRel && Boolean(entry.sha256)),
    true,
  );
  assert.equal(
    frozen.validationEvidence.some(
      (entry) => entry.path === beforeShotRel && Boolean(entry.sha256),
    ),
    true,
  );
  assert.equal(
    frozen.validationEvidence.some((entry) => entry.path === afterShotRel && Boolean(entry.sha256)),
    true,
  );
  assert.deepEqual(
    frozen.visualEvidence.map((entry) => [entry.role, entry.artifact.path]),
    [
      ['eval-after', afterShotRel],
      ['eval-before', beforeShotRel],
      ['eval-video', videoRel],
    ],
  );
  assert.deepEqual(
    frozen.evidenceRequirements?.find((req) => req.id === 'visuals'),
    {
      id: 'visuals',
      label: 'Visual evidence captured when applicable',
      state: 'present',
      artifactPaths: [afterShotRel, beforeShotRel, videoRel],
    },
  );

  // Even when a later judge capture replaces run.output.artifactBundle with a bundle that omits
  // the worker's recipe-runs media, finalization still verifies frozen worker media from the
  // frozen bundle reference and collects judge reviewEvidence from the newer bundle/task dir.
  const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
  await mkdir(path.join(taskDir, 'artifacts/eval-first-output/review-loop-1'), { recursive: true });
  await writeFile(path.join(taskDir, judgePath), JSON.stringify({ verdict: 'pass', issues: [] }));
  const postJudgeArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: run.id,
    familyId: run.familyId,
  });
  const postJudgeDigest = createHash('sha256')
    .update(JSON.stringify(postJudgeArtifacts))
    .digest('hex');
  const judgeBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: postJudgeArtifacts,
    manifestDigest: postJudgeDigest,
    captureKey: 'eval-visual-post-judge',
    commit: async () => {},
  });
  run.artifactBundle = judgeBundle.ref;
  run.output = {
    ...run.output,
    artifactManifest: postJudgeArtifacts,
    manifestDigest: postJudgeDigest,
    artifactBundle: judgeBundle.ref,
  };
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { verdict: 'pass', retryCount: 0, attempts: [{ artifactPaths: [judgePath] }] },
    },
  ];

  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  assert.equal(finalized.status, 'final');
  assert.deepEqual(finalized.validationEvidence, frozen.validationEvidence);
  assert.deepEqual(finalized.visualEvidence, frozen.visualEvidence);
  assert.equal(
    finalized.evidenceRequirements?.find((req) => req.id === 'visuals')?.state,
    'present',
  );
  assert.deepEqual(
    finalized.reviewEvidence.map((entry) => entry.path),
    [judgePath],
  );

  // Finding 1 regression: the frozen worker bundle stays referenced on the run, survives
  // housekeeping after the run settles, and remains readable through normal artifact serving
  // even though both run.artifactBundle and run.output.artifactBundle now point to judgeBundle.
  const { runBundleHousekeepingPaths, runBundleRefs } = await import('@farmslot/run-bundle');
  const { resolveRetainedRunArtifact } = await import('../methods/filesystem.js');
  assert.equal(
    runBundleRefs(run).some(({ ref }) => ref.bundleDigest === workerBundle.ref.bundleDigest),
    true,
  );
  await writeFile(path.join(runsDirectory(), `${run.id}.json`), JSON.stringify(run));
  t.after(() => rm(path.join(runsDirectory(), `${run.id}.json`), { force: true }));
  const housekeeping = await runBundleHousekeepingPaths(store);
  assert.equal(
    housekeeping.some((entry) => entry.path.includes(workerBundle.ref.bundleDigest)),
    false,
  );
  const served = await resolveRetainedRunArtifact(run, videoRel, new URLSearchParams());
  assert.equal(served.ref.bundleDigest, workerBundle.ref.bundleDigest);
  assert.deepEqual(await readFile(served.entry.path), distinctMp4('proof'));

  // Round 2 P2 regression: default scanning (used by prior-run references) also recovers
  // worker-only frozen media after judgeBundle replaced run.artifactBundle.
  const priorRunScan = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    priorRunScan.some((entry) => entry.path === videoRel && Boolean(entry.sha256)),
    true,
  );

  // Round 2 P2 regression: versioned link (?v=<workerSha>) resolves against the frozen worker
  // bundle even when the judge bundle holds different bytes at the same path, and ENOENT
  // (missing/pruned payload in the judge bundle) also falls back to the frozen worker bundle.
  const samePathJudgeBytes = 'judge-replacement-video-bytes';
  await writeFile(path.join(taskDir, videoRel), samePathJudgeBytes);
  const replacedArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: run.id,
    familyId: run.familyId,
  });
  const replacedDigest = createHash('sha256')
    .update(JSON.stringify(replacedArtifacts))
    .digest('hex');
  const replacedBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: replacedArtifacts,
    manifestDigest: replacedDigest,
    captureKey: 'eval-visual-judge-replaced-same-path',
    commit: async () => {},
  });
  await rm(path.join(taskDir, videoRel));
  run.artifactBundle = replacedBundle.ref;
  run.output = {
    ...run.output,
    artifactManifest: replacedArtifacts,
    manifestDigest: replacedDigest,
    artifactBundle: replacedBundle.ref,
  };
  const workerVideoSha = frozen.validationEvidence.find(
    (entry) => entry.path === videoRel,
  )!.sha256!;
  const versionedServed = await resolveRetainedRunArtifact(
    run,
    videoRel,
    new URLSearchParams({ v: `sha256:${workerVideoSha.slice(0, 12)}` }),
  );
  assert.equal(versionedServed.ref.bundleDigest, workerBundle.ref.bundleDigest);
  assert.deepEqual(await readFile(versionedServed.entry.path), distinctMp4('proof'));

  // Remove the payload from replacedBundle (simulating pruned/deferred ENOENT) -> fallback serves workerBundle.
  const { readRetainedRunBundle } = await import('@farmslot/run-bundle');
  const replacedSnapshot = await readRetainedRunBundle(store, replacedBundle.ref, run.id);
  await rm((await replacedSnapshot.resolveEntry(videoRel)).path);
  const missingPayloadServed = await resolveRetainedRunArtifact(
    run,
    videoRel,
    new URLSearchParams(),
  );
  assert.equal(missingPayloadServed.ref.bundleDigest, workerBundle.ref.bundleDigest);
  assert.deepEqual(await readFile(missingPayloadServed.entry.path), distinctMp4('proof'));
});

test('proof trial pins the original proof bundle across a subsequent worker capture and housekeeping', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-proof-bundle-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { proofInputFixture } = await import('./first-output.test-support.js');
  const { freezeProofOutput, readProofOutput } = await import('./proof-output.js');
  const { proofBundleRefFromProofJson } = await import('./proof-bundle-ref.js');
  const proof = proofInputFixture();
  const run = await firstOutputFixture(root, makeRun(root, { flowType: 'qa' }));
  run.id = path.basename(root);
  run.engineState!.evalExperiment!.blind!.proof = proof;
  const packagePath = run.engineState!.evalExperiment!.packagePath;
  const draft = await readResultPackageManifest(packagePath);
  await writeResultPackageManifest(packagePath, { ...draft, taskProfile: 'proof', proof });

  const taskDir = path.dirname(run.taskFile!);
  const proofVideoRel = 'artifacts/recipe-runs/proof-1/videos/recipe-run.mp4';
  const origProviderExec = '{"recordedAt":"proof-original"}\n';
  const origLearnings = '- workflow: proof original lesson\n';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/proof-1/videos'), { recursive: true });
  await writeFile(path.join(taskDir, proofVideoRel), distinctMp4('original'));
  await writeFile(path.join(taskDir, 'artifacts/provider-execution.json'), origProviderExec);
  await writeFile(path.join(taskDir, 'artifacts/learnings.md'), origLearnings);

  const { materializeRunBundle, openRunBundleStore, runBundleHousekeepingPaths, runBundleRefs } =
    await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();

  const firstArtifacts = await scanResultPackageArtifacts(taskDir, run);
  const firstDigest = createHash('sha256').update(JSON.stringify(firstArtifacts)).digest('hex');
  const proofBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: firstArtifacts,
    manifestDigest: firstDigest,
    captureKey: 'eval-proof-capture-1',
    commit: async () => {},
  });
  run.artifactBundle = proofBundle.ref;
  run.output = {
    workerFinished: true,
    capturedAt: new Date().toISOString(),
    artifactManifest: firstArtifacts,
    manifestDigest: firstDigest,
    artifactBundle: proofBundle.ref,
  };
  await rm(path.join(taskDir, proofVideoRel));

  // Monitor freezes proof output against proofBundle (as captureFirstOutput does).
  const firstOutput = run.engineState!.evalExperiment!.blind!.firstOutput!;
  firstOutput.proofPackage = await freezeProofOutput(run);
  const pinnedFromProof = proofBundleRefFromProofJson(
    await readProofOutput(run, firstOutput.proofPackage),
  );
  assert.equal(pinnedFromProof?.bundleDigest, proofBundle.ref.bundleDigest);
  firstOutput.artifactBundle = pinnedFromProof;

  // Subsequent capture before freezeEvalFirstOutputPackage adds a new file AND overwrites
  // report.md on disk, then writes a different bundle.
  const originalReportSha = createHash('sha256')
    .update(await readFile(path.join(taskDir, 'artifacts/report.md')))
    .digest('hex');
  await writeFile(path.join(taskDir, 'artifacts/late-note.txt'), 'post-proof note\n');
  await writeFile(path.join(taskDir, 'artifacts/report.md'), 'overwritten post-proof report\n');
  await writeFile(
    path.join(taskDir, 'artifacts/provider-execution.json'),
    '{"recordedAt":"mutated-after-proof"}\n',
  );
  await writeFile(path.join(taskDir, 'artifacts/learnings.md'), '- mutated after proof\n');
  const secondArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: run.id,
    familyId: run.familyId,
  });
  const secondDigest = createHash('sha256').update(JSON.stringify(secondArtifacts)).digest('hex');
  const secondBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: secondArtifacts,
    manifestDigest: secondDigest,
    captureKey: 'eval-proof-capture-2',
    commit: async () => {},
  });
  run.artifactBundle = secondBundle.ref;
  run.output = {
    ...run.output,
    artifactManifest: secondArtifacts,
    manifestDigest: secondDigest,
    artifactBundle: secondBundle.ref,
  };

  // freezeEvalFirstOutputPackage must keep proofBundle pinned, exclude late-note.txt, and
  // keep the original frozen report.md digest rather than the later overwritten disk bytes.
  const frozen = await freezeEvalFirstOutputPackage(run, {});
  assert.equal(
    run.engineState!.evalExperiment!.blind!.firstOutput!.artifactBundle?.bundleDigest,
    proofBundle.ref.bundleDigest,
  );
  assert.equal(
    frozen.validationEvidence.some((entry) => entry.path === 'artifacts/late-note.txt'),
    false,
  );
  assert.equal(
    frozen.validationEvidence.find((entry) => entry.path === 'artifacts/report.md')?.sha256,
    originalReportSha,
  );
  assert.equal(
    frozen.visualEvidence.some((entry) => entry.artifact.path === proofVideoRel),
    true,
  );
  assert.equal(
    runBundleRefs(run).some(({ ref }) => ref.bundleDigest === proofBundle.ref.bundleDigest),
    true,
  );
  await writeFile(path.join(runsDirectory(), `${run.id}.json`), JSON.stringify(run));
  t.after(() => rm(path.join(runsDirectory(), `${run.id}.json`), { force: true }));
  const housekeeping = await runBundleHousekeepingPaths(store);
  assert.equal(
    housekeeping.some((entry) => entry.path.includes(proofBundle.ref.bundleDigest)),
    false,
  );
  assert.ok(await readProofOutput(run));
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
    },
  ];
  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  assert.deepEqual(finalized.validationEvidence, frozen.validationEvidence);
  assert.equal(
    await readFile(
      path.join(taskDir, 'artifacts/eval-worker-evidence/provider-execution.json'),
      'utf8',
    ),
    origProviderExec,
  );
  assert.equal(
    await readFile(path.join(taskDir, 'artifacts/eval-worker-evidence/learnings.md'), 'utf8'),
    origLearnings,
  );
});

test('imported eval runs remap frozen bundle refs via importProvenance and skip unexported source-store snapshots', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-imported-frozen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.id = path.basename(root);

  const taskDir = path.dirname(run.taskFile!);
  const videoRel = 'artifacts/recipe-runs/run-1/videos/recipe-run.mp4';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/run-1/videos'), { recursive: true });
  await writeFile(path.join(taskDir, videoRel), 'imported-video-bytes');

  const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();

  const workerArtifacts = await scanResultPackageArtifacts(taskDir, run);
  const workerDigest = createHash('sha256').update(JSON.stringify(workerArtifacts)).digest('hex');
  const localWorkerBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: workerArtifacts,
    manifestDigest: workerDigest,
    captureKey: 'eval-import-local-worker',
    commit: async () => {},
  });
  await rm(path.join(taskDir, videoRel));

  const judgeArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: run.id,
    familyId: run.familyId,
  });
  const judgeDigest = createHash('sha256').update(JSON.stringify(judgeArtifacts)).digest('hex');
  const localJudgeBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: judgeArtifacts,
    manifestDigest: judgeDigest,
    captureKey: 'eval-import-local-judge',
    commit: async () => {},
  });

  // Case A: Source gateway recorded a foreign storeId, mapped to localWorkerBundle in importProvenance.
  const foreignWorkerRef = {
    storeId: 'source-gateway-store-id',
    bundleDigest: '1'.repeat(64),
    taskKey: localWorkerBundle.ref.taskKey,
    manifestDigest: workerDigest,
  };
  run.artifactBundle = localJudgeBundle.ref;
  run.engineState!.evalExperiment!.blind!.firstOutput!.artifactBundle = foreignWorkerRef;
  run.importProvenance = {
    importedFromRunId: run.id,
    importedAt: new Date().toISOString(),
    mode: 'reference-only',
    artifactBundleRefs: {
      [foreignWorkerRef.bundleDigest]: localWorkerBundle.ref,
    },
  };
  const mappedScan = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    mappedScan.some((entry) => entry.path === videoRel && Boolean(entry.sha256)),
    true,
  );

  // Case B: Unexported historical foreign ref (absent from importProvenance.artifactBundleRefs)
  // is skipped cleanly instead of failing with a cross-store error.
  run.importProvenance = {
    importedFromRunId: run.id,
    importedAt: new Date().toISOString(),
    mode: 'reference-only',
    artifactBundleRefs: {},
  };
  const unexportedScan = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    unexportedScan.some((entry) => entry.path === 'artifacts/report.md'),
    true,
  );
  assert.equal(
    unexportedScan.some((entry) => entry.path === videoRel),
    false,
  );

  // Case C: Same-store mirror restoration preserving run ID without an import mapping still resolves localWorkerBundle.
  run.engineState!.evalExperiment!.blind!.firstOutput!.artifactBundle = localWorkerBundle.ref;
  run.importProvenance = {
    importedFromRunId: run.id,
    importedAt: new Date().toISOString(),
    mode: 'mirror',
    artifactBundleRefs: {},
  };
  const sameStoreMirrorScan = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    sameStoreMirrorScan.some((entry) => entry.path === videoRel && Boolean(entry.sha256)),
    true,
  );

  // Case D: Same-store reference-only import with a reassigned run ID and its own target-owned
  // primary bundle skips the inherited source-run frozen bundle without failing ownership checks.
  const reassignedId = `${run.id}-reassigned`;
  const reassignedBase: Run = { ...run, id: reassignedId };
  const reassignedPrimary = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run: reassignedBase,
    taskDir,
    artifacts: judgeArtifacts,
    manifestDigest: judgeDigest,
    captureKey: 'eval-import-reassigned-primary',
    commit: async () => {},
  });
  const reassignedRun: Run = {
    ...reassignedBase,
    artifactBundle: reassignedPrimary.ref,
    output: undefined,
    importProvenance: {
      importedFromRunId: run.id,
      importedAt: new Date().toISOString(),
      mode: 'reference-only',
      artifactBundleRefs: {},
    },
  };
  const reassignedScan = await scanResultPackageArtifacts(taskDir, reassignedRun);
  assert.equal(
    reassignedScan.some((entry) => entry.path === 'artifacts/report.md'),
    true,
  );
  assert.equal(
    reassignedScan.some((entry) => entry.path === videoRel),
    false,
  );

  // Case D2: Same-store reassigned import whose inherited source-run frozen bundle is missing
  // or offline still succeeds because inherited refs are skipped by taskKey before storage lookup.
  const missingInheritedRef = {
    storeId: reassignedPrimary.ref.storeId,
    bundleDigest: '2'.repeat(64),
    taskKey: run.id,
    manifestDigest: workerDigest,
  };
  const missingInheritedRun: Run = {
    ...reassignedRun,
    engineState: {
      ...reassignedRun.engineState,
      evalExperiment: {
        ...reassignedRun.engineState!.evalExperiment!,
        blind: {
          ...reassignedRun.engineState!.evalExperiment!.blind!,
          firstOutput: {
            ...reassignedRun.engineState!.evalExperiment!.blind!.firstOutput!,
            artifactBundle: missingInheritedRef,
          },
        },
      },
    },
  };
  const missingInheritedScan = await scanResultPackageArtifacts(taskDir, missingInheritedRun);
  assert.equal(
    missingInheritedScan.some((entry) => entry.path === 'artifacts/report.md'),
    true,
  );
  assert.equal(
    missingInheritedScan.some((entry) => entry.path === videoRel),
    false,
  );

  // Case E: Writable seed import that captures a new local worker bundle under its reassigned
  // run ID retains that worker media after a subsequent judge capture replaces run.artifactBundle.
  const seedVideoRel = 'artifacts/recipe-runs/seed-replay/videos/recipe-run.mp4';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/seed-replay/videos'), { recursive: true });
  await writeFile(path.join(taskDir, seedVideoRel), 'seed-replayed-video-bytes');
  const seedWorkerArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: reassignedId,
    familyId: run.familyId,
  });
  const seedWorkerDigest = createHash('sha256')
    .update(JSON.stringify(seedWorkerArtifacts))
    .digest('hex');
  const seedWorkerBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run: reassignedBase,
    taskDir,
    artifacts: seedWorkerArtifacts,
    manifestDigest: seedWorkerDigest,
    captureKey: 'eval-import-seed-replayed-worker',
    commit: async () => {},
  });
  await rm(path.join(taskDir, seedVideoRel));
  const seedReplayedRun: Run = {
    ...reassignedRun,
    artifactBundle: reassignedPrimary.ref,
    importProvenance: {
      importedFromRunId: run.id,
      importedAt: new Date().toISOString(),
      mode: 'seed',
      artifactBundleRefs: {},
    },
    engineState: {
      ...reassignedRun.engineState,
      evalExperiment: {
        ...reassignedRun.engineState!.evalExperiment!,
        blind: {
          ...reassignedRun.engineState!.evalExperiment!.blind!,
          firstOutput: {
            ...reassignedRun.engineState!.evalExperiment!.blind!.firstOutput!,
            artifactBundle: seedWorkerBundle.ref,
          },
        },
      },
    },
  };
  const seedReplayScan = await scanResultPackageArtifacts(taskDir, seedReplayedRun);
  assert.equal(
    seedReplayScan.some((entry) => entry.path === seedVideoRel && Boolean(entry.sha256)),
    true,
  );
});

test('judge artifacts cannot displace frozen worker media past the 2000-file scan cap during finalization', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-cap-displacement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.id = path.basename(root);

  const taskDir = path.dirname(run.taskFile!);
  // Fill disk artifacts to MAX - 1 (including report.md from firstOutputFixture), then retain 1
  // video that sorts last ('z-video.mp4'), hitting the exact 2,000-file cap at freeze time.
  const fillerCount = MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES - 2;
  await Promise.all(
    Array.from({ length: fillerCount }, (_, index) =>
      writeFile(
        path.join(taskDir, 'artifacts', `m-${String(index).padStart(4, '0')}.txt`),
        `${index}\n`,
      ),
    ),
  );
  const videoRel = 'artifacts/z-video.mp4';
  // Only retain the video payload in the bundle (the 1,999 text files stay on disk),
  // avoiding 2,000 per-file fsyncs while exercising the exact 2,000-file scan cap.
  const videoBytes = distinctMp4('capped');
  await writeFile(path.join(taskDir, videoRel), videoBytes);
  const videoArtifact = {
    path: videoRel,
    purpose: 'video',
    sizeBytes: videoBytes.length,
    sha256: createHash('sha256').update(videoBytes).digest('hex'),
  };
  const manifestDigest = createHash('sha256')
    .update(JSON.stringify([videoArtifact]))
    .digest('hex');
  const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();
  const captured = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: [videoArtifact],
    manifestDigest,
    captureKey: 'eval-cap-worker-freeze',
    commit: async () => {},
  });
  run.artifactBundle = captured.ref;
  run.output = {
    workerFinished: true,
    capturedAt: new Date().toISOString(),
    artifactManifest: [videoArtifact],
    manifestDigest,
    artifactBundle: captured.ref,
  };
  await rm(path.join(taskDir, videoRel));

  const frozen = await freezeEvalFirstOutputPackage(run, {});
  assert.equal(
    frozen.validationEvidence.some((entry) => entry.path === videoRel),
    true,
  );
  assert.equal(
    frozen.visualEvidence.some((entry) => entry.artifact.path === videoRel),
    true,
  );

  // Judge writes files sorting alphabetically before existing worker files, pushing total disk
  // count past MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES. Finalization must still verify z-video.mp4.
  await writeFile(path.join(taskDir, 'artifacts', 'a-judge-note.txt'), 'judge extra\n');
  const judgePath = 'artifacts/eval-first-output/review-loop-1/review-result.json';
  await mkdir(path.join(taskDir, 'artifacts/eval-first-output/review-loop-1'), { recursive: true });
  await writeFile(path.join(taskDir, judgePath), JSON.stringify({ verdict: 'pass', issues: [] }));
  run.steps = [
    {
      name: 'review',
      status: 'done',
      outputs: { verdict: 'pass', retryCount: 0, attempts: [{ artifactPaths: [judgePath] }] },
    },
  ];

  const finalized = await finalizeEvalResultPackageForRun(run);
  assert.ok(finalized);
  assert.deepEqual(finalized.validationEvidence, frozen.validationEvidence);
  assert.deepEqual(finalized.visualEvidence, frozen.visualEvidence);
  assert.deepEqual(
    finalized.reviewEvidence.map((entry) => entry.path),
    [judgePath],
  );
});

test('scanResultPackageArtifacts defaults to canonical run.artifactBundle over older run.output.artifactBundle', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-canonical-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.id = path.basename(root);

  const taskDir = path.dirname(run.taskFile!);
  const { materializeRunBundle, openRunBundleStore } = await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();

  const earlierArtifacts = await scanResultPackageArtifacts(taskDir, run);
  const earlierDigest = createHash('sha256').update(JSON.stringify(earlierArtifacts)).digest('hex');
  const earlierBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: earlierArtifacts,
    manifestDigest: earlierDigest,
    captureKey: 'eval-earlier-output-bundle',
    commit: async () => {},
  });

  const finalVideoRel = 'artifacts/recipe-runs/final/videos/recipe-run.mp4';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/final/videos'), { recursive: true });
  await writeFile(path.join(taskDir, finalVideoRel), 'final-retained-video-bytes');
  const finalArtifacts = await scanResultPackageArtifacts(taskDir, {
    id: run.id,
    familyId: run.familyId,
  });
  const finalDigest = createHash('sha256').update(JSON.stringify(finalArtifacts)).digest('hex');
  const finalBundle = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: finalArtifacts,
    manifestDigest: finalDigest,
    captureKey: 'eval-final-retained-bundle',
    commit: async () => {},
  });
  await rm(path.join(taskDir, finalVideoRel));

  run.output = {
    workerFinished: true,
    capturedAt: new Date().toISOString(),
    artifactManifest: earlierArtifacts,
    manifestDigest: earlierDigest,
    artifactBundle: earlierBundle.ref,
  };
  run.artifactBundle = finalBundle.ref;

  const scanned = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    scanned.some((entry) => entry.path === finalVideoRel && Boolean(entry.sha256)),
    true,
  );
});

test('retained bundle artifact scanning skips missing payloads and rejects tampered bytes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-retained-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await firstOutputFixture(root, makeRun(root));
  run.id = path.basename(root);

  const taskDir = path.dirname(run.taskFile!);
  const videoRel = 'artifacts/recipe-runs/run-1/videos/recipe-run.mp4';
  const stillRel = 'artifacts/recipe-runs/run-1/screenshots/after.png';
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/run-1/videos'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts/recipe-runs/run-1/screenshots'), { recursive: true });
  await writeFile(path.join(taskDir, videoRel), 'video-bytes-1234');
  await writeFile(path.join(taskDir, stillRel), 'still-bytes-5678');

  const { materializeRunBundle, openRunBundleStore, readRetainedRunBundle } =
    await import('@farmslot/run-bundle');
  const { runBundleHome, runBundleStore } = await import('../run-completion/retained-artifacts.js');
  const { runsDirectory } = await import('../runs/store.js');
  const initial = await scanResultPackageArtifacts(taskDir, run);
  const manifestDigest = createHash('sha256').update(JSON.stringify(initial)).digest('hex');
  await openRunBundleStore({ runsDir: runsDirectory(), home: runBundleHome(), create: true });
  const store = await runBundleStore();
  const captured = await materializeRunBundle({
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts: initial,
    manifestDigest,
    captureKey: 'eval-integrity-check',
    commit: async () => {},
  });
  run.artifactBundle = captured.ref;
  await rm(path.join(taskDir, videoRel));
  await rm(path.join(taskDir, stillRel));

  const bundle = await readRetainedRunBundle(store, captured.ref, run.id);
  // Deleting one retained payload omits it (zero broken hashes) instead of advertising it.
  const stillEntry = await bundle.resolveEntry(stillRel);
  await rm(stillEntry.path);
  const afterPrune = await scanResultPackageArtifacts(taskDir, run);
  assert.equal(
    afterPrune.some((entry) => entry.path === stillRel),
    false,
  );
  assert.equal(
    afterPrune.some((entry) => entry.path === videoRel),
    true,
  );

  // Tampering with an existing retained payload with the same byte length fails loudly.
  const videoEntry = await bundle.resolveEntry(videoRel);
  await chmod(videoEntry.path, 0o600);
  await writeFile(videoEntry.path, 'VIDEO-BYTES-1234');
  await assert.rejects(scanResultPackageArtifacts(taskDir, run), /Retained artifact bytes changed/);
});
