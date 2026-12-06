import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RESOURCE_POSTURE_GATE_CHOICES,
  type ResourcePostureCapabilityState,
  type ResourcePosturePlan,
  type ResourcePostureTransition,
  resourcePostureTransitionBaseline,
  type Run,
  type RunResourcePostureState,
  type RunResourceWait,
} from '../src/index.js';
import {
  canResolveWithPostureChoice,
  dispositionLabel,
  evaluatePostureChoiceForResolve,
  evaluatePostureChoiceWithheldReason,
  evaluatePostureResolveBlock,
  formatPostureTransitionLine,
  formatResourceWaitLine,
  gateChoiceHelp,
  gateChoiceLabel,
  gateParkForDecision,
  initialRunPostureGateState,
  isOperatorWaitPosture,
  observePostureTransition,
  pendingDecisionKey,
  policySourceLabel,
  postureAfterPausedRefresh,
  postureApplyAlert,
  postureCapabilityRow,
  postureChoiceBecameInapplicable,
  postureChoiceForResolve,
  postureChoiceHonored,
  postureChoicesApply,
  postureChoiceWithheldReason,
  postureCountsLine,
  postureGateKey,
  postureGatePreviewLines,
  postureGatePreviewSummary,
  postureGateWithAdoptedTransition,
  postureGateWithResolutionPreserved,
  postureLabel,
  posturePolicyLine,
  postureResolutionFields,
  postureResolveBlock,
  postureResolveBlockReason,
  postureRowStatusLabel,
  postureTransitionAttributed,
  postureTransitionFailuresToShow,
  postureWhileRefreshing,
  rejectionMessage,
  RUN_POSTURE_GATE_CHOICES,
  runPostureGateApplied,
  runPostureGateForContext,
  runPostureGatePreviewFailed,
  runPostureGatePreviewLoaded,
  runPostureGateResponseApplies,
  runPostureGateSelect,
  runPostureHeaderSummary,
  summarizeRunPosture,
  transitionOutcomeLabel,
} from '../src/run-posture/index.js';

function capability(
  overrides: Partial<ResourcePostureCapabilityState> = {},
): ResourcePostureCapabilityState {
  return {
    capabilityId: 'browser-cdp',
    desiredDisposition: 'acquired',
    observedState: 'running',
    policySource: 'framework-default',
    reason: 'required by proof plan',
    releaseEffects: [],
    ...overrides,
  };
}

function postureState(overrides: Partial<RunResourcePostureState> = {}): RunResourcePostureState {
  return {
    posture: 'operator-wait',
    policySource: 'gate-choice',
    capabilities: [capability()],
    workerRetained: true,
    updatedAt: '2026-09-05T10:00:00.000Z',
    ...overrides,
  };
}

function transition(overrides: Partial<ResourcePostureTransition> = {}): ResourcePostureTransition {
  return {
    id: 'op-1',
    posture: 'operator-wait',
    policySource: 'gate-choice',
    requestedAt: '2026-09-05T10:00:00.000Z',
    completedAt: '2026-09-05T10:00:05.000Z',
    outcome: 'applied',
    effects: [],
    progress: { total: 2, completed: 2 },
    failures: [],
    ...overrides,
  };
}

function plan(overrides: Partial<ResourcePosturePlan> = {}): ResourcePosturePlan {
  return {
    runId: 'run-1',
    slotId: 'macpro-ff-1',
    posture: 'operator-wait',
    policySource: 'gate-choice',
    reason: 'operator chose minimize',
    acquire: [],
    retain: [],
    warm: [],
    stop: [],
    effects: [],
    ...overrides,
  };
}

