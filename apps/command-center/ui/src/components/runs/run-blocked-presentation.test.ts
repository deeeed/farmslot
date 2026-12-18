import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run, RunStep } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { litText } from '../../testing/lit-text.js';

import {
  renderBlockedRunCallout,
  renderEvidenceErrorNotice,
  runBlockedCalloutStyles,
  runEvidenceCardMeta,
  runStatusBadgeStyles,
} from './run-blocked-callout.js';
import {
  deriveBlockedRunExplanation,
  isBlockedRunCalloutEligible,
  resolveRunDispositionBadge,
} from './run-blocked-model.js';
import { runDetailHeaderBadges } from './run-detail-model.js';
import { runDetailStyles } from './run-detail-styles.js';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: overrides.id ?? '1cebc7d7-0000-0000-0000-000000000001',
    familyId: overrides.familyId ?? '1cebc7d7-0000-0000-0000-000000000000',
    lane: overrides.lane ?? 'production',
    flowType: overrides.flowType ?? 'dev',
    mode: overrides.mode ?? 'autonomous',
    status: overrides.status ?? 'blocked',
    project: overrides.project ?? 'va-mmcx-terminal-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'TSA-1789',
    slotId: overrides.slotId === undefined ? 'macpro-mmt-2' : overrides.slotId,
    branch: overrides.branch ?? 'TSA-1789-comparison',
    taskFile: overrides.taskFile ?? '/tmp/TASK.md',
    steps: overrides.steps ?? [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'skipped' },
      { name: 'complete', status: 'skipped' },
    ],
    decisions: overrides.decisions ?? [],
    metrics: overrides.metrics ?? {
      nudgeCount: 0,
      runner: 'codex',
      model: 'gpt-6.2-sol',
      disposition: 'blocked',
    },
    createdAt: overrides.createdAt ?? '2026-12-18T10:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-18T10:25:00.000Z',
    ...overrides,
  };
}

test('resolveRunDispositionBadge suppresses redundant blocked/failed pills and keeps informative dispositions', () => {
  assert.equal(
    resolveRunDispositionBadge({
      status: 'blocked',
      metrics: { disposition: 'blocked' },
    }).label,
    '',
  );
  assert.equal(
    resolveRunDispositionBadge({
      status: 'failed',
      metrics: { disposition: 'failed' },
    }).label,
    '',
  );

  const blockedWithFixedImpl = resolveRunDispositionBadge({
    status: 'blocked',
    metrics: { disposition: 'fixed' },
  });
  assert.equal(blockedWithFixedImpl.label, 'impl: fixed');
  assert.equal(blockedWithFixedImpl.color, colors.statusOk);

  const blockedAlreadyFixed = resolveRunDispositionBadge({
    status: 'blocked',
    metrics: { disposition: 'already_fixed' },
  });
  assert.equal(blockedAlreadyFixed.label, 'already fixed');
  assert.equal(blockedAlreadyFixed.color, colors.statusOk);

  const doneWithBlockedWorker = resolveRunDispositionBadge({
    status: 'done',
    metrics: { disposition: 'blocked' },
  });
  assert.equal(doneWithBlockedWorker.label, 'worker blocked');
  assert.equal(doneWithBlockedWorker.color, colors.statusWarn);
});

test('runDetailHeaderBadges renders concise untruncated Blocked badge without redundant blocked disposition', () => {
  const blockedComparison = makeRun({
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    status: 'blocked',
    error: 'Missing prerequisite: target environment lacks seeded liquidity pool.',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-6.2-sol', disposition: 'blocked' },
  });

  const badges = runDetailHeaderBadges(blockedComparison);
  assert.equal(badges.statusLabel, 'Blocked');
  assert.equal(badges.statusColor, colors.statusWarn);
  assert.equal(badges.isActivityLabel, false);
  assert.equal(
    badges.statusTitle,
    'Blocked: Missing prerequisite: target environment lacks seeded liquidity pool.',
  );
  assert.equal(badges.dispositionLabel, '');

  const blockedWithPreservedImpl = makeRun({
    status: 'blocked',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', disposition: 'fixed' },
  });
  const preservedBadges = runDetailHeaderBadges(blockedWithPreservedImpl);
  assert.equal(preservedBadges.statusLabel, 'Blocked');
  assert.equal(preservedBadges.dispositionLabel, 'impl: fixed');
  assert.equal(preservedBadges.dispositionColor, colors.statusOk);
});

