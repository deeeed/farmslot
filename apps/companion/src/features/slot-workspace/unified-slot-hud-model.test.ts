import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeSessionInfo,
  RecipeRunArtifactGroup,
  Run,
  RunDecision,
  SlotStatus,
} from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';

import { decisionEvidenceRouteParams, resolveRunCardHref } from './run-card-href';
import {
  availableSlotWorkspaceViewModes,
  buildUnifiedSlotHudModel,
  deriveSlotBlockedAlert,
  formatRecordedRunSpend,
  hasDirectWorkerNativeTarget,
  mergeSlotInspectorArtifacts,
  parseSlotWorkspaceModeParam,
  resolveSlotConversationMode,
  resolveSlotExecutionNodeId,
  resolveSlotWorkspaceViewMode,
} from './unified-slot-hud-model';

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'macwork-ff-1',
    machine: 'macwork',
    platform: 'ios',
    project: 'metamask-mobile',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    branch: 'feat/unified-slot',
    repo: '/Users/dev/slots/macwork-ff-1',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    currentRunId: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'codex',
    model: 'gpt-5.2-codex',
    deviceName: 'iPhone 16 Pro',
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-42',
    familyId: 'fam-1',
    project: 'metamask-mobile',
    flowType: 'feature',
    ticketOrPr: 'PR #2698',
    status: 'monitoring',
    slotId: 'macwork-ff-1',
    branch: 'feat/unified-slot',
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:15:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'running' },
      { name: 'human-gate', status: 'pending' },
    ],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'gpt-5.2-codex',
      runner: 'codex',
    },
    ...overrides,
  } as Run;
}

function makeNativeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-standalone-1',
    generation: 'gen-1',
    hostPid: 1234,
    processStopped: false,
    runner: 'codex',
    model: 'gpt-5.2-codex',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    profileId: 'personal',
    cwd: '/Users/dev/slots/macwork-ff-1',
    executable: '/usr/local/bin/codex',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

function makeRecipeGroup(overrides: Partial<RecipeRunArtifactGroup> = {}): RecipeRunArtifactGroup {
  return {
    id: 'recipe-1',
    label: 'Recipe QA',
    groupKind: 'live-run',
    status: 'pass',
    promoted: true,
    isStale: false,
    source: 'recipe-run-live',
    recipeRunId: 'recipe-1',
    artifactRoot: '/tmp/artifacts/recipe-1',
    artifactManifest: [
      { path: 'artifacts/after-home.png', purpose: 'screenshot', sha256: 'sha-recipe-after' },
      { path: 'artifacts/summary.md', purpose: 'report' },
    ],
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    selectionReason: 'latest-run',
    ...overrides,
  };
}

test('idle dispatchable slot collapses HUD to idle mode with Start Run enabled and terminal default', () => {
  const slot = makeSlot({
    branch: 'main',
    currentRunId: null,
    lifecycle: 'ready',
    dispatchable: true,
  });
  const model = buildUnifiedSlotHudModel({
    slotId: slot.slot,
    slot,
    run: null,
    boundRunId: null,
  });

  assert.equal(model.mode, 'idle');
  assert.equal(model.statusKind, 'idle');
  assert.equal(model.canStartRun, true);
  assert.equal(model.pinnedHistoricalRun, false);
  assert.equal(model.phaseLabel, 'Idle');
  assert.equal(model.branch, 'main');
  assert.equal(model.stepProgress, null);
  assert.equal(model.formattedSpend, null);
  assert.equal(model.blockedAlert, null);
  assert.equal(model.hasEvidence, false);
  assert.equal(model.defaultConversationMode, 'terminal');
  assert.deepEqual(model.availableModes, { native: false, terminal: true });
  assert.equal(model.defaultSheetTab, 'slot-controls');
  assert.equal(resolveSlotConversationMode(model, 'native'), 'terminal');
});

