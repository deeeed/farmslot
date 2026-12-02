import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  Run,
  RunDecision,
  RunRecipeRunsForRunResult,
  TaskProgressResult,
} from '@farmslot/protocol';
import {
  type GatewayResourceCache,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import { acceptanceViewerRecipeRunId } from '../../lib/acceptance-evidence';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { selectArtifactWorkspaceDecision } from '../../lib/workspace-decisions';

import {
  assertRunEvidenceReady,
  resolvePinnedRunEvidenceDisplay,
  resolvePinnedWorkspaceGateDecisions,
  resolveRunEvidencePin,
  runAcceptanceEvidenceHref,
  runEvidenceQuery,
  type RunEvidenceSource,
} from './run-evidence';

function run(digest = 'manifest-a'): Run {
  return {
    id: 'run-a',
    decisions: [{ id: 'review-a', payload: { kind: 'output-review', manifestDigest: digest } }],
  } as Run;
}

test('report evidence reads the pending decision snapshot and preserves explicit execution selection', () => {
  const query = runEvidenceQuery('run-a', run(), DECISION_EVIDENCE_RECIPE_RUN_PARAM)!;
  assert.deepEqual(query.params, {
    runId: 'run-a',
    includeRecordedEvidence: true,
    decisionId: 'review-a',
    evidenceSnapshotHash: 'manifest-a',
  });
  const selected = runEvidenceQuery('run-a', run(), 'execution-a')!;
  assert.deepEqual(selected.params, { ...(query.params as object), recipeRunId: 'execution-a' });
  assert.notEqual(query.id, runEvidenceQuery('run-a', run('manifest-b'), null)!.id);
  const next = run();
  next.decisions[0]!.id = 'review-b';
  assert.notEqual(query.id, runEvidenceQuery('run-a', next, null)!.id);
  assert.equal(runEvidenceQuery('run-b', run(), null), undefined);
  assert.equal(runEvidenceQuery('run-a', null, null), undefined);
  next.decisions = [];
  assert.deepEqual(runEvidenceQuery('run-a', next, 'execution-a')!.params, {
    runId: 'run-a',
    includeRecordedEvidence: true,
    recipeRunId: 'execution-a',
  });
});

test('a retained invocation rereads progress and evidence and refuses replaced context without sending', () => {
  const recipeQuery = runEvidenceQuery('run-a', run(), null)!;
  const progressQuery = resourceQuery<TaskProgressResult>('task.progress', { slotId: 'slot-a' });
  const evidence = { recipeRuns: [] } as unknown as RunRecipeRunsForRunResult;
  const states = new Map<string, ResourceQueryState<unknown>>([
    [recipeQuery.id, { status: 'ready', data: evidence }],
    [progressQuery.id, { status: 'ready' }],
  ]);
  const cache: GatewayResourceCache = {
    read<T>(query: { id: string }) {
      return states.get(query.id)! as ResourceQueryState<T>;
    },
    observe() {
      throw new Error('not observed in this invocation test');
    },
    retry() {
      throw new Error('not retried in this invocation test');
    },
    hasContent() {
      throw new Error('content is not checked in this invocation test');
    },
    readContent() {
      throw new Error('content is not read in this invocation test');
    },
    openContent() {
      throw new Error('content is not opened in this invocation test');
    },
    forgetContent() {
      throw new Error('content is not removed in this invocation test');
    },
    readContentByAlias() {
      throw new Error('content is not read in this invocation test');
    },
    openContentByAlias() {
      throw new Error('content is not opened in this invocation test');
    },
    storeContent() {
      throw new Error('content is not stored in this invocation test');
    },
    contentWriteToken() {
      throw new Error('content is not fetched in this invocation test');
    },
    retainContent() {
      throw new Error('content is not retained in this invocation test');
    },
    async dispose() {
      states.clear();
    },
  };
  let sends = 0;
  const input = {
    cache,
    currentCache: cache,
    contextCurrent: true,
    recipeQuery,
    progressQuery,
    evidence,
  };
  const invoke = () => {
    assertRunEvidenceReady(input);
    sends += 1;
  };
  states.set(progressQuery.id, { status: 'stale' });
  assert.throws(invoke, /acceptance/);
  states.set(progressQuery.id, { status: 'ready' });
  states.set(recipeQuery.id, { status: 'stale', data: evidence });
  assert.throws(invoke, /evidence/);
  states.set(recipeQuery.id, { status: 'ready', data: { recipeRuns: [] } });
  assert.throws(invoke, /evidence/);
  states.set(recipeQuery.id, { status: 'ready', data: evidence });
  input.contextCurrent = false;
  assert.throws(invoke, /context changed/);
  input.contextCurrent = true;
  input.currentCache = { ...cache };
  assert.throws(invoke, /context changed/);
  assert.equal(sends, 0);
  input.currentCache = cache;
  invoke();
  assert.equal(sends, 1);
});

test("a criterion's Review evidence opens the viewer on the evidence this screen read", () => {
  // Output review pending, default execution: the viewer reads the review's snapshot.
  const pending = runAcceptanceEvidenceHref(
    run(),
    'AC-1',
    'artifacts/recipe-runs/run-2/v.mp4',
    'execution-default',
    null,
  );
  assert.equal(pending.params.recipeRun, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
  assert.equal(pending.params.evidenceDecision, 'review-a');
  assert.equal('evidenceExecution' in pending.params, false);
  assert.equal(
    selectArtifactWorkspaceDecision(
      run(),
      pending.params.recipeRun,
      pending.params.evidenceDecision,
    )?.id,
    'review-a',
  );
  assert.equal(
    acceptanceViewerRecipeRunId(pending.params.recipeRun, pending.params.evidenceExecution ?? ''),
    undefined,
  );
  // An older retained execution chosen while the review is pending: the screen reads that
  // execution within the snapshot, and so does the viewer.
  const older = runAcceptanceEvidenceHref(
    run(),
    'AC-1',
    'artifacts/recipe-runs/run-1/v.mp4',
    'execution-older',
    'execution-older',
  );
  assert.equal(older.params.evidenceDecision, 'review-a');
  assert.equal(older.params.evidenceExecution, 'execution-older');
  const viewerExecution = acceptanceViewerRecipeRunId(
    older.params.recipeRun,
    older.params.evidenceExecution ?? '',
  );
  assert.equal(viewerExecution, 'execution-older');
  assert.equal(
    (runEvidenceQuery('run-a', run(), 'execution-older')!.params as { recipeRunId?: string })
      .recipeRunId,
    viewerExecution,
  );
  // No review pending: the selected execution, as before.
  const settled = run();
  settled.decisions = [];
  const plain = runAcceptanceEvidenceHref(
    settled,
    'AC-1',
    'artifacts/v.mp4',
    'execution-a',
    'execution-a',
  );
  assert.equal(plain.params.recipeRun, 'execution-a');
  assert.equal('evidenceDecision' in plain.params, false);
  assert.equal(acceptanceViewerRecipeRunId(plain.params.recipeRun, ''), 'execution-a');
});

test('explicit pinned gate decisions and bundle digests bind strictly and reject missing or mismatched pins', () => {
  const digestOld = 'a'.repeat(64);
  const digestNew = 'b'.repeat(64);
  const digestMissing = 'c'.repeat(64);
  const oldGate: RunDecision = {
    id: 'gate-old',
    type: 'engine_human_gate',
    title: 'Old gate',
    description: '',
    actions: [],
    createdAt: '2026-01-01',
    resolvedAt: '2026-01-02',
    payload: {
      kind: 'ready',
      prNumber: 1,
      repo: 'deeeed/farmslot',
      workerReport: '',
      branch: 'feat/test',
      diffStat: { files: 1, additions: 1, deletions: 0 },
      prPackage: {
        id: 'pkg-1',
        packageHash: 'pkg-old',
        artifactPath: 'artifacts/pr-package.json',
        artifactBundle: {
          storeId: 's1',
          bundleDigest: digestOld,
          taskKey: 't1',
          manifestDigest: 'm-old',
        },
        branch: 'feat/test',
        diffStat: { files: 1, additions: 1, deletions: 0 },
        draftTitle: 'Old PR',
        draftBody: '',
        reviewArtifactIds: [],
        gatePolicy: {
          owner: 'human',
          publishAuthority: 'human',
          reason: 'test',
        },
        publicationTarget: 'ready',
        publicationStatus: 'not_published',
        createdAt: '2026-01-01',
      },
    },
  };
  const pendingOutput: RunDecision = {
    id: 'output-new',
    type: 'engine_human_gate',
    title: 'Newer output review',
    description: '',
    actions: [],
    createdAt: '2026-01-03',
    payload: {
      kind: 'output-review',
      manifestDigest: 'm-new',
      reportPath: 'artifacts/report.md',
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestNew,
        taskKey: 't1',
        manifestDigest: 'm-new',
      },
    },
  };
  const gatedRun: RunEvidenceSource = {
    id: 'run-a',
    decisions: [oldGate, pendingOutput],
    output: {
      capturedAt: '2026-01-03',
      workerFinished: true,
      artifactManifest: [],
      manifestDigest: 'm-new',
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestNew,
        taskKey: 't1',
        manifestDigest: 'm-new',
      },
    },
  };

  // Explicit historical gate decision overrides pending output review and carries bundleDigest.
  const query = runEvidenceQuery(
    'run-a',
    gatedRun,
    DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    'gate-old',
    digestOld,
  )!;
  assert.deepEqual(query.params, {
    runId: 'run-a',
    includeRecordedEvidence: true,
    decisionId: 'gate-old',
    evidenceSnapshotHash: 'pkg-old',
    bundleDigest: digestOld,
  });

  // Acceptance criterion navigation carries the historical gate decision & bundle instead of pending output-new.
  const href = runAcceptanceEvidenceHref(
    gatedRun,
    'AC-1',
    'artifacts/after.png',
    'exec-latest',
    DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    'gate-old',
    digestOld,
  );
  assert.equal(href.params.evidenceDecision, 'gate-old');
  assert.equal(href.params.recipeRun, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
  assert.equal((href.params as Record<string, string | undefined>).bundleDigest, digestOld);

  // Bundle-only pin resolves to the matching historical decision and carries bundleDigest.
  const bundleOnlyQuery = runEvidenceQuery('run-a', gatedRun, null, null, digestOld)!;
  assert.deepEqual(bundleOnlyQuery.params, {
    runId: 'run-a',
    includeRecordedEvidence: true,
    decisionId: 'gate-old',
    evidenceSnapshotHash: 'pkg-old',
    bundleDigest: digestOld,
  });

  // Bundle-only run-output / run.artifactBundle pins forward bundleDigest to gateway RPC.
  const topLevelDigest = 'd'.repeat(64);
  const runOnlyBundle: RunEvidenceSource = {
    id: 'run-b',
    decisions: [
      {
        id: 'resolved-output-review',
        type: 'engine_human_gate',
        title: 'Resolved output review',
        description: '',
        actions: [],
        createdAt: '2026-01-01',
        resolvedAt: '2026-01-02',
        payload: {
          kind: 'output-review',
          manifestDigest: 'm-current',
          reportPath: 'artifacts/report.md',
        },
      },
    ],
    output: {
      capturedAt: '2026-01-01',
      workerFinished: true,
      artifactManifest: [],
      manifestDigest: 'm-current',
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestNew,
        taskKey: 't1',
        manifestDigest: 'm-current',
      },
    },
    artifactBundle: {
      storeId: 's1',
      bundleDigest: topLevelDigest,
      taskKey: 't1',
      manifestDigest: 'm-top',
    },
  };
  // Shared decisionArtifactBundleRef matches resolved output-review via manifestDigest === run.output.manifestDigest.
  const resolvedDecisionPin = resolveRunEvidencePin(
    runOnlyBundle,
    'resolved-output-review',
    digestNew,
  );
  assert.equal(resolvedDecisionPin.status, 'decision');
  // Top-level run.artifactBundle matches bundle-only pins and forwards bundleDigest.
  const topLevelPin = resolveRunEvidencePin(runOnlyBundle, null, topLevelDigest);
  assert.equal(topLevelPin.status, 'run-output');
  const topLevelQuery = runEvidenceQuery('run-b', runOnlyBundle, null, null, topLevelDigest)!;
  assert.deepEqual(topLevelQuery.params, {
    runId: 'run-b',
    includeRecordedEvidence: true,
    bundleDigest: topLevelDigest,
  });

  // Missing decisionId does NOT fall back to pendingOutput; returns unavailable & undefined query.
  assert.equal(resolveRunEvidencePin(gatedRun, 'gate-missing', null).status, 'unavailable');
  assert.equal(runEvidenceQuery('run-a', gatedRun, null, 'gate-missing', null), undefined);

  // Stale/missing bundleDigest after recapture returns unavailable & undefined query.
  assert.equal(resolveRunEvidencePin(gatedRun, null, digestMissing).status, 'unavailable');
  assert.equal(runEvidenceQuery('run-a', gatedRun, null, null, digestMissing), undefined);

  // Conflicting decisionId + bundleDigest returns unavailable & undefined query.
  assert.equal(resolveRunEvidencePin(gatedRun, 'gate-old', digestNew).status, 'unavailable');
  assert.equal(runEvidenceQuery('run-a', gatedRun, null, 'gate-old', digestNew), undefined);
});

