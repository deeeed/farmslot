import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import type { RunDecision } from '@farmslot/protocol';

import {
  decisionActionHelp,
  linkedPublicationGate,
  linkedRunEvidencePin,
  publicationGateWaitingTitle,
  retainedEvidenceGate,
} from './run-detail-decision-renderers.js';

test('publication gate title names review issues instead of worker finished', () => {
  assert.equal(
    publicationGateWaitingTitle({
      actions: [{ id: 'approve-publish-unresolved', label: 'Bypass', style: 'danger' }],
    }),
    'Publication gate: review blocked',
  );
  assert.equal(
    publicationGateWaitingTitle({
      actions: [{ id: 'continue-review-fix', label: 'Continue Fixing', style: 'primary' }],
    }),
    'Review found issues',
  );
  assert.equal(
    publicationGateWaitingTitle({
      actions: [{ id: 'approve-publish', label: 'Approve', style: 'primary' }],
    }),
    'Worker finished — verify before marking ready',
  );
});

test('decisionActionHelp prefers persisted descriptions over fallback copy', () => {
  assert.equal(
    decisionActionHelp('engine_collision', { id: 'abort', description: 'Gateway copy' }),
    'Gateway copy',
  );
});

test('decisionActionHelp falls back for legacy collision decisions only', () => {
  assert.match(
    decisionActionHelp('engine_collision', { id: 'abort' }),
    /Cancels the current dispatch/,
  );
  assert.equal(decisionActionHelp('engine_collision', { id: 'unknown' }), '');
  assert.equal(decisionActionHelp(undefined, { id: 'abort' }), '');
});

test('a settled run exposes its latest saved gate without changing the retained decision', () => {
  const saved: RunDecision = {
    id: 'saved',
    type: 'engine_human_gate',
    title: 'Gate',
    description: 'Saved evidence',
    createdAt: '2026-01-01',
    resolvedAt: '2026-01-02',
    resolvedAction: 'superseded',
    actions: [],
    payload: {
      kind: 'ready',
      prNumber: 1,
      repo: 'fixture/source',
      workerReport: '',
      branch: 'fixture',
      diffStat: { files: 1, additions: 1, deletions: 0 },
    },
  };
  const earlier = { ...saved, id: 'earlier' };
  assert.equal(retainedEvidenceGate({ status: 'cancelled', decisions: [earlier, saved] }), saved);
  assert.equal(saved.resolvedAction, 'superseded');
  assert.equal(retainedEvidenceGate({ status: 'monitoring', decisions: [saved] }), undefined);
  assert.equal(
    retainedEvidenceGate({
      status: 'cancelled',
      decisions: [saved, { ...saved, id: 'pending', resolvedAt: undefined }],
    }),
    undefined,
  );
});

test('a recording link pins a saved gate even when a newer gate has the same package', () => {
  const saved: RunDecision = {
    id: 'old-gate',
    type: 'engine_human_gate',
    title: 'Gate',
    description: '',
    actions: [],
    createdAt: '2026-01-01',
    resolvedAt: '2026-01-02',
    payload: {
      kind: 'ready',
      prNumber: 1,
      repo: 'fixture/source',
      workerReport: '',
      branch: 'fixture',
      diffStat: { files: 1, additions: 1, deletions: 0 },
    },
  };
  const newer = { ...saved, id: 'new-gate', resolvedAt: undefined };
  const run = { id: 'run-1', decisions: [saved, newer] };
  assert.equal(linkedPublicationGate(run, '#run/run-1?review=AC-1&reviewDecision=old-gate'), saved);
  assert.equal(
    linkedPublicationGate(run, '#run/run-1?panel=evidence&tab=evidence&reviewDecision=old-gate'),
    saved,
  );
  assert.equal(linkedPublicationGate(run, '#run/run-1?review=AC-1&reviewDecision=new-gate'), newer);
  assert.equal(linkedPublicationGate(run, '#run/run-1?review=AC-1&reviewDecision=missing'), null);
  assert.equal(
    linkedPublicationGate(run, '#run/other?review=AC-1&reviewDecision=old-gate'),
    undefined,
  );
});

test('linkedRunEvidencePin routes output-review decisions cleanly and enforces artifactBundle pins', () => {
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const digestMissing = 'c'.repeat(64);
  const outputReview: RunDecision = {
    id: 'out-rev-1',
    type: 'engine_human_gate',
    title: 'Output review',
    description: 'Inspect report',
    actions: [],
    createdAt: '2026-01-01',
    resolvedAt: '2026-01-02',
    resolvedAction: 'mark-reviewed',
    payload: {
      kind: 'output-review',
      manifestDigest: 'manifest-1',
      reportPath: 'artifacts/report.md',
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestA,
        taskKey: 't1',
        manifestDigest: 'manifest-1',
      },
    },
  };
  const run = {
    id: 'run-1',
    decisions: [outputReview],
    output: {
      capturedAt: '2026-01-03',
      workerFinished: true,
      artifactManifest: [],
      manifestDigest: 'manifest-2',
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestB,
        taskKey: 't1',
        manifestDigest: 'manifest-2',
      },
    },
  };

  // Explicit output-review pin resolves to output-review (not publication gate unavailable).
  const outPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&reviewDecision=out-rev-1&artifactBundle=${digestA}`,
  );
  assert.equal(outPin?.status, 'output-review');
  if (outPin?.status === 'output-review') {
    assert.equal(outPin.decision.id, 'out-rev-1');
    assert.equal(outPin.bundleDigest, digestA);
  }
  assert.equal(
    linkedPublicationGate(run, `#run/run-1?panel=evidence&tab=evidence&reviewDecision=out-rev-1`),
    undefined,
  );

  // Bundle-only link matching historical output-review binds to that decision.
  const bundleDecisionPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&artifactBundle=${digestA}`,
  );
  assert.equal(bundleDecisionPin?.status, 'output-review');

  // Bundle-only link matching current run output binds to run-output.
  const bundleOutputPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&artifactBundle=${digestB}`,
  );
  assert.deepEqual(bundleOutputPin, { status: 'run-output', bundleDigest: digestB });

  // Stale/unknown bundle digest after recapture is explicitly unavailable (never falls back to latest).
  const missingPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&artifactBundle=${digestMissing}`,
  );
  assert.equal(missingPin?.status, 'unavailable');

  // Conflicting decisionId + bundleDigest is explicitly unavailable.
  const mismatchPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&reviewDecision=out-rev-1&artifactBundle=${digestB}`,
  );
  assert.equal(mismatchPin?.status, 'unavailable');
});
