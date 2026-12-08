import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import { deriveReviewedRecipeClaims } from '@farmslot/adapter-sdk/evidence';
import type {
  ReadyGatePrPackage,
  RecipeRunArtifactGroup,
  RecordedEvidencePackageInput,
  ReviewStatus,
  Run,
  RunDecision,
  RunOutput,
} from '@farmslot/protocol';

import { retainFixtureTask } from '../../../../../packages/run-bundle/src/retained.test-support.js';

await import('../../runtime/mock-pty.test-support.js');
const nodeRpc = await import('../../fleet/node-rpc.js');
let remote = false;
let root = '';
let hashes: Array<{ path: string; sha256: string }> = [];
const reads: string[] = [];
mock.module('../../fleet/node-rpc.js', {
  namedExports: {
    ...nodeRpc,
    assertNodeReconnectCurrent: () => assert.fail('Display must not reconnect a node'),
    isNodeTransportUnavailableError: () => false,
    waitForNode: async () => assert.fail('Display must not wait for a node'),
    getSlotLocality: async () => ({ isLocal: !remote }),
    nodeExec: async () => assert.fail('Display must not execute a remote command'),
    nodeExecArgv: async () => assert.fail('Display must not execute a remote command'),
    sendNodeRequest: async () => assert.fail('Retained display must not read a node'),
  },
});
const { readRunRecordedEvidence, retainedComparisonSnapshot } =
  await import('./evidence-review.js');
const { runBundleStore, retainedRunTaskDirectory, retainedRunArtifactManifest } =
  await import('../../run-completion/retained-artifacts.js');
const { outputManifestDigest } = await import('../../run-completion/output.js');
const { computeReadyGatePackageHash } = await import('../../run-completion/ready-gate-package.js');
const { makeReadyGatePackage } = await import('../../run-engine/test-fixtures.js');
const { certifyingReview, openFindingAtHead, PASSING_REVIEW_RESULT, writeReviewClaimPackage } =
  await import('../../run-engine/review-claim.test-support.js');

async function fixture(t: TestContext): Promise<RecipeRunArtifactGroup> {
  run.id = randomUUID();
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-evidence-review-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  root = path.join(taskDir, 'artifacts');
  await cp(
    new URL(
      '../../../../../docs/examples/recipes/farmslot/artifacts/provenance-smoke/',
      import.meta.url,
    ),
    root,
    { recursive: true },
  );
  await writeFile(path.join(root, 'original.mp4'), new Uint8Array([1, 2, 3]));
  const manifestPath = path.join(root, 'artifact-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.artifacts.push({ path: 'original.mp4', type: 'video', label: 'Untimed recording' });
  await writeFile(manifestPath, JSON.stringify(manifest));
  hashes = await Promise.all(
    (await readdir(root)).map(async (file) => ({
      path: `artifacts/${file}`,
      sha256: createHash('sha256')
        .update(await readFile(path.join(root, file)))
        .digest('hex'),
    })),
  );
  run.taskFile = path.join(taskDir, 'TASK.md');
  await retainFixtureTask(taskDir, run, await runBundleStore(true));
  return {
    id: 'current-artifacts',
    label: 'Retained fixture',
    groupKind: 'current-artifacts',
    promoted: false,
    status: 'pass',
    artifactRoot: path.join(await retainedRunTaskDirectory(run), 'artifacts'),
    artifactBundle: run.artifactBundle,
    artifactManifest: null,
    source: 'recipe-run-artifacts',
    selectionReason: 'latest-run',
    isStale: false,
    recipeRunId: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
  };
}

const run: Run = {
  id: 'retained-run',
  familyId: 'retained-family',
  lane: 'production',
  flowType: 'dev',
  status: 'done',
  project: 'sample',
  ticketOrPr: 'sample',
  slotId: 'test-slot',
  branch: 'feature',
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, model: null, runner: null },
  createdAt: '2026-10-15T00:00:00Z',
  updatedAt: '2026-10-15T00:00:00Z',
};
test('a finished current run with no execution returns a typed missing selection, without backfilling history', async () => {
  const runWithCriteria: Run = {
    ...run,
    status: 'done',
    recordedEvidenceContractVersion: 1,
    ticketData: {
      source: 'manual',
      title: 'Feature',
      description: '',
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
      comments: [],
      acceptanceCriteria: ['App renders updated state'],
    },
  };
  const source = await readRunRecordedEvidence(runWithCriteria, undefined);
  assert.equal(source.failureCode, 'evidence-selection-missing');
  assert.match(source.errors.join(' '), /Re-run the recipe/);
  assert.equal(
    (await readRunRecordedEvidence({ ...run, status: 'done' }, undefined)).contractVersion,
    0,
  );
  assert.deepEqual(
    (await readRunRecordedEvidence({ ...runWithCriteria, status: 'monitoring' }, undefined)).errors,
    [],
  );
  // Runs with 0 registered criteria or non-recipe follow-up flows do not emit missing-selection errors.
  const zeroCriteria = await readRunRecordedEvidence(
    { ...run, status: 'done', recordedEvidenceContractVersion: 1 },
    undefined,
  );
  assert.equal(zeroCriteria.failureCode, undefined);
  assert.deepEqual(zeroCriteria.errors, []);
  for (const flowType of ['pr-complete', 'review-pr', 'update-branch'] as const) {
    const followUp = await readRunRecordedEvidence({ ...runWithCriteria, flowType }, undefined);
    assert.equal(followUp.failureCode, undefined);
    assert.deepEqual(followUp.errors, []);
  }
});
test('local and remote review transport share the canonical input without original-media transfer', async (t) => {
  const group = await fixture(t);
  remote = false;
  const local = await readRunRecordedEvidence(run, group);
  remote = true;
  reads.length = 0;
  const transported = await readRunRecordedEvidence(run, group);
  assert.deepEqual(transported, local);
  assert.deepEqual(transported.errors, []);
  assert.equal(transported.artifactPrefix, 'artifacts/');
  assert.equal(reads.length, 0);
});

