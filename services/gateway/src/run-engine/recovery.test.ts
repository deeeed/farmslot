import assert from 'node:assert/strict';
import test from 'node:test';

import { FLOW_STEPS, type Run, type RunStep, type SubStepRecord } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import {
  hasPendingPublicationReviewContinuation,
  hasRecoverablePublicationReviewer,
  isPublicationReviewRecoveryHeld,
  prepareSubstepsShowCompletion,
  reconcileOrphanedSlots,
  recoverActiveRuns,
  recoveryHealthIsReady,
  type RunRecoveryCollaborators,
  STALE_RELEASE_RECLAIM_MS,
  startOrphanReconciler,
} from './recovery.js';

test('truthful pending-gate states retain publication review recovery ownership', () => {
  for (const status of [
    'fixing',
    'review-failed',
    'reconciling',
    'reviewing',
    'monitoring',
  ] as const) {
    const run = minimalActiveRun({ status, decisions: [humanGateDecision('held-review')] });
    assert.equal(isPublicationReviewRecoveryHeld(run), true, status);
    assert.equal(isPublicationReviewRecoveryHeld({ ...run, status: 'done' }), false);
  }
});

test('a consumed publication review request retains recovery ownership while HUMAN_GATE runs', () => {
  const run = minimalActiveRun({
    status: 'reviewing',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [
      {
        ...humanGateDecision('consumed'),
        resolvedAt: '2026-10-24T05:30:00Z',
        resolvedAction: 'request-review',
      },
    ],
  });
  assert.equal(isPublicationReviewRecoveryHeld(run), true);
  assert.equal(
    isPublicationReviewRecoveryHeld({ ...run, steps: [{ name: 'review', status: 'running' }] }),
    false,
  );
  assert.equal(isPublicationReviewRecoveryHeld({ ...run, status: 'done' }), false);
});

test('recoveryHealthIsReady requires configured ready indicator to match', () => {
  assert.equal(recoveryHealthIsReady({ exitCode: 0, stdout: 'OK\n' }, 'OK'), true);
  assert.equal(recoveryHealthIsReady({ exitCode: 0, stdout: 'MANIFEST_ONLY\n' }, 'OK'), false);
  assert.equal(recoveryHealthIsReady({ exitCode: 0, stdout: '' }, 'OK'), false);
  assert.equal(recoveryHealthIsReady({ exitCode: 1, stdout: 'OK\n' }, 'OK'), false);
});

test('hasRecoverablePublicationReviewer ignores an already-ingested completed context', () => {
  const context = {
    id: 'rev7-codex',
    role: 'review' as const,
    label: 'Reviewer',
    status: 'complete' as const,
    slotId: 'macwork-ff-2',
    runId: 'run-1',
    artifactScope: 'review-7',
  };
  const run = minimalActiveRun({
    agentContexts: [context],
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-7',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-7',
            source: 'human-gate',
            loopNumber: 7,
            verdict: 'pass',
            unresolvedCount: 0,
          },
        ],
      },
    },
  });

  assert.equal(hasRecoverablePublicationReviewer(run), false);
  assert.equal(
    hasRecoverablePublicationReviewer({
      ...run,
      engineState: { publishGate: { reviews: [] } },
    }),
    true,
  );

  assert.equal(
    hasRecoverablePublicationReviewer({
      ...run,
      agentContexts: [{ ...context, status: 'failed' }],
      engineState: {
        publishGate: {
          reviews: [
            {
              ...run.engineState!.publishGate!.reviews![0]!,
              verdict: 'failed',
              unresolvedCount: 0,
              feedbackSent: false,
            },
          ],
        },
      },
    }),
    false,
  );

  assert.equal(
    hasRecoverablePublicationReviewer({
      ...run,
      agentContexts: [{ ...context, status: 'failed' }],
      engineState: {
        publishGate: {
          reviews: [
            {
              ...run.engineState!.publishGate!.reviews![0]!,
              verdict: 'failed',
              unresolvedCount: 0,
              feedbackSent: false,
              recoveryContinuationPending: true,
            },
          ],
        },
      },
    }),
    true,
    'a delivery-failed reviewer remains watched for a later manual submit',
  );
});

test('a failed scopeless reviewer cannot hold a gate after a passing pipeline review', () => {
  const run = minimalActiveRun({
    status: 'reconciling',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('settled-review')],
    agentContexts: [
      {
        id: 'rev-codex',
        role: 'review',
        label: 'Reviewer',
        status: 'failed',
        slotId: 'slot-1',
        runId: 'run-1',
        artifactScope: null,
      },
      {
        id: 'rev-claude',
        role: 'review',
        label: 'Reviewer',
        status: 'complete',
        slotId: 'slot-1',
        runId: 'run-1',
        artifactScope: null,
      },
    ],
    engineState: {
      publishGate: {
        reviews: [
          {
            id: 'pipeline-review-settled',
            source: 'pipeline',
            mode: 'cold',
            loopNumber: 1,
            verdict: 'pass',
            unresolvedCount: 0,
            reviewedHeadSha: 'fixture-head',
          },
        ],
      },
    },
  });

  assert.equal(hasRecoverablePublicationReviewer(run), false);
  assert.equal(
    hasRecoverablePublicationReviewer({ ...run, engineState: { publishGate: { reviews: [] } } }),
    false,
    'a failed scopeless context cannot identify a delivery-failure placeholder',
  );
  for (const status of ['working', 'launching'] as const) {
    assert.equal(
      hasRecoverablePublicationReviewer({
        ...run,
        agentContexts: [{ ...run.agentContexts![0]!, status }],
      }),
      true,
      `a scopeless ${status} reviewer still needs recovery`,
    );
  }
});

test('hasPendingPublicationReviewContinuation requires the explicit recovery marker', () => {
  const run = minimalActiveRun({
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-1',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-1',
            source: 'human-gate',
            loopNumber: 1,
            verdict: 'issues',
            unresolvedCount: 1,
            issues: [{ file: 'src/example.ts', description: 'Fix this issue' }],
            recoveryContinuationPending: true,
          },
        ],
      },
    },
  });
  assert.equal(hasPendingPublicationReviewContinuation(run), true);
  run.engineState!.publishGate!.reviews![0]!.recoveryContinuationPending = false;
  assert.equal(hasPendingPublicationReviewContinuation(run), false);
});

test('a later passing review supersedes an older pending continuation', () => {
  const run = minimalActiveRun({
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-3',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-3',
            source: 'human-gate',
            loopNumber: 3,
            verdict: 'issues',
            unresolvedCount: 1,
            issues: [{ file: 'src/example.ts', description: 'Fix this issue' }],
            recoveryContinuationPending: true,
          },
          {
            reviewerSessionId: 'fixture-session-' + 'review-4',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-4',
            source: 'human-gate',
            loopNumber: 4,
            verdict: 'pass',
            unresolvedCount: 0,
          },
        ],
      },
    },
  });

  assert.equal(hasPendingPublicationReviewContinuation(run), false);
  assert.equal(
    hasRecoverablePublicationReviewer({
      ...run,
      agentContexts: [
        {
          id: 'rev-old',
          role: 'review',
          label: 'Reviewer',
          status: 'complete',
          slotId: 'slot-1',
          runId: run.id,
          artifactScope: 'review-3',
        },
      ],
    }),
    false,
  );
});

test('recoverActiveRuns re-presents a blocked gate after its completed review was ingested', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-INGESTED-REVIEW',
    familyRootTicketOrPr: 'RECOVERY-INGESTED-REVIEW',
    taskFile: '/tmp/farmslot-recovery-ingested-review/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Review publish package',
        description: 'Review publish package',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        createdAt: '2026-06-30T14:20:00.000Z',
      },
    ],
    agentContexts: [
      {
        id: 'rev7-codex',
        role: 'review',
        label: 'Reviewer',
        status: 'complete',
        slotId: 'macwork-ff-2',
        runId: 'run-1',
        artifactScope: 'review-7',
      },
    ],
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-7',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-7',
            source: 'human-gate',
            loopNumber: 7,
            verdict: 'pass',
            unresolvedCount: 0,
          },
        ],
      },
    },
  });
  let rearmed = false;
  let broadcasted = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    getRun: () => run,
    reconcileRunAgentRuntime: async () => {},
    rearmPublicationReviewRecovery: () => {
      rearmed = true;
      return () => {};
    },
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: () => {
      broadcasted = true;
    },
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.equal(rearmed, false);
  assert.equal(broadcasted, true);
});

test('a recovered review gate names the capture its refreshed manifest came from', async () => {
  const stale = { bundleDigest: 'stale-digest', taskKey: 'task' };
  const fresh = { bundleDigest: 'fresh-digest', taskKey: 'task' };
  const freshManifest = [{ path: 'artifacts/result.png', purpose: 'screenshot' as const }];
  const run = minimalActiveRun({
    flowType: 'review-pr',
    status: 'human-gating',
    ticketOrPr: 'RECOVERY-REVIEW-BUNDLE',
    familyRootTicketOrPr: 'RECOVERY-REVIEW-BUNDLE',
    taskFile: '/tmp/recovery-review-bundle/TASK.md',
    steps: [{ name: 'human-gate', status: 'running' }],
    artifactBundle: stale as Run['artifactBundle'],
    decisions: [
      {
        id: 'posting',
        type: 'engine_review_posting',
        title: 'Post',
        description: '',
        actions: [],
        createdAt: '2026-10-27T00:00:00Z',
        payload: {
          kind: 'review',
          prNumber: null,
          repo: null,
          recommendation: 'COMMENT',
          reviewMd: 'Before restart',
          lineComments: [],
          artifactManifest: [{ path: 'artifacts/old.png', purpose: 'screenshot' }],
          artifactBundle: stale as Run['artifactBundle'],
        },
      },
    ],
  });
  let current = run;
  const updates: Array<Partial<Run>> = [];
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' }],
    }),
    getRun: () => current,
    // A fresh capture after the restart retains a new bundle.
    copyWorkerArtifacts: async () => {
      current = { ...current, artifactBundle: fresh as Run['artifactBundle'] };
    },
    readReviewArtifacts: async () => ({
      hasReview: true,
      recommendation: 'COMMENT',
      reviewMd: 'After restart',
      lineComments: [],
    }),
    loadProjectVarsOrNull: async () => null,
    retainedRunArtifactManifest: async (retained: Run) => {
      assert.deepEqual(retained.artifactBundle, fresh);
      return freshManifest;
    },
    readTaskArtifactText: async () => undefined,
    reconcileRunAgentRuntime: async () => {},
    updateRun: (_runId: string, fields: Partial<Run>) => updates.push(fields),
    updateRunStep: () => {},
    broadcast: () => {},
    quarantineLeakedRun: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  const recovered = updates.flatMap((fields) => fields.decisions ?? []).at(-1);
  const payload = recovered?.payload as import('@farmslot/protocol').ReviewGatePayload;
  assert.equal(payload.reviewMd, 'After restart');
  assert.deepEqual(payload.artifactManifest, freshManifest);
  assert.deepEqual(payload.artifactBundle, fresh);
});

function minimalActiveRun(overrides: Partial<Run> = {}): Run {
  return {
    id: '5dd53883-bb8f-4f24-a20e-a20ab2856974',
    familyId: '5dd53883-bb8f-4f24-a20e-a20ab2856974',
    parentRunId: null,
    familyRootTicketOrPr: 'PUBLISH-DRIFT-19F18DBCB68',
    lane: 'production',
    variant: null,
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'writing-task',
    project: 'farmslot-farm',
    ticketOrPr: 'PUBLISH-DRIFT-19F18DBCB68',
    slotId: 'macwork-ff-2',
    branch: null,
    taskFile: '/var/folders/xx/farmslot-package-drift-AbCdEf/task.md',
    steps: [{ name: 'write-task', status: 'running' }],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: null,
      runner: null,
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: '2026-06-30T14:08:05.000Z',
    updatedAt: '2026-06-30T14:25:00.000Z',
    ...overrides,
  };
}

test('startup leaves failed completion ownership untouched with or without a fleet slot', async () => {
  for (const slotId of ['retained-slot', null]) {
    const run = minimalActiveRun({
      status: 'failed',
      slotId,
      steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
    });
    const before = structuredClone(run);
    const calls: string[] = [];
    const unexpected = async () => {
      calls.push('recovery effect');
    };
    await recoverActiveRuns({
      listRuns: () => ({ runs: [run] }),
      loadFleetStatus: async () => ({ slots: [] }),
      reconcileRunAgentRuntime: unexpected,
      startRun: unexpected,
      resetSlot: unexpected,
      updateRun: unexpected,
      updateRunStep: unexpected,
      quarantineLeakedRun: unexpected,
    } as unknown as RunRecoveryCollaborators);
    assert.deepEqual(calls, [], 'no reconciliation, startup, status rewrite or teardown');
    assert.deepEqual(run, before);
  }
});

