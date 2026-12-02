import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunArtifactBundleRef, RunDecision } from '@farmslot/protocol';

import type { RunEvidenceSource } from '../run-detail/run-evidence';

import {
  buildPinnedDiffCockpitLinks,
  type PinnedDiffRecordedEvidence,
  resolveRunDiffPinContext,
} from './pinned-run-diff';

function bundleRef(bundleDigest: string, manifestDigest: string): RunArtifactBundleRef {
  return {
    storeId: 's1',
    bundleDigest,
    taskKey: 't1',
    manifestDigest,
  };
}

function decisionFixture(
  id: string,
  payload: RunDecision['payload'],
  resolvedAt?: string,
): RunDecision {
  return {
    id,
    type: 'engine_human_gate',
    title: id,
    description: '',
    actions: [],
    createdAt: '2026-12-01T00:00:00Z',
    ...(resolvedAt ? { resolvedAt } : {}),
    payload,
  };
}

test('resolveRunDiffPinContext leaves unpinned runs able to use open gate and live workspace diffs', () => {
  const run: RunEvidenceSource = {
    id: 'run-diff-1',
    decisions: [],
    output: {
      capturedAt: '2026-12-01T00:00:00Z',
      workerFinished: true,
      manifestDigest: 'm-1',
      artifactManifest: [{ path: 'artifacts/current.patch', purpose: 'diff' }],
    },
  };
  const result = resolveRunDiffPinContext({
    run,
    requestedDecisionId: null,
    requestedBundleDigest: null,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(result.pinnedActive, false);
  assert.equal(result.allowOpenGateDiff, true);
  assert.equal(result.allowLiveWorkspaceDiff, true);
  assert.equal(result.pinnedManifest, null);
  assert.equal(result.unavailableReason, null);
});

test('resolveRunDiffPinContext blocks live workspace and newer gate fallback for historical decision pins', () => {
  const historicalDigest = 'a'.repeat(64);
  const currentDigest = 'b'.repeat(64);
  const run: RunEvidenceSource = {
    id: 'run-diff-2',
    decisions: [
      decisionFixture(
        'dec-old',
        {
          kind: 'output-review',
          manifestDigest: 'manifest-old',
          reportPath: 'artifacts/report.md',
          artifactBundle: bundleRef(historicalDigest, 'manifest-old'),
        },
        '2026-12-01T00:00:00Z',
      ),
      decisionFixture('dec-new', {
        kind: 'ready',
        prNumber: null,
        repo: 'deeeed/farmslot',
        workerReport: '',
        branch: 'feat/test',
        diffStat: { files: 1, additions: 1, deletions: 0 },
        prPackage: {
          id: 'pkg-new-id',
          packageHash: 'pkg-new',
          artifactPath: 'artifacts/pr-package.json',
          artifactBundle: bundleRef(currentDigest, 'manifest-new'),
          evidenceManifest: [{ path: 'artifacts/new.patch', purpose: 'diff' }],
          branch: 'feat/test',
          diffStat: { files: 1, additions: 1, deletions: 0 },
          draftTitle: 'New PR',
          draftBody: '',
          reviewArtifactIds: [],
          gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'test' },
          publicationTarget: 'ready',
          publicationStatus: 'not_published',
          createdAt: '2026-12-02T00:00:00Z',
        },
      }),
    ],
    output: {
      capturedAt: '2026-12-02T00:00:00Z',
      workerFinished: true,
      manifestDigest: 'manifest-new',
      artifactBundle: bundleRef(currentDigest, 'manifest-new'),
      artifactManifest: [{ path: 'artifacts/new.patch', purpose: 'diff' }],
    },
  };

  // While pinned recordedEvidence is still loading: never fall back to current run.output or live workspace.
  const loading = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-old',
    requestedBundleDigest: historicalDigest,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(loading.pinnedActive, true);
  assert.equal(loading.allowOpenGateDiff, false);
  assert.equal(loading.allowLiveWorkspaceDiff, false);
  assert.equal(loading.loading, true);
  assert.deepEqual(loading.pinnedManifest, []);

  // Once the pinned report arrives, manifest is strictly the historical bundle's manifest stamped with its digest.
  const recordedEvidence: PinnedDiffRecordedEvidence = {
    report: {
      artifactBundle: bundleRef(historicalDigest, 'manifest-old'),
      artifactManifest: [{ path: 'artifacts/old.patch', purpose: 'diff' }],
    },
  };
  const loaded = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-old',
    requestedBundleDigest: historicalDigest,
    recordedEvidence,
    recipeLoaded: true,
  });
  assert.equal(loaded.loading, false);
  assert.equal(loaded.unavailableReason, null);
  assert.equal(loaded.allowLiveWorkspaceDiff, false);
  assert.equal(loaded.allowOpenGateDiff, false);
  assert.equal(loaded.gateDiffDecision, null);
  assert.deepEqual(loaded.pinnedManifest, [
    {
      path: 'artifacts/old.patch',
      purpose: 'diff',
      recipeRunId: 'current-artifacts',
      bundleDigest: historicalDigest,
    },
  ]);

  // If the gateway returns a different bundle digest, surface an explicit unavailable error.
  const mismatched = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-old',
    requestedBundleDigest: historicalDigest,
    recordedEvidence: {
      ...recordedEvidence!,
      report: {
        ...recordedEvidence!.report!,
        artifactBundle: bundleRef(currentDigest, 'manifest-new'),
      },
    },
    recipeLoaded: true,
  });
  assert.match(mismatched.unavailableReason ?? '', /does not match/i);
  assert.equal(mismatched.allowLiveWorkspaceDiff, false);
  assert.deepEqual(mismatched.pinnedManifest, []);
});