test('transport failures remain visible and never supply invented timed proof', async (t) => {
  const group = await fixture(t);
  remote = true;
  const tracePath = path.join(await retainedRunTaskDirectory(run), 'artifacts/trace.json');
  await chmod(tracePath, 0o600);
  await writeFile(tracePath, '{');
  const source = await readRunRecordedEvidence(run, group);
  assert(source.errors.length);
  assert.deepEqual(await readRunRecordedEvidence(run, undefined), {
    artifactPrefix: 'artifacts/',
    contractVersion: 0,
    errors: [],
  });
});

test('gate display reuses the frozen inventory and refuses changed bytes or a refreshed package identity', async (t) => {
  const group = await fixture(t);
  const prefix = `${path.basename(root)}/`;
  const prepared = {
    id: 'retained-package',
    evidenceManifest: hashes.map((entry) => ({
      ...entry,
      path: prefix + entry.path.slice('artifacts/'.length),
      purpose: 'evidence',
    })),
  } as ReadyGatePrPackage;
  prepared.packageHash = computeReadyGatePackageHash(prepared);
  const decision = { id: 'gate', payload: { kind: 'ready', prPackage: prepared } } as RunDecision;
  const sourceRun = {
    ...run,
    taskFile: path.join(path.dirname(root), 'TASK.md'),
    decisions: [decision],
  } as Run;
  const binding = { decisionId: decision.id, packageHash: prepared.packageHash };
  const source = await readRunRecordedEvidence(sourceRun, group, binding);
  assert.deepEqual(source.errors, []);
  assert.equal(source.artifactPrefix, prefix);
  assert(source.input);
  decision.payload = {
    ...decision.payload!,
    acceptanceStatus: { schemaVersion: 2, recipeRunId: 'another-execution', criteria: [] },
  } as RunDecision['payload'];
  const mismatch = await readRunRecordedEvidence(sourceRun, group, binding);
  assert.equal(mismatch.input, undefined);
  assert.match(mismatch.errors.join(' '), /Select a retained recipe execution/);
  decision.payload = { kind: 'ready', prPackage: prepared } as RunDecision['payload'];
  const changed = await readRunRecordedEvidence(sourceRun, group, {
    ...binding,
    packageHash: 'old-package',
  });
  assert.equal(changed.input, undefined);
  assert.match(changed.errors.join(' '), /package changed/);
  await writeFile(path.join(root, 'original.mp4'), new Uint8Array([9]));
  assert.deepEqual((await readRunRecordedEvidence(sourceRun, group, binding)).errors, []);
  const retainedMedia = path.join(
    await retainedRunTaskDirectory(sourceRun),
    'artifacts/original.mp4',
  );
  await chmod(retainedMedia, 0o600);
  await writeFile(retainedMedia, new Uint8Array([9]));
  const corruptSource = await readRunRecordedEvidence(sourceRun, group, binding);
  assert.equal(corruptSource.input, undefined);
  assert.match(corruptSource.errors.join(' '), /missing|changed/);
});