test('deriveBlockedRunExplanation distinguishes artifact-only comparison, PR QA startRef, capture failure, and live retained runs', () => {
  const comparisonWithEvidence = makeRun({
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    error: 'Recipe step 4 cannot run: quote endpoint returned 503 during replay.',
    output: {
      workerFinished: true,
      capturedAt: '2026-12-18T10:25:00.000Z',
      manifestDigest: 'sha-1cebc7d7',
      reportPath: 'artifacts/report.md',
      artifactManifest: [{ path: 'artifacts/report.md', purpose: 'report' }],
    },
  });

  const comparisonExpl = deriveBlockedRunExplanation(comparisonWithEvidence, 1);
  assert.ok(comparisonExpl);
  assert.equal(comparisonExpl.kind, 'artifact-only');
  assert.equal(comparisonExpl.heading, 'Blocked with retained evidence');
  assert.equal(comparisonExpl.badge, 'comparison · artifact-only');
  assert.equal(comparisonExpl.isArtifactOnly, true);
  assert.equal(comparisonExpl.hasRetainedEvidence, true);
  assert.match(comparisonExpl.reason, /quote endpoint returned 503/);
  assert.match(comparisonExpl.nextStep, /Review the retained findings and coverage gaps/);
  assert.match(comparisonExpl.nextStep, /launch a comparison sibling/i);
  assert.match(comparisonExpl.nextStep, /archive this run as blocked/i);

  // Failed first artifact capture sets workerFinished: true with an empty manifest and captureError.
  const failedFirstCapture = makeRun({
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    error: 'Worker blocked on missing fixture.',
    output: {
      workerFinished: true,
      capturedAt: '2026-12-18T10:25:00.000Z',
      manifestDigest: '',
      artifactManifest: [],
      captureError: 'SSH transfer timed out after 30s',
    },
  });
  for (const reportedCount of [0, 1]) {
    const failedCaptureExpl = deriveBlockedRunExplanation(failedFirstCapture, reportedCount);
    assert.ok(failedCaptureExpl);
    assert.equal(failedCaptureExpl.kind, 'artifact-only');
    assert.equal(failedCaptureExpl.hasRetainedEvidence, false);
    assert.equal(failedCaptureExpl.heading, 'Blocked · artifact capture failed');
    assert.match(failedCaptureExpl.nextStep, /SSH transfer timed out after 30s/);
    assert.match(failedCaptureExpl.nextStep, /Retry Sync artifacts/i);
    assert.doesNotMatch(failedCaptureExpl.nextStep, /Review the retained findings/i);
  }

  // Ordinary PR QA pins startRef to check out the PR head; it must not be misclassified as comparison.
  const prQaWithStartRef = makeRun({
    lane: 'production',
    flowType: 'qa',
    slotId: 'macpro-qa-1',
    qaSource: { baseSha: '1'.repeat(40), headSha: '2'.repeat(40) },
    startRef: { requestedRef: '2'.repeat(40), source: { kind: 'git-ref', ref: '2'.repeat(40) } },
    error: 'QA device locked during verification.',
  });
  const prQaExpl = deriveBlockedRunExplanation(prQaWithStartRef, 0);
  assert.ok(prQaExpl);
  assert.equal(prQaExpl.kind, 'live-retained');
  assert.equal(prQaExpl.isArtifactOnly, false);
  assert.equal(prQaExpl.badge, 'Slot retained (macpro-qa-1)');
  assert.doesNotMatch(prQaExpl.nextStep, /comparison sibling/i);

  const liveRecoverableSteps: RunStep[] = [
    { name: 'find-slot', status: 'done' },
    { name: 'dispatch', status: 'done' },
    {
      name: 'monitor',
      status: 'done',
      completedAt: '2026-12-18T10:20:00.000Z',
      outputs: { workerSignal: { status: 'blocked', reason: 'Awaiting API key' } },
    },
    { name: 'review', status: 'skipped' },
  ];
  const liveRecoverable = makeRun({
    lane: 'production',
    slotId: 'macpro-mmt-2',
    error: 'Awaiting staging API key on macpro-mmt-2.',
    steps: liveRecoverableSteps,
  });
  const liveExpl = deriveBlockedRunExplanation(liveRecoverable, 0);
  assert.ok(liveExpl);
  assert.equal(liveExpl.kind, 'live-retained');
  assert.equal(liveExpl.heading, 'Blocked at monitor');
  assert.equal(liveExpl.badge, 'Slot retained (macpro-mmt-2)');
  assert.equal(liveExpl.stoppedStepName, 'monitor');
  assert.match(liveExpl.nextStep, /Worker recovery/);
  assert.match(liveExpl.nextStep, /replay the stopped step/i);
  assert.match(liveExpl.nextStep, /cancel\/archive/i);
});