test('loading, busy, manual, disabled, and non-dispatchable slots never flash Idle or offer Start Run', () => {
  const busyLoading = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ lifecycle: 'busy', currentRunId: 'run-99', taskPhase: 'Validate 2/4' }),
    run: null,
    boundRunId: 'run-99',
    runLoading: true,
  });
  assert.equal(busyLoading.statusKind, 'loading');
  assert.equal(busyLoading.phaseLabel, 'Validate 2/4');
  assert.equal(busyLoading.canStartRun, false);

  const manualSlot = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ lifecycle: 'manual', dispatchable: false }),
    run: null,
    boundRunId: null,
  });
  assert.equal(manualSlot.statusKind, 'unavailable');
  assert.equal(manualSlot.phaseLabel, 'Manual');
  assert.equal(manualSlot.canStartRun, false);

  const disabledSlot = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ lifecycle: 'disabled', enabled: false, dispatchable: false }),
    run: null,
    boundRunId: null,
  });
  assert.equal(disabledSlot.statusKind, 'unavailable');
  assert.equal(disabledSlot.phaseLabel, 'Disabled');
  assert.equal(disabledSlot.canStartRun, false);

  const blockedReadySlot = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ lifecycle: 'ready', enabled: true, dispatchable: false }),
    run: null,
    boundRunId: null,
  });
  assert.equal(blockedReadySlot.statusKind, 'unavailable');
  assert.equal(blockedReadySlot.phaseLabel, 'Blocked');
  assert.equal(blockedReadySlot.canStartRun, false);
});

test('pinned historical slot link stays read-only and never attaches to a successor run terminal', () => {
  const slot = makeSlot({ currentRunId: 'run-B', lifecycle: 'busy' });
  const oldRun = makeRun({ id: 'run-A', status: 'done' });
  const model = buildUnifiedSlotHudModel({
    slotId: slot.slot,
    slot,
    run: oldRun,
    boundRunId: 'run-B',
    requestedRunId: 'run-A',
  });

  assert.equal(model.mode, 'idle');
  assert.equal(model.statusKind, 'historical');
  assert.equal(model.pinnedHistoricalRun, true);
  assert.equal(model.canStartRun, false);
  assert.equal(model.availableModes.terminal, false);
  assert.equal(model.nativeTarget, null);

  // Even if the pinned run moved to another slot and is still active with a live native session,
  // a historical link on the old slot must not attach to live input on its new slot.
  const movedActiveRun = makeRun({
    id: 'run-moved',
    status: 'monitoring',
    slotId: 'macwork-ff-2',
    agentContexts: [
      {
        id: 'ctx-primary',
        runId: 'run-moved',
        slotId: 'macwork-ff-2',
        role: 'primary',
        label: 'Primary Worker',
        status: 'working',
        nativeSession: {
          sessionId: 'sess-live-elsewhere',
          executionNodeId: 'macwork',
          leaseId: 'lease-live',
          commandId: 'cmd-1',
          generation: 'gen-1',
          ownerPrincipalId: 'owner-1',
          acceptedAt: '2026-12-03T08:00:02.000Z',
        },
      },
    ],
  });
  const movedHistoricalModel = buildUnifiedSlotHudModel({
    slotId: slot.slot,
    slot,
    run: movedActiveRun,
    boundRunId: 'run-B',
    requestedRunId: 'run-moved',
  });
  assert.equal(movedHistoricalModel.pinnedHistoricalRun, true);
  assert.equal(movedHistoricalModel.nativeTarget, null);
  assert.equal(movedHistoricalModel.availableModes.native, false);
  assert.equal(movedHistoricalModel.availableModes.terminal, false);
});

test('idle slot matches a live standalone native session in the same checkout while excluding Co-Pilot', () => {
  const slot = makeSlot({
    machine: 'macwork',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    repo: '/Users/dev/slots/macwork-ff-1/',
  });
  const copilotSession = makeNativeSession({
    id: 'sess-copilot',
    executionNodeId: 'local',
    cwd: '/Users/dev/slots/macwork-ff-1',
  });
  const slotSession = makeNativeSession({
    id: 'sess-slot-chat',
    executionNodeId: 'local',
    cwd: '/Users/dev/slots/macwork-ff-1',
    runner: 'claude',
    model: 'opus',
  });

  const model = buildUnifiedSlotHudModel({
    slotId: slot.slot,
    slot,
    run: null,
    boundRunId: null,
    standaloneSessions: [copilotSession, slotSession],
    copilotNativeSession: { sessionId: 'sess-copilot', executionNodeId: 'local' },
  });

  assert.equal(model.mode, 'idle');
  assert.equal(model.defaultConversationMode, 'native');
  assert.deepEqual(model.availableModes, { native: true, terminal: true });
  assert.equal(model.nativeTarget?.sessionId, 'sess-slot-chat');
  assert.equal(model.nativeTarget?.source, 'standalone-session');
  assert.equal(resolveSlotConversationMode(model, 'terminal'), 'terminal');
  assert.equal(resolveSlotConversationMode(model, 'auto'), 'native');
});