test('QA output display uses the same frozen closure and refuses a changed report snapshot', async (t) => {
  const group = await fixture(t);
  const prefix = `${path.basename(root)}/`;
  const output = {
    capturedAt: new Date().toISOString(),
    workerFinished: true,
    artifactManifest: hashes.map((entry) => ({
      ...entry,
      path: prefix + entry.path.slice('artifacts/'.length),
      purpose: 'evidence',
    })),
    manifestDigest: 'captured-output',
    reportPath: prefix + 'summary.json',
  };
  const decision = {
    id: 'qa-review',
    payload: {
      kind: 'output-review',
      manifestDigest: output.manifestDigest,
      reportPath: output.reportPath,
    },
  } as RunDecision;
  const sourceRun = {
    ...run,
    taskFile: path.join(path.dirname(root), 'TASK.md'),
    output,
    decisions: [decision],
  } as Run;
  const binding = { decisionId: decision.id, packageHash: output.manifestDigest };
  const source = await readRunRecordedEvidence(sourceRun, group, binding);
  assert.deepEqual(source.errors, []);
  assert.equal(source.artifactPrefix, prefix);
  const changed = await readRunRecordedEvidence(
    // Writer eligibility must not hide otherwise readable QA history.
    { ...sourceRun, flowType: 'qa' },
    group,
    binding,
  );
  assert.deepEqual(changed.errors, []);
  const pointerGroup = { ...group, recipeRunId: 'directory-id' };
  const selected = await readRunRecordedEvidence(sourceRun, pointerGroup, binding);
  assert.deepEqual(selected.errors, []);
  assert.equal(selected.artifactPrefix, prefix);
  const stale = await readRunRecordedEvidence(
    { ...sourceRun, output: { ...output, manifestDigest: 'refreshed-output' } },
    group,
    binding,
  );
  assert.equal(stale.input, undefined);
  assert.match(stale.errors.join(' '), /QA output snapshot changed/);
});

test('frozen output selects its retained package independently of the original task directory', async (t) => {
  const group = await fixture(t);
  const originalTaskFile = run.taskFile;
  assert.ok(originalTaskFile);
  const taskDir = path.dirname(originalTaskFile);
  const files = await readdir(root);
  const prefix = 'artifacts/recipe-runs/selected/';
  const reportPath = `${prefix}summary.json`;
  const selectedDir = path.join(taskDir, prefix);
  await mkdir(selectedDir, { recursive: true });
  for (const file of files) await cp(path.join(root, file), path.join(selectedDir, file));
  const output: RunOutput = {
    capturedAt: new Date().toISOString(),
    workerFinished: true,
    manifestDigest: 'frozen-output',
    reportPath,
    artifactManifest: await Promise.all(
      files.map(async (file) => ({
        path: `${prefix}${file}`,
        purpose: 'evidence',
        sha256: createHash('sha256')
          .update(await readFile(path.join(selectedDir, file)))
          .digest('hex'),
      })),
    ),
  };
  const decision: RunDecision = {
    id: 'retained-output-review',
    type: 'engine_output_review',
    title: 'Review retained output',
    description: 'Read the captured package.',
    actions: [],
    createdAt: output.capturedAt,
    payload: {
      kind: 'output-review',
      manifestDigest: output.manifestDigest,
      reportPath,
    },
  };
  const sourceRun: Run = { ...run, output, decisions: [decision] };
  await retainFixtureTask(taskDir, sourceRun, await runBundleStore(true));
  output.artifactBundle = sourceRun.artifactBundle;
  const capturedTaskDir = await retainedRunTaskDirectory(sourceRun);
  assert.notEqual(capturedTaskDir, taskDir);
  const capturedGroup: RecipeRunArtifactGroup = {
    ...group,
    artifactRoot: path.join(capturedTaskDir, prefix),
    artifactBundle: sourceRun.artifactBundle,
    recipeRunId: 'directory-label',
  };
  const binding = { decisionId: decision.id, packageHash: output.manifestDigest };
  const selected = await readRunRecordedEvidence(sourceRun, capturedGroup, binding);
  assert.deepEqual(selected.errors, []);
  assert.ok(selected.input);
  assert.equal(selected.artifactPrefix, prefix);
  assert.equal(selected.packagePath, 'recipe-runs/selected');
  assert.equal(sourceRun.taskFile, originalTaskFile);

  const foreign = await readRunRecordedEvidence(
    sourceRun,
    { ...capturedGroup, artifactRoot: selectedDir },
    binding,
  );
  assert.equal(foreign.input, undefined);
  assert.match(foreign.errors.join(' '), /Select a retained recipe execution/);
});