test('restart restores a failed PR health overlay for a blocked inline CI fix', async () => {
  const run = minimalActiveRun({
    status: 'blocked',
    ticketOrPr: 'CI-OVERLAY-RESTART',
    familyRootTicketOrPr: 'CI-OVERLAY-RESTART',
    taskFile: '/tmp/ci-overlay-restart/TASK.md',
    prNumber: 123,
    steps: [{ name: 'ci-watch', status: 'running' }],
    decisions: [
      {
        id: 'blocked-inline-fix',
        type: 'ci_inline_fix_blocked',
        title: 'CI fix blocked',
        description: 'Fix did not advance HEAD',
        actions: [{ id: 'abort', label: 'Abort', style: 'danger' }],
        createdAt: new Date().toISOString(),
      },
    ],
  });
  const overlays: Array<{ ciFailed: number }> = [];
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' }],
    }),
    getRun: () => run,
    reconcileRunAgentRuntime: async () => {},
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: () => {},
    setPrHealthOverlay: (_slot: string, overlay: { ciFailed: number }) => overlays.push(overlay),
    quarantineLeakedRun: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);
  assert.equal(overlays[0]?.ciFailed, 1);
});

test('recovery defers slot-bound runs when the whole fleet snapshot is empty', async () => {
  const run = minimalActiveRun({
    status: 'monitoring',
    slotId: 'slot-1',
    ticketOrPr: 'RECOVERY-EMPTY-FLEET',
    familyRootTicketOrPr: 'RECOVERY-EMPTY-FLEET',
    taskFile: '/tmp/recovery-empty-fleet/TASK.md',
  });
  const updates: Array<Partial<Run>> = [];
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({ slots: [] }),
    updateRun: (_runId: string, fields: Partial<Run>) => updates.push(fields),
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(updates, []);
});

test('empty-fleet deferral still quarantines leaked test runs', async () => {
  const realRun = minimalActiveRun({
    id: 'real-run',
    status: 'monitoring',
    slotId: 'slot-1',
    ticketOrPr: 'RECOVERY-EMPTY-FLEET',
    familyRootTicketOrPr: 'RECOVERY-EMPTY-FLEET',
    taskFile: '/tmp/recovery-empty-fleet/TASK.md',
  });
  const leakedRun = minimalActiveRun({ id: 'leaked-run' });
  const quarantined: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [realRun, leakedRun] }),
    loadFleetStatus: async () => ({ slots: [] }),
    quarantineLeakedRun: async (run: Run) => quarantined.push(run.id),
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(quarantined, ['leaked-run']);
});

test('empty fleet does not defer runs that have not selected a slot', async () => {
  const preSlotRun = minimalActiveRun({
    id: 'pre-slot-run',
    status: 'writing-task',
    slotId: null,
    ticketOrPr: 'RECOVERY-PRE-SLOT',
    familyRootTicketOrPr: 'RECOVERY-PRE-SLOT',
    taskFile: null,
  });
  const slotRun = minimalActiveRun({
    id: 'slot-run',
    status: 'monitoring',
    slotId: 'slot-1',
    ticketOrPr: 'RECOVERY-SLOT',
    familyRootTicketOrPr: 'RECOVERY-SLOT',
    taskFile: '/tmp/recovery-slot/TASK.md',
  });
  const started: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [preSlotRun, slotRun] }),
    loadFleetStatus: async () => ({ slots: [] }),
    updateRun: () => {},
    updateRunStep: () => {},
    startRun: async (runId: string) => started.push(runId),
    quarantineLeakedRun: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(started, ['pre-slot-run']);
});

test('recoverActiveRuns quarantines leaked gateway test runs before orchestration', async () => {
  let quarantined = false;
  const deps = {
    listRuns: () => ({ runs: [minimalActiveRun()] }),
    loadFleetStatus: async () => ({ slots: [] }),
    quarantineLeakedRun: async () => {
      quarantined = true;
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);
  assert.equal(quarantined, true);
});

test('recoverActiveRuns isolates tmux runtime reconciliation failures', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-1',
    familyRootTicketOrPr: 'RECOVERY-1',
    taskFile: '/tmp/farmslot-recovery-1/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Review publish package',
        description: 'Review publish package',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        createdAt: '2026-06-30T14:20:00.000Z',
      },
    ],
  });
  let reconciled = false;
  let broadcasted = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    reconcileRunAgentRuntime: async () => {
      reconciled = true;
      throw new Error('tmux probe failed');
    },
    updateRun: () => {},
    broadcast: () => {
      broadcasted = true;
    },
    updateRunStep: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.equal(reconciled, true);
  assert.equal(broadcasted, true, 'pending decision should still be re-presented');
});

test('recoverActiveRuns clears stale human-gate running detail while re-presenting decision', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-2',
    familyRootTicketOrPr: 'RECOVERY-2',
    taskFile: '/tmp/farmslot-recovery-2/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running', detail: 'Running dispatch cursor review' }],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Review publish package',
        description: 'Review publish package',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        createdAt: '2026-06-30T14:20:00.000Z',
      },
    ],
  });
  const stepUpdates: Array<Partial<RunStep>> = [];
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    updateRun: () => {},
    updateRunStep: (_id: string, stepName: string, fields: Partial<RunStep>) => {
      if (stepName === 'human-gate') stepUpdates.push(fields);
    },
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(stepUpdates, [{ detail: 'Waiting for operator decision' }]);
});

test('recoverActiveRuns keeps a worker-signal blocked run blocked after restart', async () => {
  // Shape of a run whose monitor observed `status: blocked`: the terminal
  // transition stamped completedAt, skipped the remaining steps, and the only
  // decision is the earlier handoff that the worker's own signal resolved.
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-BLOCKED-TERMINAL',
    familyRootTicketOrPr: 'RECOVERY-BLOCKED-TERMINAL',
    taskFile: '/tmp/farmslot-recovery-blocked-terminal/TASK.md',
    status: 'blocked',
    completedAt: '2026-09-19T00:18:17.349Z',
    error: 'Cannot reproduce',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'skipped' },
      { name: 'complete', status: 'skipped' },
    ],
    decisions: [
      {
        id: 'handoff-1',
        type: 'monitor_interactive_handoff',
        title: 'interactive handoff',
        description: 'interactive handoff',
        actions: [{ id: 'signal-written', label: 'Check SIGNAL.json & resume', style: 'primary' }],
        createdAt: '2026-09-18T08:50:10.167Z',
        resolvedAt: '2026-09-19T00:18:17.289Z',
        resolvedAction: 'signal-written',
      },
    ],
  });
  const updates: Array<Partial<Run>> = [];
  let started = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'ready', agent: 'idle' }],
    }),
    updateRun: (_id: string, fields: Partial<Run>) => updates.push(fields),
    updateRunStep: () => {},
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    reconstructStepOutputs: () => null,
    startRun: async () => {
      started = true;
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.equal(started, false, 'a terminal blocked run must not re-enter the engine');
  assert.equal(
    updates.some((fields) => 'status' in fields),
    false,
    'a terminal blocked run keeps its blocked status',
  );
});

test('recoverActiveRuns keeps an uncertain-prompt-delivery run held after restart across truthful states', async () => {
  for (const status of ['blocked', 'reconciling'] as const) {
    for (const marker of ['promptDeliveryUncertain', 'nativeWorkerOperationUncertain']) {
      // Shape left by PromptDeliveryUncertainError: dispatch failed, the rest
      // skipped, run blocked WITHOUT completedAt because the prompt may be running.
      const run = minimalActiveRun({
        ticketOrPr: 'RECOVERY-BLOCKED-UNCERTAIN',
        familyRootTicketOrPr: 'RECOVERY-BLOCKED-UNCERTAIN',
        taskFile: '/tmp/farmslot-recovery-blocked-uncertain/TASK.md',
        status,
        error: 'prompt delivery uncertain',
        steps: [
          { name: 'dispatch', status: 'failed', outputs: { [marker]: true } },
          { name: 'monitor', status: 'skipped' },
          { name: 'review', status: 'skipped' },
        ],
        decisions: [
          {
            id: 'handoff-0',
            type: 'monitor_interactive_handoff',
            title: 'interactive handoff',
            description: 'interactive handoff',
            actions: [
              { id: 'signal-written', label: 'Check SIGNAL.json & resume', style: 'primary' },
            ],
            createdAt: '2026-09-18T08:50:10.167Z',
            resolvedAt: '2026-09-18T09:00:00.000Z',
            resolvedAction: 'continue',
          },
        ],
      });
      const updates: Array<Partial<Run>> = [];
      let started = false;
      const deps = {
        listRuns: () => ({ runs: [run] }),
        loadFleetStatus: async () => ({
          slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
        }),
        updateRun: (_id: string, fields: Partial<Run>) => updates.push(fields),
        updateRunStep: () => {},
        broadcast: () => {},
        setPrHealthOverlay: () => {},
        quarantineLeakedRun: async () => {},
        reconstructStepOutputs: () => null,
        startRun: async () => {
          started = true;
        },
      } as unknown as RunRecoveryCollaborators;

      await recoverActiveRuns(deps);

      assert.equal(started, false, 'an uncertain-delivery run must not re-enter the engine');
      assert.equal(
        updates.some((fields) => 'status' in fields),
        false,
        'an uncertain-delivery run keeps its waiting status',
      );
    }
  }
});

test('recoverActiveRuns re-arms handoff auto-recovery for a blocked interactive handoff', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-3',
    familyRootTicketOrPr: 'RECOVERY-3',
    taskFile: '/tmp/farmslot-recovery-3/TASK.md',
    status: 'blocked',
    steps: [{ name: 'monitor', status: 'running' }],
    decisions: [
      {
        id: 'decision-handoff',
        type: 'monitor_interactive_handoff',
        title: 'Interactive handoff',
        description: 'Waiting for SIGNAL.json',
        actions: [{ id: 'signal-written', label: 'Check SIGNAL.json & resume', style: 'primary' }],
        createdAt: '2026-06-30T14:20:00.000Z',
      },
    ],
  });
  const rearmedRunIds: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    rearmHandoffAutoRecovery: (r: Run) => {
      rearmedRunIds.push(r.id);
      return () => {};
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(rearmedRunIds, [run.id]);
});

test('recoverActiveRuns does not re-arm handoff auto-recovery for non-handoff decisions', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-4',
    familyRootTicketOrPr: 'RECOVERY-4',
    taskFile: '/tmp/farmslot-recovery-4/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Review publish package',
        description: 'Review publish package',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        createdAt: '2026-06-30T14:20:00.000Z',
      },
    ],
  });
  let rearmed = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    rearmHandoffAutoRecovery: () => {
      rearmed = true;
      return () => {};
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.equal(rearmed, false);
});

function humanGateDecision(id: string): Run['decisions'][number] {
  return {
    id,
    type: 'engine_human_gate',
    title: 'Review publish package',
    description: 'Review publish package',
    actions: [{ id: 'approve-publish', label: 'Approve Publish', style: 'primary' }],
    createdAt: '2026-07-18T10:00:00.000Z',
  };
}

function withRecoverableReviewer(run: Run): Run {
  return {
    ...run,
    agentContexts: [
      {
        id: 'rev3-claude',
        role: 'review',
        label: 'rev3-claude',
        status: 'working',
        slotId: run.slotId!,
        runId: run.id,
        taskFile: 'temp/tasks/fix/recovery/REVIEW.rev3-claude.md',
        signalFile: 'temp/tasks/fix/recovery/REVIEW.rev3-claude-SIGNAL.json',
        runner: 'claude',
        model: 'opus',
        attemptStartedAt: '2026-07-18T10:01:00.000Z',
      },
    ],
  };
}

function publicationReviewRecoveryDeps(
  run: Run,
  options: {
    recovered?: string[];
    terminalErrors?: Array<{ contextId: string; message: string }>;
    replayError?: Error;
  } = {},
): {
  deps: RunRecoveryCollaborators;
  calls: {
    broadcasted: number;
    rearmed: Array<{ runId: string; replayPending: boolean }>;
    reconciled: number;
    replayed: string[];
    updates: Array<Partial<Run>>;
  };
} {
  const calls = {
    broadcasted: 0,
    rearmed: [] as Array<{ runId: string; replayPending: boolean }>,
    reconciled: 0,
    replayed: [] as string[],
    updates: [] as Array<Partial<Run>>,
  };
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    getRun: () => run,
    updateRun: (_runId: string, fields: Partial<Run>) => {
      calls.updates.push(fields);
    },
    updateRunStep: () => {},
    broadcast: () => {
      calls.broadcasted++;
    },
    quarantineLeakedRun: async () => {},
    reconcileRunAgentRuntime: async () => {
      calls.reconciled++;
    },
    rearmPublicationReviewRecovery: (
      candidate: Run,
      rearmOptions?: { replayPending?: boolean },
    ) => {
      calls.rearmed.push({
        runId: candidate.id,
        replayPending: rearmOptions?.replayPending ?? false,
      });
      return () => {};
    },
    recoverInflightPublicationReviews: async () => ({
      recoveredIds: options.recovered ?? [],
      terminalErrors: options.terminalErrors ?? [],
    }),
    replayHumanGate: async (runId: string) => {
      calls.replayed.push(runId);
      if (options.replayError) throw options.replayError;
    },
  } as unknown as RunRecoveryCollaborators;
  return { deps, calls };
}