test('resolveRunDiffPinContext refuses live fallback for stale bundle pins and allows open-gate diff only when pinned to that open gate', () => {
  const openDigest = 'c'.repeat(64);
  const staleDigest = 'd'.repeat(64);
  const run: RunEvidenceSource = {
    id: 'run-diff-3',
    decisions: [
      decisionFixture('dec-open', {
        kind: 'ready',
        prNumber: null,
        repo: 'deeeed/farmslot',
        workerReport: '',
        branch: 'feat/open',
        diffStat: { files: 1, additions: 1, deletions: 0 },
        prPackage: {
          id: 'pkg-open-id',
          packageHash: 'pkg-open',
          artifactPath: 'artifacts/pr-package.json',
          artifactBundle: bundleRef(openDigest, 'manifest-open'),
          evidenceManifest: [{ path: 'artifacts/open.patch', purpose: 'diff' }],
          branch: 'feat/open',
          diffStat: { files: 1, additions: 1, deletions: 0 },
          draftTitle: 'Open PR',
          draftBody: '',
          reviewArtifactIds: [],
          gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'test' },
          publicationTarget: 'ready',
          publicationStatus: 'not_published',
          createdAt: '2026-12-02T00:00:00Z',
        },
      }),
    ],
    output: undefined,
  };

  const openGatePin = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-open',
    requestedBundleDigest: openDigest,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(openGatePin.allowOpenGateDiff, true);
  assert.equal(openGatePin.gateDiffDecision?.id, 'dec-open');
  assert.equal(openGatePin.allowLiveWorkspaceDiff, false);
  assert.deepEqual(openGatePin.pinnedManifest, [
    {
      path: 'artifacts/open.patch',
      purpose: 'diff',
      recipeRunId: 'current-artifacts',
      bundleDigest: openDigest,
    },
  ]);

  // A resolved ready decision binds gateDiffDecision so reviewSnapshot.diffPath/diffHash verifies against the saved bundle.
  const resolvedDigest = 'e'.repeat(64);
  const resolvedReadyRun: RunEvidenceSource = {
    id: 'run-diff-4',
    decisions: [
      decisionFixture(
        'dec-resolved-ready',
        {
          kind: 'ready',
          prNumber: 77,
          repo: 'deeeed/farmslot',
          workerReport: '',
          branch: 'feat/resolved',
          diffStat: { files: 1, additions: 3, deletions: 1 },
          prPackage: {
            id: 'pkg-resolved-id',
            packageHash: 'pkg-resolved',
            artifactPath: 'artifacts/pr-package.json',
            artifactBundle: bundleRef(resolvedDigest, 'manifest-resolved'),
            evidenceManifest: [],
            reviewSnapshot: {
              diffPath: 'artifacts/review-snapshot.diff',
              diffHash: 'f'.repeat(64),
              baseSha: '1'.repeat(40),
              headSha: '2'.repeat(40),
              capturedAt: '2026-12-01T00:00:00Z',
              source: 'local-git',
            },
            branch: 'feat/resolved',
            diffStat: { files: 1, additions: 3, deletions: 1 },
            draftTitle: 'Resolved PR',
            draftBody: '',
            reviewArtifactIds: [],
            gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'test' },
            publicationTarget: 'ready',
            publicationStatus: 'not_published',
            createdAt: '2026-12-01T00:00:00Z',
          },
        },
        '2026-12-01T01:00:00Z',
      ),
    ],
    output: undefined,
  };
  const resolvedPin = resolveRunDiffPinContext({
    run: resolvedReadyRun,
    requestedDecisionId: 'dec-resolved-ready',
    requestedBundleDigest: resolvedDigest,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(resolvedPin.gateDiffDecision?.id, 'dec-resolved-ready');
  assert.equal(resolvedPin.allowLiveWorkspaceDiff, false);
  assert.deepEqual(resolvedPin.pinnedManifest, [
    {
      path: 'artifacts/review-snapshot.diff',
      purpose: 'diff',
      recipeRunId: 'current-artifacts',
      bundleDigest: resolvedDigest,
    },
  ]);

  const stalePin = resolveRunDiffPinContext({
    run,
    requestedDecisionId: null,
    requestedBundleDigest: staleDigest,
    recordedEvidence: null,
    recipeLoaded: true,
  });
  assert.equal(stalePin.allowOpenGateDiff, false);
  assert.equal(stalePin.gateDiffDecision, null);
  assert.equal(stalePin.allowLiveWorkspaceDiff, false);
  assert.match(stalePin.unavailableReason ?? '', /no longer available/i);
  assert.deepEqual(stalePin.pinnedManifest, []);
});