test('package display paths use the selected artifact root even when the run task is an operator mirror', async (t) => {
  const group = await fixture(t);
  const original = root;
  const nested = path.join(root, 'recipe-run');
  await mkdir(nested, { recursive: true });
  for (const file of await readdir(original)) {
    if (file !== 'recipe-run')
      await cp(path.join(original, file), path.join(nested, file), { recursive: true });
  }
  root = nested;
  await retainFixtureTask(path.dirname(original), run, await runBundleStore(true));
  remote = false;
  const source = await readRunRecordedEvidence(
    { ...run, taskFile: '/operator/tasks/TASK.md' } as Run,
    { ...group, artifactRoot: nested, artifactBundle: run.artifactBundle },
  );
  root = original;
  assert.equal(source.packagePath, 'recipe-run');
  assert.deepEqual(source.errors, []);
});

test('historical comparisons require the same execution, package prefix and summary bytes in a retained ready snapshot', async (t) => {
  const group = await fixture(t);
  remote = false;
  const source = await readRunRecordedEvidence(run, group);
  assert.ok(source.input);
  const input: RecordedEvidencePackageInput = {
    ...source.input,
    claims: {
      schemaVersion: 2,
      recipeRunId: 'selected-execution',
      criteria: [],
      recording: { status: 'not-required', segments: [] },
    },
  };
  assert.ok(input.claims);
  const snapshot = {
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    source: 'local-git' as const,
    capturedAt: '2026-10-15T00:00:00Z',
  };
  const prepared: ReadyGatePrPackage = {
    id: 'comparison',
    packageHash: 'retained',
    artifactPath: 'package.md',
    branch: 'feature',
    diffStat: { files: 1, additions: 1, deletions: 0 },
    reviewSnapshot: snapshot,
    draftTitle: 'Change',
    draftBody: 'Proof',
    reviewArtifactIds: [],
    gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'Review comparison' },
    publicationTarget: 'draft',
    publicationStatus: 'not_published',
    createdAt: snapshot.capturedAt,
    evidenceManifest: Object.entries(input.artifactDigests).map(([file, sha256]) => ({
      path: `artifacts/recipe-runs/selected/${file}`,
      purpose: 'evidence',
      sha256: sha256.replace(/^sha256:/u, ''),
    })),
  };
  const decision: RunDecision = {
    id: 'gate',
    createdAt: snapshot.capturedAt,
    type: 'engine_human_gate',
    title: 'Review',
    description: 'Inspect proof',
    actions: [],
    payload: {
      kind: 'ready',
      branch: 'feature',
      prNumber: null,
      repo: null,
      diffStat: prepared.diffStat,
      workerReport: 'Proof',
      acceptanceStatus: input.claims,
      prPackage: prepared,
    },
  };
  const retained: Run = { ...run, decisions: [decision] };
  assert.equal(retainedComparisonSnapshot(retained, input, 'recipe-runs/selected'), snapshot);
  assert.equal(retainedComparisonSnapshot(retained, input, 'recipe-runs/other'), undefined);
  assert.equal(
    retainedComparisonSnapshot(
      retained,
      {
        ...input,
        artifactDigests: { ...input.artifactDigests, 'trace.json': 'sha256:' + '4'.repeat(64) },
      },
      'recipe-runs/selected',
    ),
    undefined,
  );
  assert.equal(
    retainedComparisonSnapshot(
      retained,
      {
        ...source.input,
        artifactDigests: {
          ...input.artifactDigests,
          'summary.json': 'sha256:' + '3'.repeat(64),
        },
      },
      'recipe-runs/selected',
    ),
    undefined,
  );
  assert.equal(
    retainedComparisonSnapshot(
      retained,
      { ...input, claims: { ...input.claims, recipeRunId: 'another-execution' } },
      'recipe-runs/selected',
    ),
    undefined,
  );
});