for (const completed of [false, true]) {
  test(`startup ${completed ? 'ingests' : 'watches'} an authorized fallback after its review request was consumed`, async () => {
    const run = withRecoverableReviewer(
      minimalActiveRun({
        status: 'reviewing',
        ticketOrPr: 'FALLBACK-REVIEW-RECOVERY',
        familyRootTicketOrPr: 'FALLBACK-REVIEW-RECOVERY',
        taskFile: '/tmp/fallback-review-recovery/TASK.md',
        steps: FLOW_STEPS['fix-bug'].map((name) => ({
          name,
          status:
            name === 'human-gate'
              ? 'running'
              : name === 'finalize' || name === 'complete'
                ? 'pending'
                : 'done',
        })),
        decisions: [
          {
            ...humanGateDecision('consumed'),
            resolvedAt: '2026-10-24T05:30:00Z',
            resolvedAction: 'request-review',
          },
        ],
      }),
    );
    run.agentContexts![0]!.reviewFallback = {
      reason: 'session-unavailable',
      detail: 'retained launch configuration changed',
      comparedRanges: ['old..current'],
    };
    const { deps, calls } = publicationReviewRecoveryDeps(run);
    let ingestions = 0;
    let starts = 0;
    deps.recoverInflightPublicationReviews = async () => {
      ingestions++;
      return { recoveredIds: completed ? ['fallback-review'] : [], terminalErrors: [] };
    };
    deps.startRun = async () => {
      starts++;
    };
    assert.equal(isPublicationReviewRecoveryHeld(run), true);
    await recoverActiveRuns(deps);
    assert.equal(ingestions, 1);
    assert.equal(starts, 0, 'do not relaunch the lost await or present stale findings');
    assert.equal(calls.reconciled, 0);
    assert.deepEqual(calls.replayed, completed ? [run.id] : []);
    assert.equal(calls.rearmed.length, completed ? 0 : 1);
  });
}

test('restart re-enters a resolved monitor handoff instead of completing its running step', async () => {
  // d82738b5: the person continued monitoring, SIGNAL still said running at
  // checklist step 4, and restart advanced MONITOR with no completion output.
  for (const status of ['reconciling', 'blocked'] as const) {
    const monitorIndex = FLOW_STEPS.dev.indexOf('monitor');
    const run = minimalActiveRun({
      id: 'running-monitor-recovery',
      slotId: 'fixture-slot',
      flowType: 'dev',
      status,
      ticketOrPr: 'RECOVERY-MONITOR',
      familyRootTicketOrPr: 'RECOVERY-MONITOR',
      taskFile: 'tasks/monitor/TASK.md',
      steps: FLOW_STEPS.dev.map(
        (name, index): RunStep => ({
          name,
          status: index < monitorIndex ? 'done' : index === monitorIndex ? 'running' : 'pending',
          ...(name === 'monitor' ? { startedAt: '2026-10-20T17:56:36.281Z' } : {}),
        }),
      ),
      decisions: [
        {
          id: 'extended-monitor',
          type: 'monitor_interactive_handoff',
          title: 'Continue monitoring',
          description: 'Worker has not finished',
          actions: [{ id: 'continue', label: 'Continue monitoring', style: 'primary' }],
          createdAt: '2026-10-20T20:56:56.673Z',
          resolvedAt: '2026-10-21T00:39:52.828Z',
          resolvedAction: 'continue',
        },
      ],
      agentContexts: [
        {
          id: 'dev',
          role: 'dev',
          label: 'Worker',
          status: 'working',
          runId: 'running-monitor-recovery',
          slotId: 'fixture-slot',
          signalAttemptId: 'running-attempt',
          runnerSessionId: 'retained-worker',
        },
      ],
    });
    const before = structuredClone(run);
    const { deps } = publicationReviewRecoveryDeps(run);
    const started: Array<{ status: Run['status']; steps: RunStep[] }> = [];
    deps.updateRun = (_id, patch) => {
      Object.assign(run, patch);
    };
    deps.updateRunStep = (_id, name, patch) => {
      Object.assign(run.steps.find((step) => step.name === name)!, patch);
    };
    deps.reconstructStepOutputs = () => null;
    deps.startRun = async () => {
      started.push({ status: run.status, steps: structuredClone(run.steps) });
    };

    await recoverActiveRuns(deps);

    assert.deepEqual(started, [{ status: 'monitoring', steps: before.steps }]);
    assert.deepEqual(run.steps, before.steps);
    assert.deepEqual(run.decisions, before.decisions);
    assert.deepEqual(run.agentContexts, before.agentContexts);
  }
});

test('startup clears a stale live-watcher recovery marker before skipping a paused run', async () => {
  const run = minimalActiveRun({
    status: 'paused',
    engineState: {
      publishGate: {
        reviewRecovery: {
          status: 'watching',
          attempts: 2,
          startedAt: '2026-07-30T01:00:00.000Z',
          updatedAt: '2026-07-30T01:05:00.000Z',
        },
      },
    },
  });
  const { deps, calls } = publicationReviewRecoveryDeps(run);

  await recoverActiveRuns(deps);

  const recoveryUpdate = calls.updates.find((update) => update.engineState);
  assert.equal(recoveryUpdate?.engineState?.publishGate?.reviewRecovery, undefined);
});

test('recovery holds a blocked human gate while its reviewer is still in flight', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-BLOCKED',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-BLOCKED',
      taskFile: '/tmp/farmslot-recovery-review-blocked/TASK.md',
      status: 'blocked',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [humanGateDecision('gate-review-blocked')],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run);

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.rearmed, [{ runId: run.id, replayPending: false }]);
  assert.equal(calls.reconciled, 0);
  assert.equal(calls.broadcasted, 0);
  assert.deepEqual(calls.replayed, []);
});

test('recovery immediately replays a persisted review continuation', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-REVIEW-CONTINUATION',
    familyRootTicketOrPr: 'RECOVERY-REVIEW-CONTINUATION',
    taskFile: '/tmp/farmslot-recovery-review-continuation/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-review-continuation')],
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-1',
            reviewedHeadSha: 'fixture-head',
            mode: 'cold' as const,
            id: 'review-1',
            source: 'human-gate',
            loopNumber: 1,
            verdict: 'issues',
            unresolvedCount: 1,
            issues: [{ file: 'src/example.ts', description: 'Fix this issue' }],
            recoveryContinuationPending: true,
          },
        ],
      },
    },
  });
  const { deps, calls } = publicationReviewRecoveryDeps(run);

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, []);
  assert.equal(calls.reconciled, 0);
});

test('recovery holds a human-gating run while its reviewer is still in flight', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-HUMAN-GATING',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-HUMAN-GATING',
      taskFile: '/tmp/farmslot-recovery-review-human-gating/TASK.md',
      status: 'human-gating',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run);

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.rearmed, [{ runId: run.id, replayPending: false }]);
  assert.equal(calls.reconciled, 0);
  assert.equal(calls.broadcasted, 0);
});

// Runs 37e53d61 and 02463b6e: the gate's dispatch review failed (a placeholder a late signal could
// still replace) and the gateway restarted before the gate presented its decision. Holding the gate
// for that reviewer left the operator nothing but cancel; startup presents the gate instead.
test('startup presents a gate whose only reviewer failed instead of holding it', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-FAILED-PLACEHOLDER',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-FAILED-PLACEHOLDER',
      taskFile: '/tmp/farmslot-recovery-review-failed-placeholder/TASK.md',
      status: 'human-gating',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [],
    }),
  );
  run.agentContexts = run.agentContexts!.map((context) => ({
    ...context,
    status: 'failed',
    artifactScope: 'dispatch-review',
  }));
  run.engineState = {
    ...run.engineState,
    publishGate: {
      ...run.engineState?.publishGate,
      reviews: [
        {
          id: 'dispatch-review',
          source: 'dispatch',
          mode: 'cold',
          loopNumber: 1,
          verdict: 'failed',
          unresolvedCount: 0,
          feedbackSent: false,
          recoveryContinuationPending: true,
        },
      ],
    },
  };
  const { deps, calls } = publicationReviewRecoveryDeps(run);

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, []);
});

test('recovery clears a settled native run error before holding a gate whose reviewer is in flight', async () => {
  // TAT-4160 4f0ff296: the publication-review branch skips runtime reconciliation, so the
  // stale host-stop error from finished reviewers must clear before it.
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-STALE-NATIVE-ERROR',
      familyRootTicketOrPr: 'RECOVERY-STALE-NATIVE-ERROR',
      taskFile: '/tmp/farmslot-recovery-stale-native-error/TASK.md',
      status: 'human-gating',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  const cleared: string[] = [];
  deps.clearSettledWorkerError = (runId) => cleared.push(runId);

  await recoverActiveRuns(deps);

  assert.deepEqual(cleared, [run.id]);
  assert.deepEqual(calls.rearmed, [{ runId: run.id, replayPending: false }]);
  assert.equal(calls.reconciled, 0);
});

test('recovery restores and replays a review plan for an active fix pass', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-REVIEW-FIX',
    familyRootTicketOrPr: 'RECOVERY-REVIEW-FIX',
    taskFile: '/tmp/farmslot-recovery-review-fix/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-review-fix')],
    // A fix pass is only ever active while the latest review has open issues;
    // recovery must still re-arm the loop for that shape.
    engineState: {
      publishGate: {
        reviews: [
          {
            reviewerSessionId: 'fixture-session-' + 'review-1',
            reviewedHeadSha: 'fixture-head',
            mode: 'warm' as const,
            id: 'review-1',
            source: 'human-gate',
            loopNumber: 1,
            verdict: 'issues',
            unresolvedCount: 2,
            runner: 'codex',
            issues: [
              { file: 'src/a.ts', line: 10, description: 'null deref' },
              { file: 'src/b.ts', description: 'copy' },
            ],
          },
        ],
      },
    },
    agentContexts: [
      {
        id: 'rev-codex',
        role: 'review',
        label: 'Reviewer',
        status: 'complete',
        slotId: 'slot-1',
        runId: 'run-1',
        runner: 'codex',
        model: 'gpt-5.6-sol',
        attemptStartedAt: '2026-07-30T03:24:00.000Z',
      },
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Review fix',
        status: 'working',
        slotId: 'slot-1',
        runId: 'run-1',
        startedAt: '2026-07-30T03:30:00.000Z',
      },
    ],
  });
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  let restoredPlan: unknown;
  deps.updateRun = (_runId, fields) => {
    restoredPlan = fields.engineState?.publishGate?.reviewSequence;
  };

  await recoverActiveRuns(deps);

  assert.deepEqual(restoredPlan, [
    { runner: 'codex', model: 'gpt-5.6-sol', effort: null, mode: 'cold' as const },
  ]);
  assert.deepEqual(calls.rearmed, [{ runId: run.id, replayPending: true }]);
  assert.deepEqual(calls.replayed, []);
  assert.equal(calls.broadcasted, 0);
});

for (const status of ['fixing', 'reconciling'] as const) {
  for (const resolved of [false, true]) {
    test(`restart resumes self-review fix in ${status}, resolved history=${resolved}`, async () => {
      const run = minimalActiveRun({
        id: 'retained-review-fix',
        slotId: 'slot-1',
        ticketOrPr: 'RECOVERY-SELF-REVIEW-FIX',
        familyRootTicketOrPr: 'RECOVERY-SELF-REVIEW-FIX',
        taskFile: '/tmp/recovery-self-review-fix/TASK.md',
        status,
        decisions: resolved
          ? [{ ...humanGateDecision('resolved'), resolvedAt: '2026-10-15T10:00:00Z' }]
          : [],
        steps: [
          { name: 'review', status: 'running', detail: 'Fix 2/8' },
          { name: 'complete', status: 'pending' },
        ],
        agentContexts: [
          {
            id: 'review-fix',
            role: 'review-fix',
            label: 'Review fix',
            status: 'working',
            runId: 'retained-review-fix',
            slotId: 'slot-1',
            taskFile: 'temp/tasks/fix/REVIEW-FIX.md',
            signalFile: 'temp/tasks/fix/REVIEW-FIX-SIGNAL.json',
            signalAttemptId: 'retained-fix-attempt',
          },
        ],
      });
      const { deps, calls } = publicationReviewRecoveryDeps(run);
      const started: string[] = [];
      deps.startRun = async (runId) => {
        started.push(runId);
      };
      deps.updateRunStep = () => assert.fail('recovery must not mark the running review done');
      deps.reconstructStepOutputs = () => assert.fail('the review loop owns fix-signal validation');

      await recoverActiveRuns(deps);

      assert.deepEqual(started, [run.id]);
      assert.equal(
        calls.reconciled,
        0,
        'context reconciliation must not retire the completed fix first',
      );
      assert.deepEqual(calls.replayed, []);
      assert.deepEqual(calls.rearmed, []);
      assert.equal(run.steps.find((step) => step.name === 'review')?.status, 'running');
      assert.equal(run.steps.find((step) => step.name === 'complete')?.status, 'pending');
      assert.equal(run.agentContexts?.[0].signalAttemptId, 'retained-fix-attempt');
    });
  }
}