test('buildPinnedDiffCockpitLinks preserves evidenceDecision and bundleDigest across all same-run destinations', () => {
  const digest = 'a'.repeat(64);
  const links = buildPinnedDiffCockpitLinks({
    runId: 'run-diff-5',
    diffPath: 'artifacts/old.patch',
    compareArtifactPath: 'artifacts/after.png',
    recipeRunId: 'decision-evidence',
    compareRecipeRunId: 'decision-evidence',
    decisionKind: 'ready',
    pinnedEvidenceParams: {
      evidenceDecision: 'dec-old',
      bundleDigest: digest,
    },
  });

  for (const [name, route] of Object.entries(links)) {
    const params = route.params as Record<string, string | undefined>;
    assert.equal(params.evidenceDecision, 'dec-old', `${name} must preserve evidenceDecision`);
    assert.equal(params.bundleDigest, digest, `${name} must preserve bundleDigest`);
  }
  assert.equal(links.diffFiles.pathname, '/workspace/run/[runId]/files');
  assert.equal(links.compareFiles.pathname, '/workspace/run/[runId]/files');
  assert.equal(links.recipeFiles.pathname, '/workspace/run/[runId]/files');
  assert.equal(links.runEvidence.pathname, '/workspace/run/[runId]/evidence');
});