test('decision-bound and ordinary views certify a review claim only at a clean reviewed head', async (t) => {
  remote = false;
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-review-claim-view-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  await mkdir(path.join(taskDir, 'artifacts/proof'), { recursive: true });
  const { claims, files } = await writeReviewClaimPackage(path.join(taskDir, 'artifacts/proof'));
  // The default reader finds the structured review result in the retained task.
  const result = path.join(taskDir, 'artifacts/review-1/loop-1/review-result.json');
  await mkdir(path.dirname(result), { recursive: true });
  await writeFile(result, PASSING_REVIEW_RESULT);
  const reviewed: Run = { ...run, id: randomUUID(), taskFile: path.join(taskDir, 'TASK.md') };
  await retainFixtureTask(taskDir, reviewed, await runBundleStore(true));
  const prepared = makeReadyGatePackage({
    reviewPolicy: { minimumReviews: 1, requestedBy: 'dispatch' },
    evidenceManifest: files.map(({ file, sha256 }) => ({
      path: `artifacts/proof/${file}`,
      purpose: 'evidence',
      sha256,
    })),
  });
  prepared.artifactBundle = reviewed.artifactBundle;
  prepared.packageHash = computeReadyGatePackageHash(prepared);
  const decision: RunDecision = {
    id: 'gate',
    type: 'engine_human_gate',
    title: 'Publish',
    description: 'Review retained proof',
    actions: [],
    createdAt: '2026-10-19T00:00:00Z',
    payload: {
      kind: 'ready',
      prNumber: null,
      repo: null,
      workerReport: 'Done',
      branch: prepared.branch,
      diffStat: prepared.diffStat,
      acceptanceStatus: claims,
      prPackage: prepared,
    },
  };
  const group: RecipeRunArtifactGroup = {
    id: 'current-artifacts',
    label: 'Retained proof',
    groupKind: 'current-artifacts',
    promoted: false,
    status: 'pass',
    artifactRoot: path.join(await retainedRunTaskDirectory(reviewed), 'artifacts/proof'),
    artifactBundle: reviewed.artifactBundle,
    artifactManifest: null,
    source: 'recipe-run-artifacts',
    selectionReason: 'latest-run',
    isStale: false,
    recipeRunId: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
  };
  const views = async (reviews: ReviewStatus[]) => {
    const current: Run = {
      ...reviewed,
      decisions: [decision],
      engineState: { publishGate: { reviews } },
    };
    return [
      await readRunRecordedEvidence(current, group, {
        decisionId: decision.id,
        packageHash: prepared.packageHash,
      }),
      await readRunRecordedEvidence(current, group),
    ];
  };
  for (const source of await views([certifyingReview(prepared)])) {
    assert.deepEqual(source.errors, []);
    assert.ok(source.input && source.visualReviewAuthority);
    assert.equal(source.visualReviewAuthority.codeReviewCertified, true);
    // Clients derive the same verdict from this authority.
    const derived = deriveReviewedRecipeClaims(source.input, source.visualReviewAuthority);
    assert.equal(derived.find(({ id }) => id === 'AC-2')?.verdict, 'proven');
  }
  for (const reviews of [[certifyingReview(prepared), openFindingAtHead(prepared)], []]) {
    for (const source of await views(reviews)) {
      assert.deepEqual(source.errors, []);
      assert.ok(source.visualReviewAuthority);
      assert.notEqual(source.visualReviewAuthority.codeReviewCertified, true);
    }
  }
});