test('deriveBlockedRunExplanation handles reconciling, worker-left-running, and comparison uncertain-delivery holds', () => {
  // Producer path 1: orchestrator sets status: 'reconciling' with promptDeliveryUncertain.
  const reconcilingUncertain = makeRun({
    status: 'reconciling',
    lane: 'production',
    slotId: 'macpro-mmt-4',
    error:
      'Prompt delivery timed out.\n\nThe runner and claimed slot were preserved because the prompt may already be executing.',
    steps: [
      { name: 'find-slot', status: 'done' },
      {
        name: 'dispatch',
        status: 'failed',
        detail: 'Prompt delivery timed out.',
        outputs: { promptDeliveryUncertain: true },
      },
      { name: 'monitor', status: 'skipped' },
    ],
  });
  assert.equal(isBlockedRunCalloutEligible(reconcilingUncertain), true);
  const reconcilingExpl = deriveBlockedRunExplanation(reconcilingUncertain, 0);
  assert.ok(reconcilingExpl);
  assert.equal(reconcilingExpl.kind, 'uncertain-delivery');
  assert.equal(reconcilingExpl.heading, 'Reconciling · worker state uncertain');
  assert.equal(reconcilingExpl.badge, 'Slot held (macpro-mmt-4)');
  assert.match(reconcilingExpl.nextStep, /archiving is disabled/i);
  assert.match(reconcilingExpl.nextStep, /terminal or runner session/i);

  // Ordinary reconciling run without uncertain marker or worker-left-running card gets no callout.
  assert.equal(
    isBlockedRunCalloutEligible(
      makeRun({
        status: 'reconciling',
        steps: [{ name: 'monitor', status: 'running' }],
      }),
    ),
    false,
  );

  // Producer path 2: restart recovery writes blocked + uncertainty marker + engine_worker_left_running.
  const blockedWorkerLeftRunning = makeRun({
    status: 'blocked',
    lane: 'production',
    slotId: 'macpro-mmt-5',
    error: 'Dispatch timed out while agent remained active.',
    steps: [
      { name: 'find-slot', status: 'done' },
      {
        name: 'dispatch',
        status: 'failed',
        detail: 'Dispatch timed out while agent remained active.',
        outputs: { promptDeliveryUncertain: true },
      },
      { name: 'monitor', status: 'skipped' },
    ],
    decisions: [
      {
        id: 'dec-wlr',
        type: 'engine_worker_left_running',
        title: 'TSA-1789 — worker left running after dispatch error',
        description: 'Still running: primary.',
        createdAt: '2026-12-18T10:22:00.000Z',
        actions: [
          { id: 'replay-step', label: 'Replay step', style: 'primary' },
          { id: 'cancel-run', label: 'Cancel run', style: 'danger' },
        ],
      },
    ],
  });
  const wlrExpl = deriveBlockedRunExplanation(blockedWorkerLeftRunning, 0);
  assert.ok(wlrExpl);
  assert.equal(wlrExpl.kind, 'uncertain-delivery');
  assert.equal(wlrExpl.heading, 'Blocked · worker may still be running');
  assert.match(wlrExpl.nextStep, /worker-left-running decision/i);
  assert.match(wlrExpl.nextStep, /archiving is disabled/i);

  // Comparison / artifact-only run with uncertain delivery must hit uncertain-delivery, NOT artifact-only.
  const comparisonUncertain = makeRun({
    status: 'blocked',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    slotId: 'macpro-mmt-6',
    error: 'Native delivery timed out.',
    steps: [
      { name: 'find-slot', status: 'done' },
      {
        name: 'dispatch',
        status: 'failed',
        detail: 'Native delivery timed out.',
        outputs: { nativeWorkerOperationUncertain: 'delivery' },
      },
      { name: 'monitor', status: 'skipped' },
    ],
  });
  const compUncertainExpl = deriveBlockedRunExplanation(comparisonUncertain, 0);
  assert.ok(compUncertainExpl);
  assert.equal(compUncertainExpl.kind, 'uncertain-delivery');
  assert.match(compUncertainExpl.nextStep, /archiving is disabled/i);
  assert.doesNotMatch(compUncertainExpl.nextStep, /archive this run as blocked/i);

  // Non-reconciliation pending decision still maps to open-decision.
  const openDecision = makeRun({
    lane: 'production',
    error: undefined,
    decisions: [
      {
        id: 'dec-1',
        type: 'ci_failure',
        title: 'CI checks failed on branch',
        description: '',
        createdAt: '2026-12-18T10:22:00.000Z',
        actions: [{ id: 'retry', label: 'Retry', style: 'primary' }],
      },
    ],
  });
  const decisionExpl = deriveBlockedRunExplanation(openDecision, 0);
  assert.ok(decisionExpl);
  assert.equal(decisionExpl.kind, 'open-decision');
  assert.equal(decisionExpl.reason, 'CI checks failed on branch');

  // Open human gate and active runs return null.
  const openHumanGate = makeRun({
    decisions: [
      {
        id: 'gate-1',
        type: 'engine_human_gate',
        title: 'Ready to publish',
        description: '',
        createdAt: '2026-12-18T10:22:00.000Z',
        actions: [],
      },
    ],
  });
  assert.equal(isBlockedRunCalloutEligible(openHumanGate), false);
  assert.equal(deriveBlockedRunExplanation(openHumanGate, 0), null);
  assert.equal(deriveBlockedRunExplanation(makeRun({ status: 'monitoring' }), 0), null);
});