// TAT-4033 6148c5e5: the worker's report opened an output review at 16:57Z, before the
// review step started. The 17:26Z reload landed mid-fix, recovery re-presented that card
// instead of resuming the review step, and the 17:31Z REVIEW-FIX-SIGNAL was never consumed.
function reviewFixRunWithOutputReview(
  status: 'fixing' | 'reconciling',
  pending: Run['decisions'][number],
): Run {
  return minimalActiveRun({
    id: '6148c5e5-a3f4-4dce-8eba-1187b8b06aa1',
    slotId: 'mini-mmt-1',
    flowType: 'dev',
    mode: 'validation',
    ticketOrPr: 'TAT-4033',
    familyRootTicketOrPr: 'TAT-4033',
    taskFile: '/tmp/recovery-output-review-fix/TASK.md',
    status,
    decisions: [
      {
        id: 'slot-picker',
        type: 'engine_no_suitable_slot',
        title: 'TAT-4033 — no suitable slot',
        description: 'Preserve or release dirty slot work.',
        actions: [{ id: 'pick', label: 'Use Selected Slot', style: 'primary' }],
        createdAt: '2026-11-01T16:15:41.751Z',
        resolvedAt: '2026-11-01T16:20:51.887Z',
        resolvedAction: 'pick',
      },
      pending,
    ],
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'running', detail: 'Fix: 2/6 steps' },
      { name: 'complete', status: 'pending' },
    ],
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Review fix',
        status: 'working',
        runId: '6148c5e5-a3f4-4dce-8eba-1187b8b06aa1',
        slotId: 'mini-mmt-1',
        taskFile: 'temp/tasks/feat/tat-4033-1102-002116/REVIEW-FIX.md',
        signalFile: 'temp/tasks/feat/tat-4033-1102-002116/REVIEW-FIX-SIGNAL.json',
        signalAttemptId: 'b9fd7464-cd6e-4058-abfd-12a558c6a7ae',
        attemptStartedAt: '2026-11-01T17:01:20.703Z',
      },
    ],
  });
}

const openOutputReview: Run['decisions'][number] = {
  id: 'output-review',
  type: 'engine_output_review',
  title: 'Review run output',
  description: 'The worker has produced a report.',
  actions: [
    { id: 'close-run', label: 'Close run', style: 'primary' },
    { id: 'mark-reviewed', label: 'Mark reviewed', style: 'secondary' },
  ],
  createdAt: '2026-11-01T16:57:41.383Z',
  payload: {
    kind: 'output-review',
    manifestDigest: 'c48b8d31b9e0400d7557081d8579add00baee95bd40b49edd88dfb4d2aaa8f41',
    reportPath: 'artifacts/pr-description.md',
  },
};

for (const status of ['fixing', 'reconciling'] as const) {
  test(`restart resumes the review-fix wait in ${status} past an open output review`, async () => {
    const run = reviewFixRunWithOutputReview(status, openOutputReview);
    const { deps, calls } = publicationReviewRecoveryDeps(run);
    const started: string[] = [];
    deps.startRun = async (runId) => {
      started.push(runId);
    };
    deps.updateRunStep = () => assert.fail('recovery must not touch the running review step');
    deps.reconstructStepOutputs = () => assert.fail('the review loop owns fix-signal validation');

    await recoverActiveRuns(deps);

    assert.deepEqual(started, [run.id], 'the review step re-enters and owns its fix wait');
    assert.equal(calls.broadcasted, 0, 'the output review is not re-presented in its place');
    assert.equal(calls.reconciled, 0, 'context reconciliation must not retire the live fix');
    assert.deepEqual(calls.replayed, []);
    assert.deepEqual(calls.rearmed, []);
    assert.equal(run.steps.find((step) => step.name === 'review')?.status, 'running');
    assert.equal(run.decisions.find((d) => d.id === 'output-review')?.resolvedAt, undefined);
    assert.equal(run.agentContexts?.[0].signalAttemptId, 'b9fd7464-cd6e-4058-abfd-12a558c6a7ae');
  });
}

test('restart still re-presents a decision the running review step waits on', async () => {
  const run = reviewFixRunWithOutputReview('fixing', {
    id: 'review-complete',
    type: 'engine_review_complete',
    title: 'Review complete',
    description: 'Review found 2 issues.',
    actions: [{ id: 'send_feedback', label: 'Send feedback to worker', style: 'primary' }],
    createdAt: '2026-11-01T17:01:10.722Z',
  });
  run.decisions.push(openOutputReview);
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  deps.startRun = async () => assert.fail('an operator choice still holds the review step');

  await recoverActiveRuns(deps);

  assert.equal(calls.broadcasted, 2, 'both open decisions are re-presented');
  assert.equal(run.steps.find((step) => step.name === 'review')?.status, 'running');
});

test('recovery replays the human gate before reconciliation when a reviewer completed', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-COMPLETE',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-COMPLETE',
      taskFile: '/tmp/farmslot-recovery-review-complete/TASK.md',
      status: 'blocked',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [humanGateDecision('gate-review-complete')],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run, {
    recovered: ['rev3'],
  });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, []);
  assert.equal(calls.reconciled, 0);
  assert.equal(calls.broadcasted, 0);
});

test('startup replays the gate for repaired review metadata without a fresh review', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-REPAIR',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-REPAIR',
      taskFile: '/tmp/farmslot-recovery-review-repair/TASK.md',
      status: 'blocked',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [humanGateDecision('gate-review-repair')],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  deps.recoverInflightPublicationReviews = async () => ({
    recoveredIds: [],
    repairedIds: ['rev3'],
    terminalErrors: [],
  });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, []);
  assert.equal(calls.reconciled, 0);
  assert.equal(calls.broadcasted, 0);
});

test('recovery retries gate replay after a completed reviewer was ingested', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-REVIEW-REPLAY-RETRY',
      familyRootTicketOrPr: 'RECOVERY-REVIEW-REPLAY-RETRY',
      taskFile: '/tmp/farmslot-recovery-review-replay-retry/TASK.md',
      status: 'blocked',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [humanGateDecision('gate-review-replay-retry')],
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run, {
    recovered: ['rev3'],
    replayError: new Error('transient replay failure'),
  });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, [{ runId: run.id, replayPending: true }]);
  assert.equal(calls.reconciled, 0);
  assert.equal(calls.broadcasted, 0);
});

test('recovery replays valid siblings before parking accumulated terminal errors', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      ticketOrPr: 'RECOVERY-TERMINAL-SIBLINGS',
      familyRootTicketOrPr: 'RECOVERY-TERMINAL-SIBLINGS',
      taskFile: '/tmp/farmslot-recovery-terminal-siblings/TASK.md',
      status: 'blocked',
      steps: [{ name: 'human-gate', status: 'running' }],
      decisions: [humanGateDecision('gate-review-terminal-invalid')],
      engineState: {
        publishGate: {
          reviewRecovery: {
            status: 'watching',
            attempts: 38,
            startedAt: '2026-08-06T10:00:00.000Z',
            updatedAt: '2026-08-06T14:00:00.000Z',
            nextRetryAt: '2026-08-06T14:05:00.000Z',
          },
        },
      },
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run, {
    recovered: ['review-2'],
    terminalErrors: [
      {
        contextId: 'rev-invalid',
        message: 'Reviewer rev-invalid completed without review-result.json',
      },
    ],
  });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rearmed, []);
  const recovery = calls.updates.at(-1)?.engineState?.publishGate?.reviewRecovery;
  assert.equal(recovery?.status, 'operator-required');
  assert.equal(recovery?.attempts, 38);
  assert.equal(recovery?.startedAt, '2026-08-06T10:00:00.000Z');
  assert.equal(recovery?.nextRetryAt, undefined);
});

function gateRecoveryDeps(
  run: Run,
  opts: { recovered: string[] },
): {
  deps: RunRecoveryCollaborators;
  calls: { replayed: string[]; rebroadcastDecisionIds: string[] };
} {
  const calls = { replayed: [] as string[], rebroadcastDecisionIds: [] as string[] };
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: (_event: string, payload: { decision?: { id: string } }) => {
      if (payload.decision) calls.rebroadcastDecisionIds.push(payload.decision.id);
    },
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    rearmHandoffAutoRecovery: () => undefined,
    recoverInflightPublicationReviews: async () => ({
      recoveredIds: opts.recovered,
      terminalErrors: [],
    }),
    replayHumanGate: async (runId: string) => {
      calls.replayed.push(runId);
    },
  } as unknown as RunRecoveryCollaborators;
  return { deps, calls };
}

test('restart re-enters the publication gate for a resolved review-fix continuation without advancing finalize', async () => {
  const continuation = {
    ...humanGateDecision('continue-fix'),
    resolvedAt: '2026-10-14T16:01:00Z',
    resolvedAction: 'continue-review-fix',
  };
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-CONTINUE-FIX',
    familyRootTicketOrPr: 'RECOVERY-CONTINUE-FIX',
    taskFile: '/tmp/recovery-continue-fix/TASK.md',
    status: 'fixing',
    steps: [
      { name: 'human-gate', status: 'running' },
      { name: 'finalize', status: 'pending' },
    ],
    decisions: [continuation],
  });
  run.agentContexts = [
    {
      id: 'review-fix',
      role: 'review-fix',
      label: 'Review fix',
      status: 'working',
      slotId: run.slotId!,
      runId: run.id,
    },
  ];
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  deps.updateRunStep = () => assert.fail('continuation does not complete the human gate');
  deps.startRun = async () => assert.fail('continuation cannot advance into finalize');
  await recoverActiveRuns(deps);
  assert.deepEqual(calls.replayed, [run.id]);
  assert.equal(run.agentContexts[0].status, 'working');
  assert.notEqual(run.steps.find((step) => step.name === 'human-gate')?.status, 'done');
  assert.equal(run.steps.find((step) => step.name === 'finalize')?.status, 'pending');
});

test('recovery of the last completed step restores completing and leaves DONE to the engine', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-LAST-STEP',
    familyRootTicketOrPr: 'RECOVERY-LAST-STEP',
    taskFile: '/tmp/recovery-last-step/TASK.md',
    status: 'blocked',
    flowType: 'review-pr',
    steps: FLOW_STEPS['review-pr'].map((name) => ({
      name,
      status: name === 'complete' ? 'running' : 'done',
    })),
    decisions: [
      {
        ...humanGateDecision('posted'),
        resolvedAt: '2026-10-14T16:01:00Z',
        resolvedAction: 'post',
      },
    ],
  });
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  deps.reconstructStepOutputs = () => null;
  deps.startRun = async () => {};
  await recoverActiveRuns(deps);
  assert.ok(calls.updates.some((update) => update.status === 'completing'));
  assert.ok(calls.updates.every((update) => update.status !== 'done'));
});

test('recovery re-enters the human gate when a lost reviewer result was ingested at startup', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-5',
    familyRootTicketOrPr: 'RECOVERY-5',
    taskFile: '/tmp/farmslot-recovery-5/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-1')],
  });
  const { deps, calls } = gateRecoveryDeps(run, { recovered: ['rev1'] });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rebroadcastDecisionIds, [], 'stale decision must not be re-presented');
});

test('recovery re-enters the human gate when duplicate pending gate decisions exist', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-6',
    familyRootTicketOrPr: 'RECOVERY-6',
    taskFile: '/tmp/farmslot-recovery-6/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-1'), humanGateDecision('gate-2')],
  });
  const { deps, calls } = gateRecoveryDeps(run, { recovered: [] });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [run.id]);
  assert.deepEqual(calls.rebroadcastDecisionIds, []);
});

