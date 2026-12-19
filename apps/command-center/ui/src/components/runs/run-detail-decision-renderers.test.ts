import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import DOMPurify from 'dompurify';

import type { Run, RunDecision, SlotQueueWait } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import {
  decisionActionHelp,
  linkedPublicationGate,
  linkedRunEvidencePin,
  outputReportHref,
  publicationGateWaitingTitle,
  renderRunGateSection,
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
  const digestReview = 'd'.repeat(64);
  const reviewDecision: RunDecision = {
    id: 'pr-rev-1',
    type: 'engine_human_gate',
    title: 'PR review gate',
    description: 'Review PR findings',
    actions: [],
    createdAt: '2026-01-02',
    resolvedAt: '2026-01-02T01:00:00Z',
    resolvedAction: 'approve',
    payload: {
      kind: 'review',
      prNumber: 42,
      artifactBundle: {
        storeId: 's1',
        bundleDigest: digestReview,
        taskKey: 't1',
        manifestDigest: 'manifest-rev',
      },
    } as RunDecision['payload'],
  };
  const run = {
    id: 'run-1',
    decisions: [outputReview, reviewDecision],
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

  // Explicit output-review pin via dedicated snapshot params resolves to output-review.
  const outPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotDecision=out-rev-1&snapshotBundle=${digestA}`,
  );
  assert.equal(outPin?.status, 'output-review');
  if (outPin?.status === 'output-review') {
    assert.equal(outPin.decision.id, 'out-rev-1');
    assert.equal(outPin.bundleDigest, digestA);
  }
  assert.equal(
    linkedPublicationGate(run, `#run/run-1?panel=evidence&tab=evidence&snapshotDecision=out-rev-1`),
    undefined,
  );

  // Explicit retained PR review decision pin resolves to `review` and does not mount publication gate.
  const reviewPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotDecision=pr-rev-1&snapshotBundle=${digestReview}`,
  );
  assert.equal(reviewPin?.status, 'review');
  if (reviewPin?.status === 'review') {
    assert.equal(reviewPin.decision.id, 'pr-rev-1');
    assert.equal(reviewPin.bundleDigest, digestReview);
  }
  assert.equal(
    linkedPublicationGate(run, `#run/run-1?panel=evidence&tab=evidence&snapshotDecision=pr-rev-1`),
    null,
  );

  // Bundle-only link matching historical output-review binds to that decision.
  const bundleDecisionPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotBundle=${digestA}`,
  );
  assert.equal(bundleDecisionPin?.status, 'output-review');

  // Bundle-only link matching current run output binds to run-output and suppresses unrelated publication gate.
  const bundleOutputPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotBundle=${digestB}`,
  );
  assert.deepEqual(bundleOutputPin, { status: 'run-output', bundleDigest: digestB });
  assert.equal(
    linkedPublicationGate(run, `#run/run-1?panel=evidence&tab=evidence&snapshotBundle=${digestB}`),
    null,
  );

  // Stale/unknown bundle digest after recapture is explicitly unavailable (never falls back to latest).
  const missingPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotBundle=${digestMissing}`,
  );
  assert.equal(missingPin?.status, 'unavailable');

  // Conflicting snapshotDecision + snapshotBundle is explicitly unavailable.
  const mismatchPin = linkedRunEvidencePin(
    run,
    `#run/run-1?panel=evidence&tab=evidence&snapshotDecision=out-rev-1&snapshotBundle=${digestB}`,
  );
  assert.equal(mismatchPin?.status, 'unavailable');

  // Search contents' file-scoped `artifactBundle` param must NOT hijack the run-wide snapshot pin.
  assert.equal(
    linkedRunEvidencePin(
      run,
      `#run/run-1?tab=diff&artifactSearch=contents&artifactFile=a.ts&artifactBundle=${digestA}`,
    ),
    undefined,
  );

  // Saved output review Read report link carries snapshotDecision and snapshotBundle pins.
  assert.equal(
    outputReportHref('run-1', 'artifacts/report.md', {
      decisionId: 'out-rev-1',
      bundleDigest: digestA,
    }),
    `#run/run-1?artifactRun=run-1&artifact=artifacts%2Freport.md&snapshotDecision=out-rev-1&snapshotBundle=${digestA}`,
  );
  assert.equal(
    outputReportHref('run-1', 'artifacts/report.md'),
    '#run/run-1?artifactRun=run-1&artifact=artifacts%2Freport.md',
  );
});

