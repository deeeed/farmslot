import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  deriveCurrentStepSummary,
  deriveOrchestratorStageActions,
  deriveTimelineGateBanner,
  summarizeTimelineEvidencePreview,
} from './slot-timeline-model';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-42',
    familyId: 'fam-1',
    project: 'companion-demo',
    flowType: 'feature',
    ticketOrPr: 'PR #128',
    status: 'monitoring',
    slotId: 'macwork-ff-1',
    branch: 'feat/orchestrator',
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:15:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'running', detail: 'Running integration checks' },
      { name: 'human-gate', status: 'pending' },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.2-codex', runner: 'codex' },
    ...overrides,
  } as Run;
}

test('deriveOrchestratorStageActions prioritizes Review Gate when blocked on a human gate', () => {
  const actions = deriveOrchestratorStageActions(
    {
      blockedAlert: {
        tone: 'warn',
        reason: 'Ready to publish PR #128',
        decisionId: 'dec-1',
        decisionKind: 'ready',
        actionLabel: 'Review →',
      },
      hasEvidence: true,
      evidenceCount: 4,
      availableModes: { native: true, terminal: true },
    },
    makeRun({ status: 'human-gating' }),
  );

  assert.deepEqual(
    actions.map((a) => ({
      id: a.id,
      label: a.label,
      emphasis: a.emphasis,
      tone: a.tone,
      talkTarget: a.talkTarget,
    })),
    [
      {
        id: 'review-gate',
        label: 'Review Gate →',
        emphasis: 'primary',
        tone: 'warn',
        talkTarget: undefined,
      },
      {
        id: 'talk-agent',
        label: 'Talk to Agent',
        emphasis: 'secondary',
        tone: 'neutral',
        talkTarget: 'native',
      },
      {
        id: 'review-evidence',
        label: 'Evidence (4)',
        emphasis: 'secondary',
        tone: 'neutral',
        talkTarget: undefined,
      },
    ],
  );
});

test('deriveOrchestratorStageActions prioritizes Review Evidence and Diff when evidence is ready', () => {
  const actions = deriveOrchestratorStageActions(
    {
      blockedAlert: null,
      hasEvidence: true,
      evidenceCount: 3,
      availableModes: { native: false, terminal: true },
    },
    makeRun(),
  );

  assert.deepEqual(
    actions.map((a) => ({
      id: a.id,
      label: a.label,
      emphasis: a.emphasis,
      talkTarget: a.talkTarget,
    })),
    [
      {
        id: 'review-evidence',
        label: 'Review Evidence (3)',
        emphasis: 'primary',
        talkTarget: undefined,
      },
      {
        id: 'review-diff',
        label: 'Review Diff',
        emphasis: 'secondary',
        talkTarget: undefined,
      },
      {
        id: 'talk-agent',
        label: 'Talk to Agent',
        emphasis: 'secondary',
        talkTarget: 'terminal',
      },
    ],
  );
});

test('deriveOrchestratorStageActions leads with Talk to Agent and Diff while running autonomously', () => {
  const actions = deriveOrchestratorStageActions(
    {
      blockedAlert: null,
      hasEvidence: false,
      evidenceCount: 0,
      availableModes: { native: true, terminal: true },
    },
    makeRun(),
  );

  assert.deepEqual(
    actions.map((a) => ({ id: a.id, label: a.label, emphasis: a.emphasis })),
    [
      { id: 'talk-agent', label: 'Talk to Agent', emphasis: 'primary' },
      { id: 'review-diff', label: 'Diff', emphasis: 'secondary' },
    ],
  );
});

test('deriveCurrentStepSummary picks running/blocked step and formats detail', () => {
  const running = deriveCurrentStepSummary(makeRun());
  assert.deepEqual(running, {
    stepName: 'Working',
    status: 'running',
    detail: 'Running integration checks',
  });

  const blocked = deriveCurrentStepSummary(
    makeRun({
      status: 'blocked',
      steps: [
        { name: 'prepare', status: 'done' },
        { name: 'human-gate', status: 'running', detail: 'Waiting for approval' },
      ],
    }),
  );
  assert.equal(blocked?.stepName, 'human gate');
  assert.equal(blocked?.status, 'blocked');
  assert.equal(blocked?.detail, 'Waiting for approval');
});

test('summarizeTimelineEvidencePreview counts visual comparisons and unassigned screenshots cleanly', () => {
  const empty = summarizeTimelineEvidencePreview({
    visualPairCount: 0,
    evidenceCount: 0,
    hasEvidence: false,
  });
  assert.equal(empty, null);

  const mockEvidenceModel = {
    comparisons: [{ before: { path: 'a.png' }, after: { path: 'b.png' } }],
    unassigned: [{ path: 'c.png' }],
  };

  const preview = summarizeTimelineEvidencePreview(
    { visualPairCount: 1, evidenceCount: 2, hasEvidence: true },
    mockEvidenceModel,
  );
  assert.deepEqual(preview, {
    visualCount: 2,
    label: '2 visual items ready · Tap to review →',
  });
});