test('recovery falls back to re-presenting still-pending decisions when gate re-entry fails', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-8',
    familyRootTicketOrPr: 'RECOVERY-8',
    taskFile: '/tmp/farmslot-recovery-8/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-1'), humanGateDecision('gate-2')],
  });
  const calls = { rebroadcastDecisionIds: [] as string[] };
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
    }),
    updateRun: () => {},
    updateRunStep: () => {},
    broadcast: (_event: string, payload: { decision?: { id: string } }) => {
      if (payload.decision) calls.rebroadcastDecisionIds.push(payload.decision.id);
    },
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    rearmHandoffAutoRecovery: () => undefined,
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {
      throw new Error('replay preflight failed');
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  // Suppressing the rebroadcast after a failed replay would leave the
  // operator with no actionable decision at all.
  assert.deepEqual(calls.rebroadcastDecisionIds, ['gate-1', 'gate-2']);
});

test('recovery leaves a lone pending gate decision in place when nothing was recovered', async () => {
  const run = minimalActiveRun({
    ticketOrPr: 'RECOVERY-7',
    familyRootTicketOrPr: 'RECOVERY-7',
    taskFile: '/tmp/farmslot-recovery-7/TASK.md',
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [humanGateDecision('gate-1')],
  });
  const { deps, calls } = gateRecoveryDeps(run, { recovered: [] });

  await recoverActiveRuns(deps);

  assert.deepEqual(calls.replayed, [], 'no re-entry churn for an unchanged lone gate');
  assert.deepEqual(calls.rebroadcastDecisionIds, ['gate-1'], 'decision re-presented as before');
});

test('prepareSubstepsShowCompletion recognises a terminal health sub-step', () => {
  const complete = (detail: string): RunStep => ({
    name: 'prepare',
    status: 'running',
    outputs: { subSteps: [{ name: 'health', outcome: 'ok', durationMs: 1, detail }] },
  });
  assert.equal(prepareSubstepsShowCompletion(complete('Health check — OK')), true);
  assert.equal(
    prepareSubstepsShowCompletion(complete('Health check skipped (profile attach)')),
    true,
  );
  // Interrupted mid-flight: last sub-step is preflight, health never ran.
  assert.equal(
    prepareSubstepsShowCompletion({
      name: 'prepare',
      status: 'running',
      outputs: {
        subSteps: [
          { name: 'deps', outcome: 'ok', durationMs: 1 },
          {
            name: 'preflight',
            outcome: 'ok',
            durationMs: 1,
            detail: 'Running preflight (Webpack)...',
          },
        ],
      },
    }),
    false,
  );
  // Health phase started but not resolved.
  assert.equal(prepareSubstepsShowCompletion(complete('Verifying health...')), false);
  assert.equal(prepareSubstepsShowCompletion(undefined), false);
  assert.equal(
    prepareSubstepsShowCompletion({
      name: 'prepare',
      status: 'running',
      outputs: { subSteps: [] },
    }),
    false,
  );
});

// ─── prepare recovery false-positive guard ───

function preparingRun(subSteps: SubStepRecord[]): Run {
  return minimalActiveRun({
    status: 'preparing',
    flowType: 'fix-bug',
    project: 'metamask-extension-farm',
    ticketOrPr: 'PERPS-1234',
    familyRootTicketOrPr: 'PERPS-1234',
    taskFile: '/tmp/farmslot-run/PERPS-1234/task.md',
    slotId: 'macwork-mmedev-2',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'running', outputs: { subSteps } },
    ],
  });
}

interface PrepareRecoveryCalls {
  healthChecked: boolean;
  prepareStepUpdates: Array<Partial<RunStep>>;
  runUpdates: Array<Partial<Run>>;
  warmRecovery: boolean;
}

function buildPrepareRecoveryDeps(
  run: Run,
  opts: {
    killed: boolean;
    healthExit?: number;
    healthStdout?: string;
    projectJson?: Record<string, unknown>;
  },
): { deps: RunRecoveryCollaborators; calls: PrepareRecoveryCalls } {
  const calls: PrepareRecoveryCalls = {
    healthChecked: false,
    prepareStepUpdates: [],
    runUpdates: [],
    warmRecovery: false,
  };
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' }],
    }),
    getRun: () => run,
    updateRun: (_id: string, fields: Partial<Run>) => {
      calls.runUpdates.push(fields);
      if (fields.status) run.status = fields.status;
    },
    updateRunStep: (_id: string, stepName: string, fields: Partial<RunStep>) => {
      if (stepName === 'prepare') calls.prepareStepUpdates.push(fields);
    },
    loadSlotVars: async () => ({ remoteRepo: '/repo', slotId: run.slotId }),
    loadProjectVarsOrNull: async () => ({
      runtimeDir: 'temp/recipe/runtime',
      projectJson: opts.projectJson ?? {},
    }),
    getProjectFieldRaw: () => [],
    expandTemplate: (t: string) => t,
    clearStalePrepareProcess: async () => opts.killed,
    expandHook: () => 'test -f {{runtime_dir}}/extension.id && echo OK',
    execOnSlot: async () => {
      calls.healthChecked = true;
      return { exitCode: opts.healthExit ?? 0, stdout: opts.healthStdout ?? 'OK' };
    },
    getProjectField: () => 'OK',
    setRunFlags: (_id: string, flags: { warmRecovery?: true }) => {
      if (flags.warmRecovery) calls.warmRecovery = true;
    },
    startRun: async () => {},
    resetSlot: async () => {},
    quarantineLeakedRun: async () => {},
  } as unknown as RunRecoveryCollaborators;
  return { deps, calls };
}

test('prepare recovery re-runs prepare when it killed an in-flight preflight even if health would pass', async () => {
  // Preflight running, then killed by recovery; a stale extension.id would pass
  // the weak health_check. Recovery must NOT trust that health signal.
  const run = preparingRun([
    { name: 'deps', outcome: 'ok', durationMs: 1 },
    { name: 'preflight', outcome: 'ok', durationMs: 1, detail: 'Running preflight (Webpack)...' },
  ]);
  const { deps, calls } = buildPrepareRecoveryDeps(run, {
    killed: true,
    healthExit: 0,
    healthStdout: 'OK',
  });

  await recoverActiveRuns(deps);

  assert.equal(calls.healthChecked, false, 'health must not be consulted after a kill');
  assert.equal(calls.warmRecovery, true, 'prepare must be re-run via warm recovery');
  assert.ok(
    calls.prepareStepUpdates.some((f) => f.status === 'pending'),
    'prepare step must be reset to pending',
  );
  assert.ok(
    !calls.prepareStepUpdates.some((f) => f.detail === 'Recovered (slot healthy)'),
    'prepare must never be marked recovered after a kill',
  );
});

test('prepare recovery skips prepare only when nothing killed and sub-steps complete', async () => {
  const run = preparingRun([
    { name: 'preflight', outcome: 'ok', durationMs: 1, detail: 'Preflight completed (log: x)' },
    { name: 'health', outcome: 'ok', durationMs: 1, detail: 'Health check — OK' },
  ]);
  const { deps, calls } = buildPrepareRecoveryDeps(run, {
    killed: false,
    healthExit: 0,
    healthStdout: 'OK',
  });

  await recoverActiveRuns(deps);

  assert.equal(calls.healthChecked, true, 'health check runs for the legitimate skip path');
  assert.ok(
    calls.prepareStepUpdates.some(
      (f) => f.status === 'done' && f.detail === 'Recovered (slot healthy)',
    ),
    'prepare marked recovered/done',
  );
  assert.ok(
    calls.runUpdates.some((f) => f.status === 'dispatching'),
    'run advances to dispatching',
  );
  assert.equal(calls.warmRecovery, false, 'no warm re-run when the skip is legitimate');
});

test('a pinned run with no recorded build prepares again after a restart', async () => {
  // A healthy app says nothing about which build it is. Without the record a pinned
  // prepare writes, recovery must not mark prepare done.
  const BASE = '260bd3a5b20c3f9126510b7b71d0e5527f395b5d';
  const pinned = (prepareArtifact: Run['prepareArtifact']) => {
    const run = preparingRun([
      { name: 'preflight', outcome: 'ok', durationMs: 1, detail: 'Preflight completed (log: x)' },
      { name: 'health', outcome: 'ok', durationMs: 1, detail: 'Health check — OK' },
    ]);
    run.lane = 'comparison';
    run.startRef = { requestedRef: '260bd3a5', resolvedSha: BASE };
    run.prepareArtifact = prepareArtifact;
    return run;
  };
  const mobile = { hooks: { artifact_check: 'probe' } };

  const missing = buildPrepareRecoveryDeps(pinned(null), { killed: false, projectJson: mobile });
  await recoverActiveRuns(missing.deps);
  assert.equal(missing.calls.healthChecked, false, 'health is not trusted');
  assert.equal(missing.calls.warmRecovery, true, 'prepare runs again');

  const recorded = buildPrepareRecoveryDeps(
    pinned({
      kind: 'runway',
      slotId: 'macwork-mmedev-2',
      baseSha: BASE,
      runId: '41900351233',
      revision: BASE,
      platform: 'ios',
      installedAt: '2026-11-25T10:00:00.000Z',
      enforced: true,
    }),
    { killed: false, projectJson: mobile },
  );
  await recoverActiveRuns(recorded.deps);
  assert.ok(
    recorded.calls.prepareStepUpdates.some((f) => f.detail === 'Recovered (slot healthy)'),
    'a matching record keeps the warm recovery',
  );
});

test('prepare recovery re-runs prepare when sub-steps show incomplete phases', async () => {
  // Nothing was killed, but preflight never completed and health never ran, so a
  // passing health probe cannot be trusted.
  const run = preparingRun([
    { name: 'preflight', outcome: 'ok', durationMs: 1, detail: 'Running preflight (Webpack)...' },
  ]);
  const { deps, calls } = buildPrepareRecoveryDeps(run, {
    killed: false,
    healthExit: 0,
    healthStdout: 'OK',
  });

  await recoverActiveRuns(deps);

  assert.equal(calls.healthChecked, false, 'health skipped when sub-steps are incomplete');
  assert.equal(calls.warmRecovery, true, 'prepare must be re-run via warm recovery');
  assert.ok(
    !calls.prepareStepUpdates.some((f) => f.detail === 'Recovered (slot healthy)'),
    'prepare must never be marked recovered with incomplete sub-steps',
  );
});

test('recovery re-enters monitor for an idle-looking interactive worker', async () => {
  // Run 6e092aa9: a gateway restart found the run `monitoring` with the slot no
  // longer reporting `working`, so recovery inferred the worker was finished,
  // marked MONITOR done with no outputs and advanced to COMPLETE. The worker was
  // still mid-task — its SIGNAL.json read `status: running, step 7` — and the run
  // finished `success` with a PR nobody approved and the slot released underneath
  // it. Completion on this flow is the operator's.
  const run = minimalActiveRun({
    flowType: 'dev',
    mode: 'interactive',
    devInteractiveProfile: 'lightweight',
    status: 'monitoring',
    ticketOrPr: 'MANUAL-000046',
    familyRootTicketOrPr: 'MANUAL-000046',
    taskFile: '/Users/op/dev/farmslot/.sandbox/farmslot-farm/tasks/feat/manual-000046/TASK.md',
    steps: [{ name: 'monitor', status: 'running' }],
  });
  const statuses: string[] = [];
  const advancedSteps: string[] = [];
  let started = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' }],
    }),
    updateRun: (_id: string, patch: Partial<Run>) => {
      if (patch.status) statuses.push(patch.status);
    },
    updateRunStep: (_id: string, step: string) => {
      advancedSteps.push(step);
    },
    startRun: async () => {
      started = true;
    },
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(
    statuses,
    [],
    'recovery must not infer a run status from slot-level agent state',
  );
  assert.ok(!advancedSteps.includes('complete'), 'complete must not be started by recovery');
  assert.equal(started, true, 'monitor must validate the durable worker signal and operator hold');
});

test('recovery re-enters monitor for an idle-looking autonomous worker', async () => {
  const run = minimalActiveRun({
    flowType: 'dev',
    mode: 'autonomous',
    status: 'monitoring',
    ticketOrPr: 'PROJ-4242',
    familyRootTicketOrPr: 'PROJ-4242',
    taskFile: '/Users/op/dev/farmslot/.sandbox/farmslot-farm/tasks/feat/proj-4242/TASK.md',
    steps: [{ name: 'monitor', status: 'running' }],
  });
  const statuses: string[] = [];
  let started = false;
  const deps = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' }],
    }),
    updateRun: (_id: string, patch: Partial<Run>) => {
      if (patch.status) statuses.push(patch.status);
    },
    updateRunStep: () => {},
    startRun: async () => {
      started = true;
    },
    broadcast: () => {},
    setPrHealthOverlay: () => {},
    quarantineLeakedRun: async () => {},
    recoverInflightPublicationReviews: async () => ({ recoveredIds: [], terminalErrors: [] }),
    replayHumanGate: async () => {},
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);

  assert.deepEqual(statuses, [], 'recovery must not bypass monitor signal validation');
  assert.equal(started, true);
});

// ─── ADR-054 free-slot: restart recovery treats a gate-parked run as parked ───