test('a queued slot wait keeps the picker and its actions without asking for attention', (t) => {
  // DOMPurify has no sanitize function without a DOM.
  const original = Reflect.get(DOMPurify, 'sanitize');
  Reflect.set(DOMPurify, 'sanitize', (html: string) => html);
  t.after(() => void Reflect.set(DOMPurify, 'sanitize', original));
  const section = (status: Run['status'], queue?: SlotQueueWait) =>
    litText(
      renderRunGateSection(
        {
          id: 'run-1',
          familyId: 'family-1',
          lane: 'production',
          flowType: 'dev',
          status,
          project: 'proof',
          ticketOrPr: 'TASK-1',
          slotId: null,
          branch: null,
          taskFile: null,
          createdAt: '2026-12-19T00:00:00Z',
          updatedAt: '2026-12-19T00:00:00Z',
          metrics: { nudgeCount: 0, runner: null, model: null },
          steps: [],
          decisions: [
            {
              id: 'd-1',
              type: 'engine_no_suitable_slot',
              title: 'Waiting',
              description: 'Every slot is busy.',
              createdAt: '2026-12-19T00:00:00Z',
              actions: [
                { id: 'pick', label: 'Use selected slot', style: 'primary' },
                { id: 'abort', label: 'Abort', style: 'danger' },
              ],
              payload: {
                kind: 'slot_picker',
                project: 'proof',
                reason: 'no_free_slots',
                candidates: [
                  {
                    slotId: 'q-1',
                    score: 0,
                    branch: 'main',
                    lifecycle: 'busy',
                    machine: 'm',
                    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
                  },
                ],
                queue,
              },
            },
          ],
        },
        {
          allRuns: [],
          pendingDecisions: [],
          recipeRuns: [],
          selectedRecipeRunId: '',
          selectedSlotId: null,
          pendingConfirm: null,
          decisionResolveError: null,
          bootstrapFailed: false,
          directRunRefreshFailed: false,
          actionsBlocked: false,
          resetBranch: false,
          branchNudgeShowPicker: false,
          liveTimeoutPrStatus: null,
          liveTimeoutPrStatusRefreshing: false,
          liveTimeoutPrStatusFailed: false,
          isLiveTimeoutAllGreen: () => false,
          posture: { choice: null, status: 'idle' },
          postureBlockedReason: null,
          handoffSignalCheckBusy: false,
          handoffSignalCheckError: null,
          setSelectedSlot: () => undefined,
          setResetBranch: () => undefined,
          setBranchNudgeShowPicker: () => undefined,
          confirmResolve: () => undefined,
          selectPostureChoice: () => undefined,
          resolveSlotPick: () => undefined,
          resolveBranchNudgePick: () => undefined,
          checkInteractiveHandoffSignal: () => undefined,
          resumeStoppedWorker: () => undefined,
          handleRecipeRunArtifacts: () => undefined,
        },
      ),
    );
  const queued = section('slot-finding', { slots: [{ slotId: 'q-1' }], total: 1 });
  assert.match(queued, /Queued — waiting for a busy slot/);
  assert.match(queued, /queued-gate/);
  assert.doesNotMatch(queued, /gate-icon|decision-advice-panel/);

  const blocked = section('blocked');
  assert.match(blocked, /No suitable slot — pick one/);
  assert.match(blocked, /gate-icon/);
  assert.doesNotMatch(blocked, /queued-gate/);
  for (const text of [queued, blocked]) assert.match(text, /Select a slot[\s\S]*Abort Run/);
});
