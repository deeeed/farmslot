import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run, RunStep } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { litText } from '../../testing/lit-text.js';

import {
  renderBlockedRunCallout,
  runBlockedCalloutStyles,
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

test('deriveBlockedRunExplanation distinguishes artifact-only comparison runs from live retained runs', () => {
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

  const comparisonNoEvidence = makeRun({
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    error: 'Failed before capturing artifacts.',
  });
  const noEvidenceExpl = deriveBlockedRunExplanation(comparisonNoEvidence, 0);
  assert.ok(noEvidenceExpl);
  assert.equal(noEvidenceExpl.kind, 'artifact-only');
  assert.equal(noEvidenceExpl.heading, 'Blocked comparison run');
  assert.equal(noEvidenceExpl.hasRetainedEvidence, false);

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

  const uncertainDelivery = makeRun({
    lane: 'production',
    slotId: 'macpro-mmt-4',
    error: 'Prompt delivery timed out.',
    steps: [
      { name: 'find-slot', status: 'done' },
      {
        name: 'dispatch',
        status: 'failed',
        detail: 'Prompt delivery timed out.',
        outputs: { promptDeliveryUncertain: true },
      },
      { name: 'monitor', status: 'pending' },
    ],
  });
  const uncertainExpl = deriveBlockedRunExplanation(uncertainDelivery, 0);
  assert.ok(uncertainExpl);
  assert.equal(uncertainExpl.kind, 'uncertain-delivery');
  assert.equal(uncertainExpl.badge, 'Slot held (macpro-mmt-4)');
  assert.match(uncertainExpl.nextStep, /terminal or runner session/i);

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

test('renderBlockedRunCallout and styles align warning severity and prevent badge clipping', () => {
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

  const html = litText(renderBlockedRunCallout(blockedRun, 1));
  assert.match(html, /data-testid="run-blocked-callout"/);
  assert.match(html, /data-blocked-kind="?artifact-only"?/);
  assert.match(html, /data-severity="?warn"?/);
  assert.match(html, /Why it stopped/);
  assert.match(html, /Missing prerequisite: target build unavailable\./);
  assert.match(html, /Next step/);
  assert.match(html, /Review the retained findings and coverage gaps/);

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