const GATE_PARK_AT = '2026-09-05T00:00:00.000Z';

/**
 * A gate-held run at its publication gate with an ADR-054 `free-slot` park
 * record. `parkOverrides` chooses where in the park the restart landed: after
 * `slotFreedAt` (the release is durable) or before it (the record declares the
 * freeing intent and the worker was already stopped on the way down).
 */
function gateParkedRun(parkOverrides: Record<string, unknown>): Run {
  return minimalActiveRun({
    id: 'parked-run',
    status: 'blocked',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-GATE-PARK',
    familyRootTicketOrPr: 'RECOVERY-GATE-PARK',
    taskFile: '/tmp/recovery-gate-park/TASK.md',
    steps: [
      { name: 'complete', status: 'done', outputs: { slotDisposition: 'gate-held' } },
      { name: 'human-gate', status: 'running' },
    ],
    decisions: [
      {
        id: 'gate-1',
        type: 'engine_human_gate',
        title: 'Publication gate',
        description: 'Approve package',
        actions: [],
        createdAt: GATE_PARK_AT,
      },
    ],
    park: {
      version: 1,
      operationId: 'park-recovery',
      previewId: 'preview-recovery',
      runId: 'parked-run',
      generation: 1,
      machine: 'macwork',
      slotId: 'macwork-ff-2',
      mode: 'release',
      slotDisposition: 'freed',
      prePauseStatus: 'blocked',
      prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
      resourceManifest: { capturedAt: GATE_PARK_AT, resources: [], capabilityLeases: [] },
      recoveryHandle: null,
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: GATE_PARK_AT,
      updatedAt: GATE_PARK_AT,
      ...parkOverrides,
    },
  } as unknown as Partial<Run>);
}

/**
 * Runs restart recovery against a single gate-parked run and records every
 * slot-bound collaborator it reached. Each one would act on a slot the park
 * handed to dispatch, which the fleet here reports as already re-claimed.
 */
async function recoverGateParked(run: Run) {
  const calls: string[] = [];
  const broadcasts: string[] = [];
  const updates: Array<Partial<Run>> = [];
  // The successor that took the freed slot. `paused` so it drives no recovery
  // of its own and every recorded call belongs to the parked run — but it is a
  // real active binding, so the closing orphan sweep sees the slot occupied.
  const successor = minimalActiveRun({
    id: 'successor-run',
    status: 'paused',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-GATE-PARK-SUCCESSOR',
    familyRootTicketOrPr: 'RECOVERY-GATE-PARK-SUCCESSOR',
    taskFile: '/tmp/recovery-gate-park-successor/TASK.md',
  });
  const deps = {
    listRuns: () => ({ runs: [run, successor] }),
    quarantineLeakedRun: async () => calls.push('quarantineLeakedRun'),
    // The successor already owns the slot the park handed to dispatch.
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', currentRunId: 'successor-run' }],
    }),
    getRun: (runId: string) => (runId === successor.id ? successor : run),
    updateRun: (runId: string, fields: Partial<Run>) => {
      if (runId === run.id) updates.push(fields);
    },
    updateRunStep: () => calls.push('updateRunStep'),
    setRunFlags: () => calls.push('setRunFlags'),
    broadcast: (event: string) => broadcasts.push(event),
    reconcileRunAgentRuntime: async () => calls.push('reconcileRunAgentRuntime'),
    replayHumanGate: async () => calls.push('replayHumanGate'),
    rearmPublicationReviewRecovery: () => {
      calls.push('rearmPublicationReviewRecovery');
      return true;
    },
    startRun: async () => calls.push('startRun'),
    resetSlot: async () => calls.push('resetSlot'),
    loadSlotVars: async () => {
      calls.push('loadSlotVars');
      return {};
    },
    execOnSlot: async () => {
      calls.push('execOnSlot');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  } as unknown as RunRecoveryCollaborators;

  await recoverActiveRuns(deps);
  return { calls, broadcasts, updates };
}

test('restart recovery drives no slot work for a run whose park freed its slot', async () => {
  const { calls, broadcasts, updates } = await recoverGateParked(
    gateParkedRun({
      phase: 'parked',
      slotFreedAt: '2026-09-05T00:00:10.000Z',
      preservedWorkspace: {
        branch: 'work/parked-run',
        headSha: 'sha-parked',
        detachedAt: '2026-09-05T00:00:09.000Z',
      },
    }),
  );

  // Every one of these would act on a slot the parked run no longer owns.
  assert.deepEqual(calls, []);
  // The pending gate is still published so clients show the run waiting; a
  // broadcast touches no slot.
  assert.deepEqual(broadcasts, ['run.decision.new']);
  assert.equal(
    updates.some((fields) => 'slotId' in fields),
    false,
    'recovery must not rebind or clear the parked run slot',
  );
});

test('restart recovery drives no slot work for a park that crashed before slotFreedAt', async () => {
  // The write-ahead record declares the freeing intent and the worker was
  // stopped on the way down, but the release had not been recorded when the
  // gateway died. `run.resolveDecision` refuses this run for exactly as long,
  // so recovery must not re-drive the gate it cannot answer.
  const { calls, broadcasts, updates } = await recoverGateParked(
    gateParkedRun({ phase: 'stopping', slotFreedAt: undefined }),
  );

  assert.deepEqual(calls, []);
  assert.deepEqual(broadcasts, ['run.decision.new']);
  assert.equal(
    updates.some((fields) => 'slotId' in fields),
    false,
    'recovery must not rebind or clear the parked run slot',
  );
});

type OrphanCollaborators = Parameters<typeof reconcileOrphanedSlots>[0];
function orphanCollaborators(overrides: Partial<OrphanCollaborators>): OrphanCollaborators {
  const unexpected = (): never => {
    throw new Error('Unexpected orphan reconciliation dependency');
  };
  return {
    listRuns: unexpected,
    loadFleetStatus: async () => unexpected(),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    getRun: () => undefined,
    updateRun: unexpected,
    resetSlot: async () => unexpected(),
    resetSlotIf: async () => unexpected(),
    updateSlotStatusIf: async () => unexpected(),
    broadcast: unexpected,
    retryOccupiedRunSlot: async () => unexpected(),
    resumeInterruptedRecovery: unexpected,
    ...overrides,
  };
}
function recordOrphanReset(
  reset: string[],
  row: Readonly<Record<string, unknown>>,
): OrphanCollaborators['resetSlotIf'] {
  return async (slotId, predicate) => {
    if (!predicate(row)) return false;
    reset.push(slotId);
    return true;
  };
}

test('orphan reconcile reclaims a busy slot that only a park-freed run still names', async () => {
  // The parked run keeps `slotId` as its restore target, so counting it as an
  // occupant would mask this slot from reclamation for as long as the park
  // lives. Occupancy comes from the shared predicate, not from `slotId` alone.
  const parked = gateParkedRun({
    phase: 'parked',
    slotFreedAt: '2026-09-05T00:00:10.000Z',
  });
  const reset: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [parked] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: null }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    resetSlotIf: recordOrphanReset(reset, { current_run_id: null, lifecycle: 'busy', phase: null }),
    resetSlot: async (slotId: string) => {
      reset.push(slotId);
    },
  });

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, ['macwork-ff-2']);
});

test("orphan reconcile leaves a terminal run's slot alone while its teardown runs", async () => {
  // ADR-053 publishes the terminal status BEFORE the teardown, and occupancy
  // counts only non-terminal runs — so for the length of the teardown the slot
  // looks orphaned here. Resetting it there republishes a slot whose windows
  // are still being killed and whose worktree is still being reset.
  const terminal = minimalActiveRun({
    id: 'terminal-run',
    status: 'done',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-TERMINAL-TEARDOWN',
    familyRootTicketOrPr: 'RECOVERY-TERMINAL-TEARDOWN',
    taskFile: '/tmp/recovery-terminal-teardown/TASK.md',
  });
  const reset: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'working' }],
    }),
    isTerminalTeardownInFlight: (slotId: string) => slotId === 'macwork-ff-2',
    readSlotField: async () => null,
    resetSlot: async (slotId: string) => reset.push(slotId),
  } as unknown as RunRecoveryCollaborators;

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, [], 'a slot mid-teardown is not orphaned');
});

test('orphan reconcile preserves a persisted closed-run cleanup obligation', async () => {
  const owner = minimalActiveRun({ status: 'done', id: 'closed-partial' });
  owner.output = {
    workerFinished: true,
    capturedAt: '2026-09-28T00:00:00Z',
    manifestDigest: 'digest',
    artifactManifest: [],
    closedAt: '2026-09-28T00:00:00Z',
    cleanupPending: true,
    closeError: 'Release refused',
  };
  const reset: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'closed-slot', lifecycle: 'busy', phase: 'working' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => owner.id,
    getRun: (id: string) => (id === owner.id ? owner : undefined),
    resetSlotIf: recordOrphanReset(reset, {
      current_run_id: owner.id,
      lifecycle: 'busy',
      phase: 'working',
    }),
    resetSlot: async (slotId: string) => {
      reset.push(slotId);
    },
  });
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, [], 'restart must not erase pending cleanup');
  owner.output.cleanupPending = false;
  owner.output.closeError = undefined;
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, ['closed-slot']);
});

test("orphan reconcile restores an ended blind trial's isolated Git before the slot is ready", async () => {
  // A done trial whose release never ran: publishing its slot ready would hand the next
  // run a checkout with no origin and fetches refused.
  const owner = minimalActiveRun({ status: 'done', id: 'trial-done' });
  const row = { current_run_id: owner.id, lifecycle: 'busy', phase: 'working' };
  const reset: string[] = [];
  const restores: string[] = [];
  let restored = false;
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'trial-slot', lifecycle: 'busy', phase: 'working' }],
    }),
    readSlotField: async () => owner.id,
    getRun: (id: string) => (id === owner.id ? owner : undefined),
    restoreLeftoverBlindTrialGit: async (slotId, stillOwned, released) => {
      assert.equal(stillOwned(row), true, 'the restore runs under the same orphan predicate');
      assert.deepEqual(released, [owner.id], 'an unfinished owner restore is replayed');
      restores.push(slotId);
      return restored;
    },
    resetSlotIf: recordOrphanReset(reset, row),
  });
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, [], 'a failed restore keeps the slot out of dispatch');
  restored = true;
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(restores, ['trial-slot', 'trial-slot']);
  assert.deepEqual(reset, ['trial-slot']);
});

test('orphan reconcile leaves a slot a release already fenced', async () => {
  // The same claim for a release this process did not start: `releasing` is the
  // marker every other teardown path already respects.
  const terminal = minimalActiveRun({
    id: 'terminal-run-2',
    status: 'failed',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-RELEASING-FENCE',
    familyRootTicketOrPr: 'RECOVERY-RELEASING-FENCE',
    taskFile: '/tmp/recovery-releasing-fence/TASK.md',
  });
  const reset: string[] = [];
  const stamped: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'releasing' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    resetSlot: async (slotId: string) => reset.push(slotId),
    resetSlotIf: async (slotId: string) => reset.push(slotId),
    updateSlotStatusIf: async (slotId: string) => stamped.push(slotId),
  } as unknown as RunRecoveryCollaborators;

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, []);
  assert.deepEqual(stamped, ['macwork-ff-2'], 'left alone means stamped, not reset');
});

test('orphan reconcile conditionally holds a stale release without claiming Git completion', async () => {
  const stale = new Date(Date.now() - STALE_RELEASE_RECLAIM_MS - 60_000).toISOString();
  let update:
    | {
        predicate: (row: Readonly<Record<string, unknown>>) => boolean;
        fields: Record<string, unknown>;
      }
    | undefined;
  const row = {
    phase: 'releasing',
    releasing_since: stale,
    release_gateway_instance: 'old',
    current_run_id: 'owner',
    slot_epoch: 3,
  };
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [
        {
          slot: 'macwork-ff-2',
          lifecycle: 'busy',
          phase: 'releasing',
          currentRunId: 'owner',
          slotEpoch: 3,
        },
      ],
    }),
    readSlotField: async (_slotId, field) => Reflect.get(row, field),
    updateSlotStatusIf: async (_slotId, predicate, fields) => {
      update = { predicate, fields };
      return predicate(row);
    },
  });
  await reconcileOrphanedSlots(deps);
  assert.ok(update);
  assert.equal(update.fields.lifecycle, 'held');
  assert.equal(update.fields.cleanup_stop_unconfirmed, true);
  assert.equal('current_run_id' in update.fields, false);
  assert.equal(update.predicate(row), true);
  for (const changed of [
    { releasing_since: new Date().toISOString() },
    { release_gateway_instance: 'successor' },
    { current_run_id: 'successor' },
    { slot_epoch: 4 },
    { handoff_run_id: 'incoming' },
    { phase: 'working' },
  ])
    assert.equal(update.predicate({ ...row, ...changed }), false);
});