test('renderBlockedRunCallout, evidence card meta, and styles align warning severity without duplicating error text', () => {
  const blockedRun = makeRun({
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    error: 'Missing prerequisite: target build unavailable.',
    output: {
      workerFinished: true,
      capturedAt: '2026-12-18T10:25:00.000Z',
      manifestDigest: 'sha-1',
      reportPath: 'artifacts/report.md',
      artifactManifest: [{ path: 'artifacts/report.md', purpose: 'report' }],
    },
  });

  const calloutHtml = litText(renderBlockedRunCallout(blockedRun, 1));
  assert.match(calloutHtml, /data-testid="run-blocked-callout"/);
  assert.match(calloutHtml, /data-blocked-kind="?artifact-only"?/);
  assert.match(calloutHtml, /data-severity="?warn"?/);
  assert.match(calloutHtml, /Why it stopped/);
  assert.match(calloutHtml, /Missing prerequisite: target build unavailable\./);
  assert.match(calloutHtml, /Next step/);
  assert.match(calloutHtml, /Review the retained findings and coverage gaps/);

  // Results card aligns warning severity while avoiding a second copy of run.error.
  assert.deepEqual(runEvidenceCardMeta(blockedRun), {
    className: 'evidence-card evidence-card-blocked',
    severity: 'warn',
  });
  assert.equal(litText(renderEvidenceErrorNotice(blockedRun)), '');

  // Failed non-blocked run keeps default card class and still surfaces run.error in results notice.
  const failedRun = makeRun({ status: 'failed', error: 'Build script exited with code 1' });
  assert.deepEqual(runEvidenceCardMeta(failedRun), {
    className: 'evidence-card',
    severity: 'default',
  });
  assert.match(litText(renderEvidenceErrorNotice(failedRun)), /Build script exited with code 1/);

  // Status badges must never shrink or wrap-clip in either Run Detail or Run List.
  assert.match(runDetailStyles.cssText, /\.status-badge\s*\{[^}]*flex-shrink:\s*0/s);
  assert.match(runDetailStyles.cssText, /\.status-badge\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(runDetailStyles.cssText, /\.header\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.doesNotMatch(runDetailStyles.cssText, /min-width:\s*6ch/);
  assert.match(runStatusBadgeStyles.cssText, /flex-shrink:\s*0/);
  assert.match(runStatusBadgeStyles.cssText, /white-space:\s*nowrap/);
  assert.match(runBlockedCalloutStyles.cssText, /\.evidence-card\.evidence-card-blocked/);
  assert.match(runBlockedCalloutStyles.cssText, new RegExp(colors.statusWarn, 'i'));
});