test('resource posture labels, header summary, capability rows, and summaries', () => {
  assert.equal(postureLabel('operator-wait'), 'Operator wait');
  assert.equal(postureLabel('terminal'), 'Terminal');
  assert.equal(postureLabel('parked'), 'Parked');
  assert.equal(postureLabel('active'), 'Active');

  assert.equal(runPostureHeaderSummary({ status: 'error', message: 'offline' }), 'unavailable');
  assert.equal(runPostureHeaderSummary({ status: 'idle' }), 'not read');
  assert.equal(runPostureHeaderSummary({ status: 'loading' }), 'loading');
  assert.equal(
    runPostureHeaderSummary({ status: 'ready', state: postureState() }),
    'Operator wait',
  );

  assert.equal(policySourceLabel('gate-choice'), 'operator gate choice');
  assert.equal(policySourceLabel('run-dispatch'), 'run dispatch config');
  assert.equal(policySourceLabel('project-default'), 'project default');
  assert.equal(policySourceLabel('framework-default'), 'framework default');

  assert.equal(dispositionLabel('acquired'), 'retained');
  assert.equal(dispositionLabel('warm'), 'warm');
  assert.equal(dispositionLabel('stopped'), 'stopped');

  assert.equal(transitionOutcomeLabel('in-progress'), 'in progress');
  assert.equal(transitionOutcomeLabel('idempotent'), 'no change needed');
  assert.equal(transitionOutcomeLabel('partial'), 'partially applied');
  assert.equal(transitionOutcomeLabel('applied'), 'applied');

  assert.equal(postureRowStatusLabel('matches'), 'as intended');
  assert.equal(postureRowStatusLabel('mismatch'), 'does not match intent');
  assert.equal(postureRowStatusLabel('pending'), 'transition in flight');
  assert.equal(postureRowStatusLabel('unproven'), 'not observed');

  assert.equal(
    rejectionMessage({ kind: 'park-ineligible', code: 'gate-held', reason: 'worker active' }),
    'Rejected — the run cannot be parked (gate-held): worker active',
  );
  assert.equal(
    rejectionMessage({
      kind: 'capability-unavailable',
      capabilityId: 'ios-simulator',
      reason: 'offline',
      conflict: { kind: 'host-pressure', reason: 'mem', severity: 'warn', queued: false },
    }),
    'Rejected — ios-simulator is unavailable: offline',
  );
  assert.equal(
    rejectionMessage({ kind: 'invalid-request', reason: 'bad choice' }),
    'Rejected — bad choice',
  );

  const row = postureCapabilityRow(
    capability({
      capabilityId: 'ios-simulator',
      target: { platform: 'ios', simulator: 'SIM-2' },
      lastCheckedAt: '2026-09-05T10:01:00.000Z',
    }),
  );
  assert.equal(row.targetLabel, 'platform=ios, simulator=SIM-2');
  assert.equal(row.lastCheckedAt, '2026-09-05T10:01:00.000Z');
  assert.equal(row.rowStatusLabel, 'as intended');

  const summary = summarizeRunPosture(
    postureState({
      gateChoice: 'minimize',
      waitPolicy: 'free-slot',
      capabilities: [
        capability({
          capabilityId: 'metro',
          desiredDisposition: 'stopped',
          observedState: 'stopped',
          cleanupFailure: 'stop exited 1',
        }),
      ],
      lastTransition: transition({
        outcome: 'partial',
        failures: [
          { capabilityId: 'metro', reason: 'stop exited 1' },
          { capabilityId: 'chrome', reason: 'still running' },
        ],
      }),
    }),
  );
  assert.equal(
    posturePolicyLine(summary),
    'policy from operator gate choice · choice minimize · dispatch preset free-slot',
  );
  assert.deepEqual(
    summary.unreportedFailures.map((f) => f.capabilityId),
    ['chrome'],
  );
  assert.deepEqual(postureTransitionFailuresToShow(summary), summary.unreportedFailures);
  assert.equal(
    postureCountsLine({ retained: 1, warm: 0, stopped: 2, failed: 1, unresolved: 0 }),
    '1 retained · 0 warm · 2 stopped · 1 failed',
  );
  assert.equal(
    postureCountsLine({ retained: 1, warm: 0, stopped: 2, failed: 1, unresolved: 2 }),
    '1 retained · 0 warm · 2 stopped · 1 failed · 2 unresolved',
  );
});