test('active run surfaces step progress, recorded spend, evidence counts, prefers bound native worker, and preserves selected recipe attempt metadata', () => {
  const slot = makeSlot({ currentRunId: 'run-42', lifecycle: 'busy' });
  const run = makeRun({
    transport: 'native',
    metrics: {
      nudgeCount: 0,
      model: 'gpt-5.2-codex',
      runner: 'codex',
    },
    sessionUsage: [
      {
        role: 'primary',
        runner: 'codex',
        model: 'gpt-5.2-codex',
        runnerSessionId: 'native-worker-1',
        inputTokens: 12000,
        outputTokens: 3200,
        costUsd: 0.421,
        costStatus: 'estimated',
        measuredAt: '2026-12-03T08:15:00.000Z',
        source: 'runner-transcript',
      },
    ],
    output: {
      capturedAt: '2026-12-03T08:15:00.000Z',
      workerFinished: false,
      manifestDigest: 'sha256:manifest-1',
      artifactManifest: [
        { path: 'artifacts/before-home.png', purpose: 'screenshot', sha256: 'sha-run-before' },
        { path: 'artifacts/after-home.png', purpose: 'screenshot', sha256: 'sha-run-after-stale' },
      ],
    },
    agentContexts: [
      {
        id: 'ctx-primary',
        runId: 'run-42',
        slotId: 'macwork-ff-1',
        role: 'primary',
        label: 'Primary Worker',
        status: 'working',
        nativeSession: {
          sessionId: 'sess-worker-99',
          executionNodeId: 'macwork',
          leaseId: 'lease-1',
          commandId: 'cmd-1',
          generation: 'gen-2',
          ownerPrincipalId: 'owner-1',
          acceptedAt: '2026-12-03T08:00:02.000Z',
        },
      },
    ],
  });
  const recipeRuns: RecipeRunArtifactGroup[] = [makeRecipeGroup()];

  assert.equal(hasDirectWorkerNativeTarget({ slot, run, isActiveRun: true }), true);

  const merged = mergeSlotInspectorArtifacts(run, recipeRuns, 'recipe-1');
  const afterHome = merged.find((entry) => entry.path === 'artifacts/after-home.png');
  assert.equal(afterHome?.recipeRunId, 'recipe-1');
  assert.equal(afterHome?.sha256, 'sha-recipe-after');

  // Decision-evidence scope keeps the run manifest's decision artifacts instead of overriding with a promoted attempt.
  const decisionMerged = mergeSlotInspectorArtifacts(run, recipeRuns, null, {
    preferDecisionEvidence: true,
  });
  const decisionAfterHome = decisionMerged.find(
    (entry) => entry.path === 'artifacts/after-home.png',
  );
  assert.equal(decisionAfterHome?.sha256, 'sha-run-after-stale');
  assert.equal(decisionAfterHome?.recipeRunId, undefined);

  assert.equal(resolveSlotExecutionNodeId(slot), 'local');
  assert.equal(
    resolveSlotExecutionNodeId(
      makeSlot({
        machine: 'mini',
        health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
      }),
    ),
    'mini',
  );

  const model = buildUnifiedSlotHudModel({
    slotId: slot.slot,
    slot,
    run,
    boundRunId: 'run-42',
    recipeRuns,
    selectedRecipeRunId: 'recipe-1',
  });

  assert.equal(model.mode, 'active');
  assert.equal(model.runId, 'run-42');
  assert.equal(model.stepProgress?.label, '3/5');
  assert.equal(model.formattedSpend, '$0.42');
  assert.equal(model.evidenceCount, 3);
  assert.equal(model.hasEvidence, true);
  assert.equal(model.blockedAlert, null);
  assert.equal(model.defaultConversationMode, 'native');
  assert.equal(model.nativeTarget?.sessionId, 'sess-worker-99');
  assert.equal(model.nativeTarget?.source, 'run-context');
  assert.equal(model.defaultSheetTab, 'evidence');
});