test('a stale settled blocked owner is held without stopping workers or detaching the run', async () => {
  const stale = new Date(Date.now() - STALE_RELEASE_RECLAIM_MS - 60_000).toISOString();
  const blocked = minimalActiveRun({
    id: 'blocked-archive',
    status: 'blocked',
    steps: [{ name: 'monitor', status: 'done' }],
  });
  const held: string[] = [];
  const deps = (owner: Run, phase: string) =>
    orphanCollaborators({
      listRuns: () => ({ runs: [owner] }),
      loadFleetStatus: async () => ({
        slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase, currentRunId: owner.id }],
      }),
      readSlotField: async (_slotId, field) =>
        field === 'current_run_id' ? owner.id : field === 'releasing_since' ? stale : undefined,
      getRun: () => owner,
      updateSlotStatusIf: async (slotId, predicate, fields) => {
        if (!predicate({ phase, current_run_id: owner.id, releasing_since: stale })) return false;
        assert.equal(fields.lifecycle, 'held');
        held.push(slotId);
        return true;
      },
    });
  await reconcileOrphanedSlots(
    deps({ ...blocked, steps: [{ name: 'monitor', status: 'running' }] }, 'releasing'),
  );
  await reconcileOrphanedSlots(deps(blocked, 'pr-watch'));
  assert.deepEqual(held, []);
  await reconcileOrphanedSlots(deps(blocked, 'releasing'));
  assert.deepEqual(held, ['macwork-ff-2']);
  assert.equal(blocked.slotId, 'macwork-ff-2', 'metadata hold preserves the run owner');
});

test('holding an interrupted release does not prevent cleanup of an unrelated orphan', async () => {
  const stale = new Date(Date.now() - STALE_RELEASE_RECLAIM_MS - 60_000).toISOString();
  const reset: string[] = [];
  const held: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [
        { slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'releasing' },
        { slot: 'macwork-ff-3', lifecycle: 'busy', phase: 'working' },
      ],
    }),
    readSlotField: async (_slotId, field) => (field === 'releasing_since' ? stale : undefined),
    resetSlotIf: async (slotId, predicate) => {
      if (!predicate({ lifecycle: 'busy', phase: 'working' })) return false;
      reset.push(slotId);
      return true;
    },
    updateSlotStatusIf: async (slotId, predicate, fields) => {
      if (!predicate({ phase: 'releasing', releasing_since: stale })) return false;
      assert.equal(fields.lifecycle, 'held');
      held.push(slotId);
      return true;
    },
  });
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(held, ['macwork-ff-2']);
  assert.deepEqual(reset, ['macwork-ff-3']);
});

test('orphan reconcile leaves a releasing fence that is still young', async () => {
  // Reclaiming a LIVE teardown is the worse of the two errors, so the bound
  // is generous and anything inside it keeps its protection.
  const terminal = minimalActiveRun({
    id: 'terminal-fresh',
    status: 'done',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-FRESH-RELEASE',
    familyRootTicketOrPr: 'RECOVERY-FRESH-RELEASE',
    taskFile: '/tmp/terminal-fresh/TASK.md',
  });
  const reset: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'releasing' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => new Date(Date.now() - 5_000).toISOString(),
    getRun: () => undefined,
    resetSlot: async (slotId: string) => reset.push(slotId),
  } as unknown as RunRecoveryCollaborators;

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, []);
});

test('an unstamped releasing fence is stamped, not reclaimed, so the bound can run', async () => {
  // A fence written before the stamp existed, or whose stamp an older fleet
  // refresh dropped, has unknown age. Unknown must not read as stale, or the
  // first tick after deploy reclaims live teardowns. It must not read as
  // "protected forever" either: that left macpro-mm-4 and macpro-mm-6 fenced
  // with nothing left to clear them. The reconciler starts the clock instead.
  const terminal = minimalActiveRun({
    id: 'terminal-unstamped',
    status: 'done',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-UNSTAMPED',
    familyRootTicketOrPr: 'RECOVERY-UNSTAMPED',
    taskFile: '/tmp/terminal-unstamped/TASK.md',
  });
  const reset: string[] = [];
  const reclaimed: string[] = [];
  const stamps: Array<{
    slotId: string;
    predicate: (slot: Readonly<Record<string, unknown>>) => boolean;
    fields: Record<string, unknown>;
  }> = [];
  let teardownInFlight = false;
  const deps = {
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'releasing' }],
    }),
    isTerminalTeardownInFlight: () => teardownInFlight,
    readSlotField: async () => undefined,
    resetSlot: async (slotId: string) => reset.push(slotId),
    resetSlotIf: async (slotId: string) => reclaimed.push(slotId),
    updateSlotStatusIf: async (
      slotId: string,
      predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      stamps.push({ slotId, predicate, fields });
      return true;
    },
  } as unknown as RunRecoveryCollaborators;

  const before = Date.now();
  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, [], 'no unguarded reset');
  assert.deepEqual(reclaimed, [], 'unknown age is not stale');
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0]!.slotId, 'macwork-ff-2');
  const stampedAt = Date.parse(String(stamps[0]!.fields.releasing_since));
  assert.ok(stampedAt >= before && stampedAt <= Date.now(), 'the clock starts at first sight');
  const { predicate } = stamps[0]!;
  assert.equal(predicate({ phase: 'releasing' }), true, 'the unstamped fence it saw');
  assert.equal(
    predicate({ phase: 'releasing', releasing_since: null }),
    true,
    'an explicit null is as unstamped as a missing key',
  );
  assert.equal(
    predicate({ phase: 'releasing', releasing_since: new Date().toISOString() }),
    false,
    'a release that re-fenced with a real stamp keeps its own clock',
  );
  assert.equal(predicate({ phase: null }), false, 'a fence that cleared is left alone');
  teardownInFlight = true;
  assert.equal(predicate({ phase: 'releasing' }), false, 'a teardown that registered owns it');
});

test('a stamped fence past the bound becomes held on a later tick', async () => {
  // The other half of the unstamped path: once stamped, the existing bound is
  // the only thing that decides, with no special case for where the stamp
  // came from.
  const terminal = minimalActiveRun({
    id: 'terminal-restamped',
    status: 'failed',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-RESTAMPED',
    familyRootTicketOrPr: 'RECOVERY-RESTAMPED',
    taskFile: '/tmp/terminal-restamped/TASK.md',
  });
  const row: Record<string, unknown> = { phase: 'releasing' };
  const reclaimed: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'releasing' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async (_slot: string, field: string) => row[field],
    resetSlot: async () => assert.fail('resetSlot refuses releasing slots'),
    resetSlotIf: async (
      slotId: string,
      predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
    ) => {
      if (!predicate(row)) return false;
      reclaimed.push(slotId);
      return true;
    },
    updateSlotStatusIf: async (
      _slotId: string,
      predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (!predicate(row)) return false;
      Object.assign(row, fields);
      return true;
    },
  });

  await reconcileOrphanedSlots(deps);
  assert.equal(typeof row.releasing_since, 'string', 'first tick stamps');
  assert.deepEqual(reclaimed, []);

  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reclaimed, [], 'inside the bound the fence keeps its protection');

  row.releasing_since = new Date(Date.now() - STALE_RELEASE_RECLAIM_MS - 1_000).toISOString();
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reclaimed, [], 'the backstop never resets the checkout');
  assert.equal(row.lifecycle, 'held');
  assert.equal(row.phase, 'occupied');
  assert.equal(row.cleanup_stop_unconfirmed, true);
});

test('orphan reconcile preserves a persisted occupied workspace without a run owner', async () => {
  const reset: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [
        {
          slot: 'occupied-fixture',
          lifecycle: 'held',
          phase: 'occupied',
          heldReason: 'Foreign worker still alive',
        },
      ],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    retryOccupiedRunSlot: async () => false,
    resetSlot: async (slotId: string) => reset.push(slotId),
  } as unknown as RunRecoveryCollaborators;
  for (let tick = 0; tick < 2; tick++) await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, []);
});

test('orphan reconcile still reclaims a genuinely abandoned slot', async () => {
  // The guard must not turn the reconciler off: a terminal run whose teardown
  // is NOT running — the gateway died mid-release and came back — is exactly
  // what this loop exists to reclaim.
  const terminal = minimalActiveRun({
    id: 'terminal-run-3',
    status: 'done',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-ABANDONED',
    familyRootTicketOrPr: 'RECOVERY-ABANDONED',
    taskFile: '/tmp/recovery-abandoned/TASK.md',
  });
  const reset: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [terminal] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: 'working' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    resetSlotIf: recordOrphanReset(reset, {
      current_run_id: null,
      lifecycle: 'busy',
      phase: 'working',
    }),
    resetSlot: async (slotId: string) => {
      reset.push(slotId);
    },
  });

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, ['macwork-ff-2']);
});

test('orphan reconcile leaves a busy slot its live occupant still holds', async () => {
  const running = minimalActiveRun({
    id: 'successor-run',
    status: 'monitoring',
    slotId: 'macwork-ff-2',
    ticketOrPr: 'RECOVERY-GATE-PARK-SUCCESSOR',
    familyRootTicketOrPr: 'RECOVERY-GATE-PARK-SUCCESSOR',
    taskFile: '/tmp/recovery-gate-park-successor/TASK.md',
  });
  const reset: string[] = [];
  const deps = {
    listRuns: () => ({ runs: [running] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: 'macwork-ff-2', lifecycle: 'busy', phase: null }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    resetSlot: async (slotId: string) => reset.push(slotId),
  } as unknown as RunRecoveryCollaborators;

  await reconcileOrphanedSlots(deps);

  assert.deepEqual(reset, []);
});

test('restart does not complete a blocked pipeline that still had progressing or uncertain work', async () => {
  for (const status of ['monitoring', 'reviewing', 'fixing', 'reconciling'] as const) {
    const run = minimalActiveRun({
      status,
      error: 'Gate step blocked',
      ticketOrPr: 'RECOVERY-PROGRESSING-BLOCK',
      familyRootTicketOrPr: 'RECOVERY-PROGRESSING-BLOCK',
      metrics: {
        nudgeCount: 0,
        model: null,
        runner: 'codex',
        runnerSessionId: null,
        runnerSessionPath: null,
        outcome: 'partial',
      },
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'done' },
        { name: 'review', status: 'skipped' },
        { name: 'complete', status: 'skipped' },
        { name: 'human-gate', status: 'skipped' },
        { name: 'finalize', status: 'skipped' },
      ],
    });
    const calls: string[] = [];
    await recoverActiveRuns({
      listRuns: () => ({ runs: [run] }),
      loadFleetStatus: async () => ({
        slots: [{ slot: run.slotId!, lifecycle: 'busy', agent: 'working' }],
      }),
      updateRun: (_id: string, fields: Partial<Run>) => Object.assign(run, fields),
      updateRunStep: () => calls.push('step'),
      broadcast: () => {},
      quarantineLeakedRun: async () => {},
      reconstructStepOutputs: () => null,
      startRun: async () => {
        calls.push('start');
      },
    } as unknown as RunRecoveryCollaborators);
    assert.deepEqual(calls, []);
    assert.equal(run.status, status);
  }
});

test('orphan reconcile retains failed completion resources after restart until operator recovery', async () => {
  const owner = minimalActiveRun({
    id: 'retained-completion',
    status: 'failed',
    slotId: 'retained-slot',
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  });
  const reset: string[] = [];
  const deps = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: owner.slotId!, lifecycle: 'busy', phase: 'completing' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => owner.id,
    getRun: () => owner,
    resetSlotIf: recordOrphanReset(reset, {
      current_run_id: owner.id,
      lifecycle: 'busy',
      phase: 'completing',
    }),
    resetSlot: async (slotId: string) => {
      reset.push(slotId);
    },
  });
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, []);
  owner.status = 'done';
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(reset, [owner.slotId]);
});