test('resourceWaitLine and transition line support compact and detailed styles, plus refresh helpers', () => {
  const queued: RunResourceWait = {
    capabilityId: 'recording',
    claimId: 'capture-helper',
    scope: 'fleet',
    phase: 'queued',
    blockingOwner: { runId: 'run-holder' },
    queuedLeaseId: 'lease-1',
    position: 2,
    since: '2026-09-05T10:01:00.000Z',
    reason: 'claimed',
  };
  assert.match(
    formatResourceWaitLine(queued, 'compact'),
    /Waiting for recording · position 2 for 'capture-helper' \(fleet\) · held by run-holder/,
  );
  assert.match(
    formatResourceWaitLine(queued, 'detailed'),
    /position 2 in the queue for 'capture-helper' at fleet scope, held by run-holder since 2026-09-05T10:01:00.000Z/,
  );

  const granted: RunResourceWait = { ...queued, phase: 'granted', position: 0 };
  assert.match(formatResourceWaitLine(granted, 'compact'), /^Granted recording · 'capture-helper'/);
  assert.match(
    formatResourceWaitLine(granted, 'detailed'),
    /^Granted recording: 'capture-helper' is reserved at fleet scope since/,
  );

  const tr = transition({
    posture: 'terminal',
    outcome: 'partial',
    progress: { total: 4, completed: 2 },
  });
  assert.equal(
    formatPostureTransitionLine(tr),
    'Last transition to Terminal: partially applied · 2/4 steps',
  );
  assert.equal(
    formatPostureTransitionLine(tr, { includeTimestamp: true }),
    'Last transition to Terminal: partially applied · 2026-09-05T10:00:05.000Z · 2/4 steps',
  );

  const ready = { status: 'ready' as const, state: postureState() };
  assert.equal(postureWhileRefreshing(ready, true).state?.posture, 'operator-wait');
  assert.deepEqual(postureWhileRefreshing(ready, false), { status: 'loading' });
  assert.equal(postureAfterPausedRefresh(postureWhileRefreshing(ready, true)).status, 'ready');
  assert.equal(postureAfterPausedRefresh(postureWhileRefreshing(ready, false)).status, 'idle');
});