test('resolvePinnedRunEvidenceDisplay blocks unbundled previews on pinned ready decisions until a bundle digest is validated', () => {
  const gatewayDigest = 'f'.repeat(64);
  const unbundledReady: RunDecision = {
    id: 'gate-unbundled',
    type: 'engine_human_gate',
    title: 'Saved gate without bundle',
    description: '',
    actions: [],
    createdAt: '2026-01-01',
    resolvedAt: '2026-01-02',
    payload: {
      kind: 'ready',
      prNumber: 7,
      repo: 'deeeed/farmslot',
      workerReport: '',
      branch: 'feat/unbundled',
      diffStat: { files: 1, additions: 2, deletions: 0 },
      artifactManifest: [{ path: 'screenshots/preview.png', purpose: 'screenshot' }],
    },
  };
  const pin = { status: 'decision' as const, decision: unbundledReady };

  // While gateway has not responded yet: wait (do NOT render unbundled current-artifacts previews).
  const loading = resolvePinnedRunEvidenceDisplay({
    pin,
    recordedEvidence: null,
    recipeLoaded: false,
    recipeError: false,
  });
  assert.equal(loading.pinnedActive, true);
  assert.equal(loading.awaitingReport, true);
  assert.equal(loading.unavailableReason, null);
  assert.deepEqual(loading.manifest, []);

  // Once gateway responds without a retained bundle: fail closed and hide previews.
  const unavailable = resolvePinnedRunEvidenceDisplay({
    pin,
    recordedEvidence: null,
    recipeLoaded: true,
    recipeError: false,
  });
  assert.equal(unavailable.pinnedActive, true);
  assert.equal(unavailable.awaitingReport, false);
  assert.match(unavailable.unavailableReason ?? '', /no retained artifact bundle/i);
  assert.equal(unavailable.manifest, undefined);

  // Once gateway supplies a retained bundle digest: stamp bundleDigest + task-relative recipeRunId.
  const resolved = resolvePinnedRunEvidenceDisplay({
    pin,
    recordedEvidence: {
      report: {
        artifactBundle: { bundleDigest: gatewayDigest },
        artifactManifest: [{ path: 'screenshots/preview.png', purpose: 'screenshot' }],
      },
    },
    recipeLoaded: true,
    recipeError: false,
  });
  assert.equal(resolved.pinnedActive, true);
  assert.equal(resolved.awaitingReport, false);
  assert.equal(resolved.unavailableReason, null);
  assert.equal(resolved.resolvedBundleDigest, gatewayDigest);
  assert.deepEqual(resolved.manifest, [
    {
      path: 'screenshots/preview.png',
      purpose: 'screenshot',
      recipeRunId: 'current-artifacts',
      bundleDigest: gatewayDigest,
    },
  ]);
});