test('restart restores a held approval wait before stale review continuation or operator-required recovery', async () => {
  const run = withRecoverableReviewer(
    minimalActiveRun({
      flowType: 'fix-bug',
      status: 'blocked',
      ticketOrPr: 'HELD-APPROVAL-RECOVERY',
      familyRootTicketOrPr: 'HELD-APPROVAL-RECOVERY',
      taskFile: '/tmp/held-approval/TASK.md',
      steps: FLOW_STEPS['fix-bug'].map((name) => ({
        name,
        status: name === 'human-gate' ? 'running' : name === 'finalize' ? 'pending' : 'done',
      })),
      decisions: [
        {
          ...humanGateDecision('held'),
          resolvedAt: '2026-10-15T00:01:00Z',
          resolvedAction: 'approve-publish-unresolved',
          context: { approvalHeldAt: '2026-10-15T00:01:01Z' },
        },
      ],
      engineState: {
        publishGate: {
          reviewSequence: [{ runner: 'grok', model: null, effort: null, mode: 'cold' }],
          reviewRecovery: {
            status: 'operator-required',
            attempts: 1,
            startedAt: '2026-10-15T00:00:00Z',
            updatedAt: '2026-10-15T00:01:00Z',
          },
        },
      },
    }),
  );
  const { deps, calls } = publicationReviewRecoveryDeps(run);
  let waits = 0;
  deps.resumeHeldPublicationGate = async (id) => {
    assert.equal(id, run.id);
    waits++;
  };
  deps.recoverInflightPublicationReviews = async () =>
    assert.fail('held approval cannot restart reviews');
  const before = structuredClone(run);
  await recoverActiveRuns(deps);
  assert.equal(waits, 1);
  assert.deepEqual(calls.replayed, []);
  assert.deepEqual(calls.rearmed, []);
  assert.equal(calls.reconciled, 0);
  assert.deepEqual(run, before);
});

for (const action of ['approve-publish', 'approve-publish-unresolved']) {
  for (const operatorRequired of [false, true]) {
    test(`restart retains ${action} ahead of failed review-fix delivery, operator-required=${operatorRequired}`, async () => {
      const run = minimalActiveRun({
        flowType: 'fix-bug',
        status: 'blocked',
        ticketOrPr: 'APPROVED-RECOVERY',
        familyRootTicketOrPr: 'APPROVED-RECOVERY',
        taskFile: '/tmp/approved-recovery/TASK.md',
        steps: FLOW_STEPS['fix-bug'].map((name) => ({
          name,
          status: name === 'human-gate' ? 'running' : name === 'finalize' ? 'pending' : 'done',
        })),
        decisions: [
          {
            ...humanGateDecision('accepted'),
            resolvedAt: '2026-10-15T00:01:00Z',
            resolvedAction: action,
          },
        ],
        engineState: {
          publishGate: {
            publicationStatus: 'pending_publish',
            approvedPackageHash: 'accepted-package',
            reviews: [
              {
                id: 'failed-fix-delivery',
                source: 'human-gate',
                loopNumber: 1,
                mode: 'cold',
                verdict: 'issues',
                unresolvedCount: 1,
                feedbackSent: false,
                recoveryContinuationPending: true,
                issues: [{ file: 'src/example.ts', description: 'Accepted finding' }],
              },
            ],
            ...(operatorRequired
              ? {
                  reviewRecovery: {
                    status: 'operator-required',
                    attempts: 1,
                    startedAt: '2026-10-15T00:00:00Z',
                    updatedAt: '2026-10-15T00:01:00Z',
                  },
                }
              : {}),
          },
        },
      });
      assert.equal(hasPendingPublicationReviewContinuation(run), true);
      const { deps, calls } = publicationReviewRecoveryDeps(run);
      let resumed = 0;
      deps.resumeHeldPublicationGate = async (id) => {
        assert.equal(id, run.id);
        resumed++;
      };
      deps.recoverInflightPublicationReviews = async () =>
        assert.fail('approval cannot recover old reviews');
      const before = structuredClone(run);
      await recoverActiveRuns(deps);
      assert.equal(resumed, 1);
      assert.deepEqual(calls.replayed, []);
      assert.deepEqual(calls.rearmed, []);
      assert.equal(calls.reconciled, 0);
      assert.deepEqual(run, before);
    });
  }
}

// F316: the ae4598a4 deploy restart caught macpro-audiolab-4's release at its git step, and the
// slot stayed held until an operator retried it. The interrupted recovery now runs once more.
test('restart holds an interrupted recovery, resumes it once, and leaves a failed one held', async () => {
  for (const phase of ['releasing', 'occupied'] as const) {
    const resumed: string[] = [];
    const row: Record<string, unknown> = {
      lifecycle: phase === 'releasing' ? 'busy' : 'held',
      phase,
      workspace_recovery: { id: 'recovery-1', phase: 'fixtures' },
      releasing_since: '2020-01-01T00:00:00Z',
    };
    const deps = orphanCollaborators({
      listRuns: () => ({ runs: [] }),
      loadFleetStatus: async () => ({
        slots: [
          { slot: 'recovery-slot', lifecycle: phase === 'releasing' ? 'busy' : 'held', phase },
        ],
      }),
      readSlotField: async (_slotId, field) => row[field],
      updateSlotStatusIf: async (_slotId, predicate, fields) => {
        if (!predicate(row)) return false;
        Object.assign(row, fields);
        return true;
      },
      resumeInterruptedRecovery: (slotId) => resumed.push(slotId),
    });
    await reconcileOrphanedSlots(deps);
    assert.equal(row.lifecycle, 'held');
    assert.equal(row.phase, 'occupied');
    assert.deepEqual(row.workspace_recovery, { id: 'recovery-1', phase: 'fixtures' });
    // reset/occupied-cleanup dependencies deliberately throw if called.
    assert.deepEqual(resumed, phase === 'releasing' ? ['recovery-slot'] : []);
    // Once only: the hold is no longer a releasing fence, so a later pass leaves it alone.
    await reconcileOrphanedSlots(
      orphanCollaborators({
        ...deps,
        loadFleetStatus: async () => ({
          slots: [{ slot: 'recovery-slot', lifecycle: 'held', phase: 'occupied' }],
        }),
      }),
    );
    assert.deepEqual(resumed, phase === 'releasing' ? ['recovery-slot'] : []);
  }
});

test('startup re-enters a human gate that stopped before presenting a decision (F311)', async () => {
  // ba397e2c: a restart stopped its gate at "Preparing operator decision". With no decision to
  // re-present, recovery kept it as a blocked run and the card never appeared.
  const atGate = (status: Run['status'], overrides: Partial<Run> = {}) =>
    minimalActiveRun({
      status,
      ticketOrPr: 'GATE-PREPARING-RECOVERY',
      familyRootTicketOrPr: 'GATE-PREPARING-RECOVERY',
      taskFile: '/tmp/gate-preparing-recovery/TASK.md',
      steps: FLOW_STEPS['fix-bug'].map((name) => ({
        name,
        status:
          name === 'human-gate'
            ? 'running'
            : name === 'finalize' || name === 'complete'
              ? 'pending'
              : 'done',
        ...(name === 'human-gate'
          ? { detail: 'Preparing operator decision: reconciling workspace' }
          : {}),
      })),
      decisions: [],
      ...overrides,
    });
  // The gate's own reviews leave the status at fixing or reconciling while it prepares.
  for (const status of ['human-gating', 'fixing', 'reconciling', 'review-failed'] as const) {
    const recovered = publicationReviewRecoveryDeps(atGate(status));
    await recoverActiveRuns(recovered.deps);
    assert.deepEqual(recovered.calls.replayed, [atGate(status).id], status);
  }
  // Not only publication gates: a validation dev run's gate re-enters too.
  const validation = publicationReviewRecoveryDeps(
    atGate('human-gating', {
      flowType: 'dev',
      mode: 'validation',
      steps: FLOW_STEPS.dev.map((name) => ({
        name,
        status:
          name === 'human-gate'
            ? 'running'
            : ['complete', 'finalize', 'ci-watch'].includes(name)
              ? 'pending'
              : 'done',
      })),
    }),
  );
  await recoverActiveRuns(validation.deps);
  assert.equal(validation.calls.replayed.length, 1);
  // A blocked run with no decisions stays blocked, gate step or not.
  const blocked = publicationReviewRecoveryDeps(atGate('blocked'));
  await recoverActiveRuns(blocked.deps);
  assert.deepEqual(blocked.calls.replayed, []);
  // The slot's node hasn't reconnected yet, so the replay is refused: the publication-review
  // watcher retries it instead of handing the gate to the operator.
  const offline = publicationReviewRecoveryDeps(atGate('human-gating'), {
    replayError: new Error('Cannot replay human-gate yet: machine macpro is not connected'),
  });
  await recoverActiveRuns(offline.deps);
  assert.deepEqual(offline.calls.rearmed, [
    { runId: atGate('human-gating').id, replayPending: true },
  ]);
  assert.equal(
    offline.calls.updates.some((fields) => JSON.stringify(fields).includes('operator-required')),
    false,
  );
});

function interruptedReleaseDeps() {
  const { deps } = buildPrepareRecoveryDeps(minimalActiveRun(), { killed: false });
  const resumed: string[] = [];
  const orphan = orphanCollaborators({
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [
        { slot: 'orphan', lifecycle: 'held', phase: 'releasing' },
        { slot: 'owned', lifecycle: 'held', phase: 'releasing' },
      ],
    }),
    readSlotField: async () => ({ status: 'running' }),
    updateSlotStatusIf: async () => true,
    resumeInterruptedRecovery: (slot) => {
      resumed.push(slot);
    },
  });
  return { deps: { ...deps, ...orphan }, resumed };
}

test('startup resumes an interrupted release with no active runs before the interval', async () => {
  const { deps, resumed } = interruptedReleaseDeps();
  await recoverActiveRuns(deps);
  assert.deepEqual(resumed, ['orphan', 'owned']);
});

test('reconnect resumes an orphan release, protects an active slot and coalesces startup', async (t) => {
  const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
  const socket = {} as import('ws').WebSocket;
  t.after(() => {
    unregisterByWs(socket);
  });
  const { deps, resumed } = interruptedReleaseDeps();
  const active = minimalActiveRun({ slotId: 'owned', status: 'monitoring' });
  deps.listRuns = () => ({ runs: [active] });
  let finish: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  deps.resumeInterruptedRecovery = (slot) => {
    resumed.push(slot);
    finish!();
  };
  const stop = startOrphanReconciler(deps);
  if (typeof stop === 'function') t.after(stop);
  registerNode('recovery-test', 1, socket);
  await Promise.race([
    done,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Reconnect did not reconcile')), 200);
      timer.unref();
      t.after(() => clearTimeout(timer));
    }),
  ]);
  assert.deepEqual(resumed, ['orphan']);
  await reconcileOrphanedSlots(deps);
  resumed.length = 0;
  let unblock: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const load = deps.loadFleetStatus;
  let reads = 0;
  deps.loadFleetStatus = async () => {
    reads++;
    await blocked;
    return load();
  };
  deps.listRuns = () => ({ runs: [] });
  const startup = recoverActiveRuns(deps);
  registerNode('recovery-test', 2, socket);
  unblock!();
  await startup;
  assert.equal(reads, 1);
  assert.deepEqual(resumed, ['orphan', 'owned']);
});

test('reconnect alone resumes an interrupted release without active runs', async (t) => {
  const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
  const socket = {} as import('ws').WebSocket;
  t.after(() => {
    unregisterByWs(socket);
  });
  const { deps, resumed } = interruptedReleaseDeps();
  let finish: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  deps.resumeInterruptedRecovery = (slot) => {
    resumed.push(slot);
    if (resumed.length === 2) finish!();
  };
  t.after(startOrphanReconciler(deps));
  registerNode('orphan-reconnect-test', 1, socket);
  await Promise.race([
    done,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Reconnect did not reconcile')), 200);
      timer.unref();
      t.after(() => clearTimeout(timer));
    }),
  ]);
  assert.deepEqual(resumed, ['orphan', 'owned']);
});

test('a remote release survives startup until its node reconnects 25 seconds later', async (t) => {
  const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
  const socket = {} as import('ws').WebSocket;
  t.after(() => unregisterByWs(socket));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const { deps } = interruptedReleaseDeps();
  let connected = false;
  const row: Record<string, unknown> = {
    lifecycle: 'held',
    phase: 'releasing',
    workspace_recovery: { status: 'running' },
  };
  const resumed: boolean[] = [];
  deps.absentExecutionNode = async () => (connected ? null : 'late-release-node');
  deps.loadFleetStatus = async () => ({
    slots: [{ slot: 'remote-release', lifecycle: String(row.lifecycle), phase: String(row.phase) }],
  });
  deps.readSlotField = async (_slot, key) => row[key];
  deps.updateSlotStatusIf = async (_slot, predicate, fields) => {
    if (!predicate(row)) return false;
    Object.assign(row, fields);
    return true;
  };
  deps.resumeInterruptedRecovery = () => {
    resumed.push(connected);
    if (connected) row.lifecycle = 'ready';
    else
      setTimeout(() => {
        row.workspace_recovery = { status: 'failed', reason: 'node unavailable' };
      }, 15_000);
  };
  t.after(startOrphanReconciler(deps));
  await recoverActiveRuns(deps);
  t.mock.timers.tick(25_000);
  connected = true;
  registerNode('late-release-node', 1, socket);
  await reconcileOrphanedSlots(deps);
  assert.equal(row.lifecycle, 'ready', 'late reconnect must finish the interrupted release');
  assert.deepEqual(resumed, [true], 'disconnected startup must preserve the retryable fence');
});