test('gate choices, keys, honored check, preview lines/summary, and resolution guards', () => {
  assert.deepEqual([...RUN_POSTURE_GATE_CHOICES], [...RESOURCE_POSTURE_GATE_CHOICES]);
  for (const choice of RUN_POSTURE_GATE_CHOICES) {
    assert.ok(gateChoiceLabel(choice).length > 0);
    assert.ok(gateChoiceHelp(choice).length > 0);
  }

  assert.equal(postureGateKey('run-1', 'dec-a'), 'run-1:dec-a');
  assert.equal(postureGateKey('run-1', null), '');
  const runFixture: Pick<Run, 'id' | 'decisions' | 'park'> = {
    id: 'run-1',
    decisions: [
      {
        id: 'b',
        type: 'monitor_interactive_handoff',
        title: 'B',
        description: '',
        actions: [],
        createdAt: '2026-09-05T10:00:00.000Z',
      },
      {
        id: 'a',
        type: 'monitor_interactive_handoff',
        title: 'A',
        description: '',
        actions: [],
        createdAt: '2026-09-05T10:00:00.000Z',
      },
      {
        id: 'done',
        type: 'monitor_interactive_handoff',
        title: 'D',
        description: '',
        actions: [],
        createdAt: '2026-09-05T10:00:00.000Z',
        resolvedAt: '2026-09-05T10:01:00.000Z',
      },
    ],
  };
  assert.equal(pendingDecisionKey(runFixture), 'run-1:a,b');
  assert.equal(gateParkForDecision(runFixture), null);

  assert.equal(isOperatorWaitPosture('operator-wait'), true);
  assert.equal(isOperatorWaitPosture('active'), false);
  assert.equal(postureChoicesApply({ canForwardChoice: true, runPosture: 'operator-wait' }), true);
  assert.equal(
    postureChoicesApply({ canForwardChoice: false, runPosture: 'operator-wait' }),
    false,
  );

  assert.equal(postureChoiceHonored(plan({ policySource: 'gate-choice' }), 'minimize'), true);
  assert.equal(
    postureChoiceHonored(plan({ policySource: 'project-default' }), 'project-default'),
    true,
  );
  assert.equal(
    postureChoiceHonored(
      plan({ posture: 'active', policySource: 'framework-default' }),
      'project-default',
    ),
    false,
  );
  assert.equal(
    postureChoiceHonored(
      plan({ posture: 'active', policySource: 'run-dispatch' }),
      'project-default',
    ),
    true,
  );

  const previewed = plan({
    acquire: [capability({ capabilityId: 'a', reason: 'need' })],
    stop: [capability({ capabilityId: 'b', reason: 'cost' })],
  });
  assert.deepEqual(
    postureGatePreviewLines(previewed).map((l) => `${l.action}:${l.capabilityId}`),
    ['acquire:a', 'stop:b'],
  );
  assert.equal(
    postureGatePreviewSummary(previewed),
    'Operator wait via operator gate choice — 1 to acquire · 1 stopped',
  );
  assert.equal(
    postureGatePreviewSummary(plan({ rejection: { kind: 'invalid-request', reason: 'nope' } })),
    'Operator wait via operator gate choice — nothing applied',
  );

  const rejectedPlan = plan({
    posture: 'parked',
    rejection: { kind: 'park-ineligible', code: 'gate-held', reason: 'not eligible' },
  });
  const atWait = { canForwardChoice: true, runPosture: 'operator-wait' as const };
  const customBlock = evaluatePostureResolveBlock(
    { choice: 'free-slot', status: 'ready', plan: rejectedPlan },
    atWait,
    { rejectionLead: 'The Gateway rejected this choice, so pick another.' },
  );
  assert.equal(customBlock.kind, 'rejected');
  assert.match(customBlock.message, /The Gateway rejected this choice/);
  assert.equal(
    evaluatePostureChoiceForResolve(
      { choice: 'free-slot', status: 'ready', plan: rejectedPlan },
      atWait,
    ),
    undefined,
  );
  assert.match(
    evaluatePostureChoiceWithheldReason('free-slot', {
      canForwardChoice: false,
      runPosture: 'operator-wait',
    }) ?? '',
    /cannot carry a posture choice/,
  );

  assert.equal(
    postureChoiceBecameInapplicable({ choice: 'minimize', status: 'ready', runPosture: 'active' }),
    true,
  );
  assert.equal(
    postureChoiceBecameInapplicable({ choice: 'minimize', status: 'ready', runPosture: undefined }),
    false,
  );

  const tr = transition({ id: 'op-2', gateChoice: 'minimize' });
  const baseline = resourcePostureTransitionBaseline(undefined, 'minimize');
  assert.equal(postureTransitionAttributed(baseline, tr), true);
  const preserved = postureGateWithResolutionPreserved(
    { appliedTransition: tr, appliedTransitionAttributed: true, reconciliationPending: false },
    { choice: 'minimize', status: 'loading' as const },
  );
  assert.deepEqual(postureResolutionFields(preserved), {
    appliedTransition: tr,
    appliedTransitionAttributed: true,
    reconciliationPending: false,
  });
  const adopted = postureGateWithAdoptedTransition({ reconciliationPending: true }, tr, true);
  assert.equal(adopted.reconciliationPending, false);
  assert.equal(adopted.appliedTransition?.id, 'op-2');
});