test('resolvePinnedWorkspaceGateDecisions binds Gate shortcuts to the pinned decision and hides newer gates', () => {
  const savedGateA: RunDecision = {
    id: 'gate-a',
    type: 'engine_human_gate',
    title: 'Saved gate A',
    description: '',
    actions: [],
    createdAt: '2026-01-01T00:00:00Z',
    resolvedAt: '2026-01-01T01:00:00Z',
    payload: {
      kind: 'ready',
      prNumber: 7,
      repo: 'deeeed/farmslot',
      workerReport: '',
      branch: 'feat/a',
      diffStat: { files: 1, additions: 2, deletions: 0 },
      artifactManifest: [],
    },
  };
  const pendingGateB: RunDecision = {
    id: 'gate-b',
    type: 'engine_human_gate',
    title: 'Newer pending gate B',
    description: '',
    actions: [],
    createdAt: '2026-01-02T00:00:00Z',
    payload: {
      kind: 'ready',
      prNumber: 7,
      repo: 'deeeed/farmslot',
      workerReport: '',
      branch: 'feat/a',
      diffStat: { files: 3, additions: 10, deletions: 1 },
      artifactManifest: [],
    },
  };
  const run = {
    id: 'run-pinned-gates',
    project: 'farmslot',
    status: 'waiting_decision',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    steps: [],
    decisions: [savedGateA, pendingGateB],
  } as unknown as Run;

  // Unpinned defaults to newer pending gate B.
  const unpinned = resolvePinnedWorkspaceGateDecisions(run, { status: 'default' }, false);
  assert.equal(unpinned.readyDecision?.id, 'gate-b');
  assert.equal(unpinned.workspaceGates[0]?.decision.id, 'gate-b');
  assert.equal(unpinned.openGate?.id, 'gate-b');

  // Pinned to resolved gate A: binds Gate shortcuts strictly to A and hides pending gate B's embedded card.
  const pinnedA = resolvePinnedWorkspaceGateDecisions(
    run,
    { status: 'decision', decision: savedGateA },
    true,
  );
  assert.equal(pinnedA.primaryDecision?.id, 'gate-a');
  assert.equal(pinnedA.readyDecision?.id, 'gate-a');
  assert.equal(pinnedA.reviewGateDecision, null);
  assert.equal(pinnedA.retroDecision, null);
  assert.deepEqual(
    pinnedA.workspaceGates.map((g) => g.decision.id),
    ['gate-a'],
  );
  assert.equal(pinnedA.openGate, null);

  // Bundle-only or unavailable pins hide Gate shortcuts entirely.
  const bundleOnly = resolvePinnedWorkspaceGateDecisions(
    run,
    { status: 'run-output', bundleDigest: 'a'.repeat(64) },
    true,
  );
  assert.equal(bundleOnly.primaryDecision, null);
  assert.equal(bundleOnly.readyDecision, null);
  assert.deepEqual(bundleOnly.workspaceGates, []);
  assert.equal(bundleOnly.openGate, null);
});