test('historical output-review with recordedRecipeRunId reads the saved bundle after recapture', async (t) => {
  remote = false;
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-historical-output-review-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  await mkdir(path.join(taskDir, 'artifacts/proof'), { recursive: true });
  const { claims } = await writeReviewClaimPackage(path.join(taskDir, 'artifacts/proof'));
  assert.ok(claims.recipeRunId);
  const savedRun: Run = { ...run, id: randomUUID(), taskFile: path.join(taskDir, 'TASK.md') };
  await retainFixtureTask(taskDir, savedRun, await runBundleStore(true));
  const savedBundle = savedRun.artifactBundle!;
  const savedManifest = await retainedRunArtifactManifest(savedRun, savedBundle);
  const savedDigest = outputManifestDigest(
    savedManifest.filter((artifact) => artifact.path.startsWith('artifacts/')),
  );
  const historicalDecision: RunDecision = {
    id: 'historical-output-review',
    type: 'engine_output_review',
    title: 'Saved output review',
    description: 'Inspect historical output snapshot',
    actions: [],
    createdAt: '2026-10-19T00:00:00Z',
    resolvedAt: '2026-10-19T01:00:00Z',
    resolvedAction: 'mark-reviewed',
    payload: {
      kind: 'output-review',
      manifestDigest: savedDigest,
      reportPath: 'artifacts/proof/summary.json',
      artifactBundle: savedBundle,
    },
  };
  const recapturedRun: Run = {
    ...savedRun,
    output: {
      capturedAt: '2026-10-20T00:00:00Z',
      workerFinished: true,
      artifactManifest: [],
      manifestDigest: 'newer-recaptured-output',
      reportPath: 'artifacts/new-report.md',
      artifactBundle: {
        ...savedBundle,
        bundleDigest: 'f'.repeat(64),
        manifestDigest: 'newer-recaptured-output',
      },
    },
    decisions: [historicalDecision],
  };

  const historical = await readRunRecordedEvidence(
    recapturedRun,
    undefined,
    { decisionId: historicalDecision.id, packageHash: savedDigest },
    claims.recipeRunId,
    savedBundle,
  );
  assert.deepEqual(historical.errors, []);
  assert.equal(historical.input?.claims?.recipeRunId, claims.recipeRunId);
  assert.equal(historical.artifactPrefix, 'artifacts/proof/');
});

test('server-side readRunRecordedEvidence deduplicates missing core Recipe v1 file errors', async (t) => {
  remote = false;
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-evidence-dedupe-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/recipe.json'), JSON.stringify({ version: 1 }));
  const brokenRun: Run = {
    ...run,
    id: randomUUID(),
    recordedEvidenceContractVersion: 1,
    taskFile: path.join(taskDir, 'TASK.md'),
  };
  await retainFixtureTask(taskDir, brokenRun, await runBundleStore(true));
  const brokenGroup: RecipeRunArtifactGroup = {
    id: 'current-artifacts',
    label: 'Broken root',
    groupKind: 'current-artifacts',
    promoted: false,
    status: 'unknown',
    artifactRoot: path.join(await retainedRunTaskDirectory(brokenRun), 'artifacts'),
    artifactBundle: brokenRun.artifactBundle,
    artifactManifest: null,
    source: 'recipe-run-artifacts',
    selectionReason: 'latest-run',
    isStale: false,
    recipeRunId: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
  };
  const review = await readRunRecordedEvidence(brokenRun, brokenGroup);
  const summaryErrors = review.errors.filter((message) => message.includes('summary.json'));
  const traceErrors = review.errors.filter((message) => message.includes('trace.json'));
  const manifestErrors = review.errors.filter((message) =>
    message.includes('artifact-manifest.json'),
  );
  assert.equal(summaryErrors.length, 1);
  assert.equal(traceErrors.length, 1);
  assert.equal(manifestErrors.length, 1);
});