test('request-scoped gate state machine and transition observer preserve invariants', async () => {
  const atWait = { canForwardChoice: true, runPosture: 'operator-wait' as const };
  const bound = runPostureGateForContext(initialRunPostureGateState(), {
    gateKey: 'run-1:a',
    ...atWait,
  });
  const selected = runPostureGateSelect(bound, 'minimize', atWait);
  assert.equal(selected.choice, 'minimize');
  assert.equal(selected.status, 'loading');
  assert.equal(postureResolveBlock(selected, atWait).kind, 'pending');
  assert.equal(canResolveWithPostureChoice(selected, atWait), false);
  assert.equal(postureChoiceForResolve(selected, atWait), undefined);

  const ready = runPostureGatePreviewLoaded(selected, {
    gateKey: selected.gateKey,
    requestId: selected.requestId,
    ...atWait,
    plan: plan(),
  });
  assert.equal(ready.status, 'ready');
  assert.equal(postureResolveBlockReason(ready, atWait), null);
  assert.equal(postureChoiceForResolve(ready, atWait), 'minimize');
  assert.equal(postureChoiceWithheldReason(ready, atWait), null);
  assert.match(
    postureChoiceWithheldReason(ready, { canForwardChoice: true, runPosture: undefined }) ?? '',
    /Resource posture is unknown/,
  );

  const failed = runPostureGatePreviewFailed(selected, {
    gateKey: selected.gateKey,
    requestId: selected.requestId,
    ...atWait,
    message: 'timeout',
  });
  assert.equal(postureResolveBlock(failed, atWait).kind, 'request-failed');

  const applied = runPostureGateApplied(ready, transition({ id: 'op-applied' }));
  const nextGate = runPostureGateForContext(applied, { gateKey: 'run-1:b', ...atWait });
  assert.equal(nextGate.choice, null);
  assert.equal(nextGate.appliedTransition?.id, 'op-applied');

  const baseline = resourcePostureTransitionBaseline(
    postureState({ lastTransition: transition({ id: 'op-old' }) }),
    'minimize',
  );
  const observed = await observePostureTransition(
    baseline,
    async () =>
      postureState({
        recentTransitions: [
          transition({ id: 'op-new', gateChoice: 'minimize', outcome: 'applied' }),
          transition({ id: 'op-old' }),
        ],
      }),
    { attempts: 2, delayMs: 1, wait: async () => {} },
  );
  assert.equal(observed.status, 'observed');
  assert.equal(postureApplyAlert(observed, 'minimize'), null);

  const unreadable = await observePostureTransition(
    baseline,
    async () => {
      throw 'non-error string failure';
    },
    { attempts: 1, delayMs: 1, wait: async () => {} },
  );
  assert.deepEqual(unreadable, { status: 'unreadable', message: 'non-error string failure' });
  assert.equal(postureApplyAlert(unreadable, 'minimize')?.title, 'Resource posture unknown');

  // Stale posture between request and response is rejected.
  assert.equal(
    runPostureGateResponseApplies(selected, {
      gateKey: selected.gateKey,
      requestId: selected.requestId,
      canForwardChoice: true,
      runPosture: 'active',
    }),
    false,
  );

  // Unknown posture keeps selection; known non-wait posture clears it.
  const keptOnUnknown = runPostureGateForContext(selected, {
    gateKey: selected.gateKey,
    canForwardChoice: true,
    runPosture: undefined,
  });
  assert.equal(keptOnUnknown, selected);
  const clearedOnActive = runPostureGateForContext(selected, {
    gateKey: selected.gateKey,
    canForwardChoice: true,
    runPosture: 'active',
  });
  assert.equal(clearedOnActive.choice, null);

  // Default rejection lead phrasing.
  const defaultBlock = evaluatePostureResolveBlock(
    {
      choice: 'free-slot',
      status: 'ready',
      plan: plan({
        posture: 'parked',
        rejection: { kind: 'park-ineligible', code: 'gate-held', reason: 'not eligible' },
      }),
    },
    atWait,
  );
  assert.equal(defaultBlock.kind, 'rejected');
  assert.match(defaultBlock.message, /The Gateway will not apply this choice/);

  // Transient pause errors are waited through and bounded wait settles as pending.
  const pausedErr = new Error('app backgrounded');
  let transientAttempts = 0;
  const pendingAfterTransient = await observePostureTransition(
    baseline,
    async () => {
      transientAttempts += 1;
      throw pausedErr;
    },
    {
      attempts: 2,
      delayMs: 1,
      wait: async () => {},
      isTransient: (err) => err === pausedErr,
    },
  );
  assert.equal(transientAttempts, 2);
  assert.deepEqual(pendingAfterTransient, { status: 'pending' });
  assert.equal(
    postureApplyAlert(pendingAfterTransient, 'minimize')?.title,
    'Resource posture pending',
  );
});