test('formatRecordedRunSpend never fabricates spend when receipts are absent or unpriced', () => {
  const noUsage = makeRun({
    metrics: { nudgeCount: 0, model: 'codex', runner: 'codex' },
  });
  assert.equal(formatRecordedRunSpend(noUsage), null);

  const unpriced = makeRun({
    metrics: {
      nudgeCount: 0,
      model: 'local',
      runner: 'pi',
    },
    sessionUsage: [
      {
        role: 'primary',
        runner: 'pi',
        model: 'local',
        runnerSessionId: 'sess-unpriced',
        costStatus: 'unpriced',
        pricingScope: 'remote-tmux-pi',
        measuredAt: '2026-12-03T08:15:00.000Z',
        source: 'runner-transcript',
      },
    ],
  });
  assert.equal(formatRecordedRunSpend(unpriced), null);

  const legacyEstimate = makeRun({
    metrics: {
      nudgeCount: 0,
      model: 'sonnet',
      runner: 'claude',
      costEstimate: 0.18,
    },
  });
  assert.equal(formatRecordedRunSpend(legacyEstimate), '~$0.18');
});

test('blocked and human-gating runs emit a single-row blockedAlert with review/resolve CTA and default to gate tab', () => {
  const pendingReadyDecision: RunDecision = {
    id: 'dec-ready-1',
    type: 'engine_human_gate',
    title: 'Ready to publish PR #2698',
    description: 'Review visual evidence before publishing.',
    createdAt: '2026-12-03T08:10:00.000Z',
    actions: [{ id: 'approve_publish', label: 'Approve & Publish', style: 'primary' }],
    payload: {
      kind: 'ready',
      prNumber: 2698,
      repo: 'deeeed/farmslot',
      branch: 'feat/unified-slot',
      workerReport: 'All tests passed.',
      diffStat: { files: 3, additions: 120, deletions: 14 },
    },
  };

  const gatedRun = makeRun({
    status: 'human-gating',
    decisions: [pendingReadyDecision],
  });

  const model = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ currentRunId: gatedRun.id, lifecycle: 'held' }),
    run: gatedRun,
    boundRunId: gatedRun.id,
  });

  assert.equal(model.mode, 'active');
  assert.ok(model.blockedAlert);
  assert.equal(model.blockedAlert.tone, 'warn');
  assert.equal(model.blockedAlert.decisionId, 'dec-ready-1');
  assert.equal(model.blockedAlert.actionLabel, 'Review →');
  assert.equal(model.defaultSheetTab, 'gate');
  assert.ok(model.availableSheetTabs.includes('gate'));

  const blockedErrorRun = makeRun({
    status: 'blocked',
    error: 'Simulator boot timed out',
    decisions: [],
  });
  const blockedAlert = deriveSlotBlockedAlert(blockedErrorRun);
  assert.ok(blockedAlert);
  assert.equal(blockedAlert.reason, 'Simulator boot timed out');
  assert.equal(blockedAlert.actionLabel, 'Inspect →');
  assert.equal(blockedAlert.decisionId, null);
});

test('resolveRunCardHref opens unified slot view for active slot-bound runs and falls back to run workspace for completed or detached runs', () => {
  assert.deepEqual(resolveRunCardHref(makeRun({ id: 'run-live' })), {
    pathname: '/workspace/slot/[slotId]/slot',
    params: { slotId: 'macwork-ff-1', runId: 'run-live' },
  });
  assert.deepEqual(resolveRunCardHref(makeRun({ id: 'run-done', status: 'done' })), {
    pathname: '/workspace/run/[runId]/evidence',
    params: { runId: 'run-done' },
  });
  assert.deepEqual(
    resolveRunCardHref(makeRun({ id: 'run-detached', slotId: null, status: 'slot-finding' })),
    { pathname: '/workspace/run/[runId]/timeline', params: { runId: 'run-detached' } },
  );
});

test('a run link opens on decision evidence only when the run recorded some', () => {
  const decision: RunDecision = {
    id: 'gate',
    type: 'engine_human_gate',
    title: 'Gate',
    description: 'Gate',
    actions: [],
    createdAt: '2026-12-03T08:10:00.000Z',
  };
  const artifacts = {
    steps: [
      {
        name: 'complete',
        status: 'done',
        outputs: { artifactManifest: [{ path: 'evidence/after.png', purpose: 'screenshot' }] },
      },
    ],
  } satisfies Partial<Run>;
  for (const status of ['monitoring', 'done'] as const) {
    assert.equal('recipeRun' in resolveRunCardHref(makeRun({ status })).params, false);
    for (const recorded of [{ decisions: [decision] }, artifacts])
      assert.equal(
        resolveRunCardHref(makeRun({ status, ...recorded })).params.recipeRun,
        DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      );
  }
  assert.deepEqual(decisionEvidenceRouteParams(null), {});
});