test('resolveRunDiffPinContext blocks unpinned reads while run is still loading on cold open', () => {
  const byDecision = resolveRunDiffPinContext({
    run: null,
    requestedDecisionId: 'dec-hist',
    requestedBundleDigest: null,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(byDecision.pinnedActive, true);
  assert.equal(byDecision.loading, true);
  assert.equal(byDecision.allowLiveWorkspaceDiff, false);
  assert.equal(byDecision.allowOpenGateDiff, false);
  assert.equal(byDecision.gateDiffDecision, null);
  assert.deepEqual(byDecision.pinnedManifest, []);
  assert.equal(byDecision.unavailableReason, null);

  const byBundle = resolveRunDiffPinContext({
    run: undefined,
    requestedDecisionId: null,
    requestedBundleDigest: 'b'.repeat(64),
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(byBundle.pinnedActive, true);
  assert.equal(byBundle.loading, true);
  assert.equal(byBundle.allowLiveWorkspaceDiff, false);
  assert.equal(byBundle.gateDiffDecision, null);
  assert.deepEqual(byBundle.pinnedManifest, []);
  assert.equal(byBundle.unavailableReason, null);
});

test('resolveRunDiffPinContext fails closed for a decision-only ready pin without a retained bundle', () => {
  const gatewayDigest = 'e'.repeat(64);
  const run: RunEvidenceSource = {
    id: 'run-diff-unbundled',
    decisions: [
      decisionFixture(
        'dec-unbundled',
        {
          kind: 'ready',
          prNumber: 77,
          repo: 'deeeed/farmslot',
          workerReport: '',
          branch: 'feat/unbundled',
          diffStat: { files: 1, additions: 2, deletions: 0 },
          prPackage: {
            id: 'pkg-unbundled',
            packageHash: 'pkg-unbundled-hash',
            artifactPath: 'artifacts/pr-package.json',
            evidenceManifest: [{ path: 'artifacts/saved.patch', purpose: 'diff' }],
            branch: 'feat/unbundled',
            diffStat: { files: 1, additions: 2, deletions: 0 },
            draftTitle: 'Saved PR',
            draftBody: '',
            reviewArtifactIds: [],
            gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'test' },
            publicationTarget: 'ready',
            publicationStatus: 'not_published',
            createdAt: '2026-12-01T00:00:00Z',
          },
        },
        '2026-12-01T01:00:00Z',
      ),
    ],
    output: {
      capturedAt: '2026-12-02T00:00:00Z',
      workerFinished: true,
      manifestDigest: 'manifest-current',
      artifactManifest: [{ path: 'artifacts/current.patch', purpose: 'diff' }],
    },
  };

  // While gateway has not resolved a retained bundle yet: stay loading with empty manifest.
  const waiting = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-unbundled',
    requestedBundleDigest: null,
    recordedEvidence: null,
    recipeLoaded: false,
  });
  assert.equal(waiting.pinnedActive, true);
  assert.equal(waiting.loading, true);
  assert.equal(waiting.allowLiveWorkspaceDiff, false);
  assert.deepEqual(waiting.pinnedManifest, []);
  assert.equal(waiting.unavailableReason, null);

  // Once gateway finishes and still has no retained bundle: fail closed, never expose unpinned artifacts.
  const unavailable = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-unbundled',
    requestedBundleDigest: null,
    recordedEvidence: null,
    recipeLoaded: true,
  });
  assert.equal(unavailable.loading, false);
  assert.equal(unavailable.allowLiveWorkspaceDiff, false);
  assert.deepEqual(unavailable.pinnedManifest, []);
  assert.match(unavailable.unavailableReason ?? '', /no retained artifact bundle/i);

  // If gateway resolves the retained bundle digest, stamp it on every manifest entry.
  const resolved = resolveRunDiffPinContext({
    run,
    requestedDecisionId: 'dec-unbundled',
    requestedBundleDigest: null,
    recordedEvidence: {
      report: {
        artifactBundle: bundleRef(gatewayDigest, 'manifest-saved'),
        artifactManifest: [{ path: 'artifacts/saved.patch', purpose: 'diff' }],
      },
    },
    recipeLoaded: true,
  });
  assert.equal(resolved.loading, false);
  assert.equal(resolved.unavailableReason, null);
  assert.equal(resolved.pinnedBundleDigest, gatewayDigest);
  assert.deepEqual(resolved.pinnedManifest, [
    {
      path: 'artifacts/saved.patch',
      purpose: 'diff',
      recipeRunId: 'current-artifacts',
      bundleDigest: gatewayDigest,
    },
  ]);
});