test('deriveTimelineGateBanner surfaces blocked alerts and resolved gate decisions', () => {
  const blocked = deriveTimelineGateBanner(
    {
      blockedAlert: {
        tone: 'warn',
        reason: 'Review visual evidence before publishing',
        decisionId: 'dec-1',
        decisionKind: 'ready',
        actionLabel: 'Review →',
      },
    },
    makeRun(),
  );
  assert.equal(blocked?.statusLabel, 'Action needed');
  assert.equal(blocked?.actionLabel, 'Review →');

  const resolvedRun = makeRun({
    decisions: [
      {
        id: 'dec-resolved',
        type: 'engine_human_gate',
        title: 'Ready workspace',
        description: 'Approved by lead.',
        createdAt: '2026-12-03T08:05:00.000Z',
        resolvedAt: '2026-12-03T08:10:00.000Z',
        actions: [],
        payload: {
          kind: 'ready',
          prNumber: 128,
          repo: 'org/repo',
          branch: 'feat/orchestrator',
          workerReport: 'Checks green.',
          diffStat: { files: 2, additions: 40, deletions: 5 },
        },
      },
    ],
  });
  const resolved = deriveTimelineGateBanner({ blockedAlert: null }, resolvedRun);
  assert.equal(resolved?.statusLabel, 'Gate resolved');
  assert.equal(resolved?.tone, 'ok');
  assert.equal(resolved?.actionLabel, 'Inspect →');
});

const model = {
  blockedAlert: null,
  hasEvidence: true,
  evidenceCount: 3,
  visualPairCount: 1,
  availableModes: { native: true, terminal: true },
};

/** A run whose publication gate was resolved with `resolvedAction`. */
function gatedRun(resolvedAction: string, overrides: Partial<Run> = {}): Run {
  return makeRun({
    flowType: 'dev',
    decisions: [
      {
        id: 'gate',
        type: 'engine_human_gate',
        title: 'Ready to publish',
        description: '',
        createdAt: '2026-12-03T08:05:00.000Z',
        resolvedAt: '2026-12-03T08:10:00.000Z',
        resolvedAction,
        actions: [],
        payload: {
          kind: 'ready',
          prNumber: null,
          repo: 'org/repo',
          branch: 'feat/orchestrator',
          workerReport: 'artifacts/acceptance-status.json',
          diffStat: { files: 2, additions: 40, deletions: 5 },
          publicationStatus: 'pending_publish',
        },
      },
    ],
    ...overrides,
  });
}

const PUBLISHED: [string, Partial<Run>][] = [
  ['prNumber', { prNumber: 77 }],
  [
    'prPublications',
    {
      prPublications: [
        {
          pr: { host: 'github.com', repo: 'org/repo', number: 77 },
          publishedAt: '2026-12-03T08:12:00.000Z',
        },
      ],
    },
  ],
  ['links', { links: [{ label: 'PR', url: 'https://github.com/org/repo/pull/77' }] }],
];

for (const [source, fields] of PUBLISHED)
  test(`a PR published per ${source} leads the actions and names the resolved gate`, () => {
    const run = gatedRun('approve-publish', fields);
    const [first, ...others] = deriveOrchestratorStageActions(model, run);
    assert.deepEqual(
      [first.id, first.label, first.emphasis, first.url],
      ['open-pr', 'Open PR #77', 'primary', 'https://github.com/org/repo/pull/77'],
    );
    assert.ok(others.every(({ emphasis }) => emphasis === 'secondary'));
    const banner = deriveTimelineGateBanner(model, run);
    assert.equal(banner?.title, 'Published PR #77');
    assert.equal(banner?.summary, 'Approved for publishing');
    assert.equal(summarizeTimelineEvidencePreview(model, null, run), null);
  });

test('a resolved gate without a PR yet says its resolution, never an artifact path', () => {
  const run = gatedRun('approve-publish');
  const banner = deriveTimelineGateBanner(model, run);
  assert.equal(banner?.title, 'Approved for publishing');
  assert.doesNotMatch(JSON.stringify(banner), /artifacts\//);
  assert.equal(summarizeTimelineEvidencePreview(model, null, run), null, 'already decided on');
  assert.ok(deriveOrchestratorStageActions(model, run).every(({ id }) => id !== 'open-pr'));
  assert.equal(
    deriveTimelineGateBanner(model, gatedRun('request-changes'))?.title,
    'Request changes',
  );
});

for (const flowType of ['pr-complete', 'qa'] as const)
  test(`a ${flowType} run that started from a PR links it without calling it published`, () => {
    const run = makeRun({
      flowType,
      prNumber: 77,
      links: [{ label: 'PR', url: 'https://github.com/org/repo/pull/77' }],
    });
    const actions = deriveOrchestratorStageActions(model, run);
    assert.equal(actions[0].id, 'review-evidence');
    assert.equal(actions.find(({ id }) => id === 'open-pr')?.emphasis, 'secondary');
    assert.ok(
      summarizeTimelineEvidencePreview(model, null, run),
      'its evidence is still to review',
    );
  });