test('3-way view mode defaults active runs to timeline, honors explicit chat/native/terminal route params, and preserves idle defaults', () => {
  assert.equal(parseSlotWorkspaceModeParam('timeline'), 'timeline');
  assert.equal(parseSlotWorkspaceModeParam('chat'), 'native');
  assert.equal(parseSlotWorkspaceModeParam('native'), 'native');
  assert.equal(parseSlotWorkspaceModeParam('terminal'), 'terminal');
  assert.equal(parseSlotWorkspaceModeParam(['CHAT', 'timeline']), 'native');
  assert.equal(parseSlotWorkspaceModeParam('unknown'), null);
  assert.equal(parseSlotWorkspaceModeParam(undefined), null);

  const activeWithNative = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ currentRunId: 'run-42', lifecycle: 'busy' }),
    run: makeRun({
      transport: 'native',
      agentContexts: [
        {
          id: 'ctx-1',
          runId: 'run-42',
          slotId: 'macwork-ff-1',
          role: 'primary',
          label: 'Primary Worker',
          status: 'working',
          nativeSession: {
            sessionId: 'sess-1',
            executionNodeId: 'macwork',
            leaseId: 'lease-1',
            commandId: 'cmd-1',
            generation: 'gen-1',
            ownerPrincipalId: 'owner-1',
            acceptedAt: '2026-12-03T08:00:02.000Z',
          },
        },
      ],
    }),
    boundRunId: 'run-42',
  });

  assert.equal(activeWithNative.defaultViewMode, 'timeline');
  assert.deepEqual(availableSlotWorkspaceViewModes(activeWithNative), [
    'timeline',
    'native',
    'terminal',
  ]);
  assert.equal(resolveSlotWorkspaceViewMode(activeWithNative), 'timeline');
  assert.equal(resolveSlotWorkspaceViewMode(activeWithNative, { routeMode: 'chat' }), 'native');
  assert.equal(resolveSlotWorkspaceViewMode(activeWithNative, { routeMode: 'native' }), 'native');
  assert.equal(
    resolveSlotWorkspaceViewMode(activeWithNative, { routeMode: 'terminal' }),
    'terminal',
  );
  // Explicit user tap preference overrides incoming routeMode.
  assert.equal(
    resolveSlotWorkspaceViewMode(activeWithNative, {
      routeMode: 'chat',
      preference: 'timeline',
    }),
    'timeline',
  );

  // Active tmux-only run (no native session) omits Chat from mode list and falls back to timeline if mode=chat.
  const activeTmuxOnly = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ currentRunId: 'run-42', lifecycle: 'busy' }),
    run: makeRun({ transport: 'tmux', agentContexts: [] }),
    boundRunId: 'run-42',
  });
  assert.equal(activeTmuxOnly.defaultViewMode, 'timeline');
  assert.deepEqual(availableSlotWorkspaceViewModes(activeTmuxOnly), ['timeline', 'terminal']);
  assert.equal(resolveSlotWorkspaceViewMode(activeTmuxOnly, { routeMode: 'chat' }), 'timeline');
  assert.equal(resolveSlotWorkspaceViewMode(activeTmuxOnly, { routeMode: 'terminal' }), 'terminal');

  // Idle slot with standalone native session defaults to native, and never selects timeline.
  const idleWithNative = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ currentRunId: null, lifecycle: 'ready' }),
    run: null,
    boundRunId: null,
    standaloneSessions: [makeNativeSession()],
  });
  assert.equal(idleWithNative.defaultViewMode, 'native');
  assert.deepEqual(availableSlotWorkspaceViewModes(idleWithNative), ['native', 'terminal']);
  assert.equal(resolveSlotWorkspaceViewMode(idleWithNative, { routeMode: 'timeline' }), 'native');
  assert.equal(resolveSlotWorkspaceViewMode(idleWithNative, { routeMode: 'terminal' }), 'terminal');

  // Idle slot without native session defaults to terminal.
  const idleTerminalOnly = buildUnifiedSlotHudModel({
    slotId: 'macwork-ff-1',
    slot: makeSlot({ currentRunId: null, lifecycle: 'ready' }),
    run: null,
    boundRunId: null,
  });
  assert.equal(idleTerminalOnly.defaultViewMode, 'terminal');
  assert.deepEqual(availableSlotWorkspaceViewModes(idleTerminalOnly), ['terminal']);
  assert.equal(
    resolveSlotWorkspaceViewMode(idleTerminalOnly, { routeMode: 'chat', preference: 'timeline' }),
    'terminal',
  );
});
