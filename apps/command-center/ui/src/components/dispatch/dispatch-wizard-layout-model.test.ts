import assert from 'node:assert/strict';
import test from 'node:test';

import type { DispatchCandidatesResult, SlotStatus } from '@farmslot/protocol';

import {
  buildExecutionSummary,
  deriveDispatchAdvancedViewState,
  filterDispatchProjects,
  formatTransportHint,
  hasCustomExecutionOptions,
  resolveEffectiveDispatchTransport,
  resolveTargetSlotSummary,
  shouldAutoExpandDispatchAdvanced,
} from './dispatch-wizard-layout-model.js';

type DispatchCandidate = DispatchCandidatesResult['candidates'][number];

const BASE_CUSTOM = {
  model: '',
  effort: '' as const,
  skipPrepare: false,
  prepareProfile: '',
  selectedApp: '',
  domain: '',
  explicitSlot: false,
  reviewSequenceLength: 0,
  selectedTaskTemplateNonDefault: false,
  hasQaInputsOverride: false,
  hasReviewMachineOverride: false,
  hasTemplateError: false,
};

test('filterDispatchProjects shows inline filter only when more than 6 projects exist and keeps selected project visible', () => {
  const small = filterDispatchProjects(['alpha', 'beta', 'gamma'], 'alpha', 'zz');
  assert.equal(small.showFilter, false);
  assert.deepEqual(small.visibleProjects, ['alpha', 'beta', 'gamma']);

  const many = ['proj-1', 'proj-2', 'proj-3', 'proj-4', 'proj-5', 'proj-6', 'proj-7'];
  const unfiltered = filterDispatchProjects(many, 'proj-1', '');
  assert.equal(unfiltered.showFilter, true);
  assert.equal(unfiltered.totalCount, 7);
  assert.equal(unfiltered.visibleProjects.length, 7);

  const filtered = filterDispatchProjects(many, 'proj-1', 'proj-7');
  assert.equal(filtered.showFilter, true);
  assert.deepEqual(filtered.visibleProjects, ['proj-1', 'proj-7']);

  const empty = filterDispatchProjects(many, '', 'no-such-project');
  assert.deepEqual(empty.visibleProjects, []);
});

test('buildExecutionSummary returns the engine apart from the remaining summary chips', () => {
  assert.deepEqual(
    buildExecutionSummary({
      runner: 'claude',
      model: 'opus',
      effort: 'medium',
      transport: 'native',
      flowType: 'dev',
      skipPrepare: false,
      prepareProfile: '',
      domain: '',
      selectedSlotOverride: '',
      explicitSlot: false,
      reviewCount: 0,
    }),
    { engine: { runner: 'claude', model: 'opus' }, details: ['medium', 'Chat', 'Full Prepare'] },
  );

  assert.deepEqual(
    buildExecutionSummary({
      runner: 'codex',
      model: '',
      effort: '',
      transport: 'tmux',
      flowType: 'fix-bug',
      skipPrepare: true,
      prepareProfile: '',
      appLabel: 'mobile',
      domain: 'ios',
      selectedSlotOverride: 'slot-2',
      explicitSlot: true,
      reviewCount: 2,
    }),
    {
      engine: { runner: 'codex', model: '' },
      details: [
        'CLI Terminal',
        'Skip Prepare',
        'app: mobile',
        'domain: ios',
        'slot: slot-2',
        '2 reviews',
      ],
    },
  );
});

test('progressive disclosure stays collapsed by default, auto-expands on custom overrides, and honors user toggles', () => {
  assert.equal(hasCustomExecutionOptions(BASE_CUSTOM), false);
  assert.equal(
    shouldAutoExpandDispatchAdvanced({
      userToggled: false,
      currentExpanded: false,
      persistedExpanded: null,
      customOptions: BASE_CUSTOM,
    }),
    false,
  );

  assert.equal(
    shouldAutoExpandDispatchAdvanced({
      userToggled: false,
      currentExpanded: false,
      persistedExpanded: false,
      customOptions: { ...BASE_CUSTOM, skipPrepare: true },
    }),
    true,
  );

  assert.equal(
    shouldAutoExpandDispatchAdvanced({
      userToggled: false,
      currentExpanded: false,
      persistedExpanded: true,
      customOptions: BASE_CUSTOM,
    }),
    true,
  );

  // Explicit user toggle during session always wins over auto-expand.
  assert.equal(
    shouldAutoExpandDispatchAdvanced({
      userToggled: true,
      currentExpanded: false,
      persistedExpanded: true,
      customOptions: { ...BASE_CUSTOM, model: 'opus' },
    }),
    false,
  );

  const viewState = deriveDispatchAdvancedViewState({
    ...BASE_CUSTOM,
    runner: 'claude',
    transport: 'native',
    transportSource: 'pinned',
    flowType: 'dev',
    selectedSlotOverride: '',
    userToggled: false,
    currentExpanded: false,
    persistedExpanded: null,
  });
  assert.equal(viewState.expanded, false);
  assert.equal(viewState.transportPreferenceHint, 'Pinned by link or baseline');

  // Non-default app selection shows in summary chips and auto-expands advanced drawer.
  const withApp = deriveDispatchAdvancedViewState({
    ...BASE_CUSTOM,
    runner: 'claude',
    transport: 'native',
    transportSource: 'workflow',
    flowType: 'dev',
    selectedApp: 'apps/mobile',
    appLabel: 'mobile',
    selectedSlotOverride: '',
    userToggled: false,
    currentExpanded: false,
    persistedExpanded: null,
  });
  assert.equal(withApp.expanded, true);
  assert.equal(withApp.hasCustomOptions, true);
  assert.ok(withApp.summaryDetails.includes('app: mobile'));
  assert.deepEqual(withApp.summaryEngine, { runner: 'claude', model: '' });
  assert.equal(withApp.transportPreferenceHint, 'Project workflow default');
});

test('resolveEffectiveDispatchTransport enforces precedence and falls back safely without mutating preference', () => {
  // 1. Explicit session override beats URL/baseline pin and workflow default.
  const session = resolveEffectiveDispatchTransport({
    sessionOverride: 'native',
    pinnedTransport: 'tmux',
    preferredTransport: 'tmux',
    workflowDefaultTransport: 'tmux',
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: true,
  });
  assert.equal(session.transport, 'native');
  assert.equal(session.source, 'session');
  assert.equal(formatTransportHint(session.source), 'Selected for this run');

  // 2. Explicit URL/baseline pin overrides workflow default and persisted preference.
  const pinned = resolveEffectiveDispatchTransport({
    pinnedTransport: 'tmux',
    preferredTransport: 'native',
    workflowDefaultTransport: 'native',
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: true,
  });
  assert.equal(pinned.transport, 'tmux');
  assert.equal(pinned.source, 'pinned');
  assert.equal(pinned.fallbackNotice, '');

  // 3. Project workflow default (e.g. review-pr / qa) takes precedence over saved client preference.
  const workflow = resolveEffectiveDispatchTransport({
    preferredTransport: 'tmux',
    workflowDefaultTransport: 'native',
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: true,
  });
  assert.equal(workflow.transport, 'native');
  assert.equal(workflow.source, 'workflow');
  assert.equal(formatTransportHint(workflow.source), 'Project workflow default');

  // 4. Persisted user preference applies when no project workflow default overrides it.
  const preferred = resolveEffectiveDispatchTransport({
    preferredTransport: 'tmux',
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: true,
  });
  assert.equal(preferred.transport, 'tmux');
  assert.equal(preferred.source, 'preference');
  assert.equal(formatTransportHint(preferred.source), 'Saved default for this client');

  // 5. Sensible default prefers native when available and no preference/workflow default exists.
  const autoNative = resolveEffectiveDispatchTransport({
    preferredTransport: null,
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: true,
  });
  assert.equal(autoNative.transport, 'native');
  assert.equal(autoNative.source, 'default');

  // 6. Saved native preference gracefully falls back to tmux when runner does not support native.
  const fallback = resolveEffectiveDispatchTransport({
    preferredTransport: 'native',
    nativeCatalogReady: true,
    nativeWorkerAvailable: false,
    terminalWorkerAvailable: true,
  });
  assert.equal(fallback.transport, 'tmux');
  assert.equal(fallback.source, 'fallback');
  assert.equal(formatTransportHint(fallback.source), 'Fallback for selected runner');
  assert.match(fallback.fallbackNotice, /without changing your default/);

  // 7. Native-only runner forces native even when tmux is preferred.
  const nativeOnly = resolveEffectiveDispatchTransport({
    preferredTransport: 'tmux',
    nativeCatalogReady: true,
    nativeWorkerAvailable: true,
    terminalWorkerAvailable: false,
  });
  assert.equal(nativeOnly.transport, 'native');
  assert.equal(nativeOnly.source, 'fallback');
});

test('resolveTargetSlotSummary handles empty state, review workspace, and candidate slots', () => {
  const empty = resolveTargetSlotSummary({
    flowType: null,
    project: '',
    selectedSlotOverride: '',
    allowAutomaticSlot: false,
    candidates: [],
    dispatchableCandidates: [],
    allProjectSlots: [],
    reviewMachine: '',
  });
  assert.equal(empty.mode, 'empty');

  const review = resolveTargetSlotSummary({
    flowType: 'review-pr',
    project: 'farmslot',
    selectedSlotOverride: '',
    allowAutomaticSlot: false,
    candidates: [],
    dispatchableCandidates: [],
    allProjectSlots: [],
    reviewMachine: 'macwork',
  });
  assert.equal(review.mode, 'review-workspace');
  assert.equal(review.reviewMachineLabel, 'macwork');

  const candidate = {
    slotId: 'slot-1',
    branch: 'main',
    score: 100,
    free: true,
    onMain: true,
    lifecycle: 'ready',
  } as DispatchCandidate;
  const slotMeta = {
    slot: 'slot-1',
    machine: 'macwork',
    platform: 'macos',
    branch: 'main',
  } as SlotStatus;
  const resolved = resolveTargetSlotSummary({
    flowType: 'dev',
    project: 'farmslot',
    selectedSlotOverride: 'slot-1',
    allowAutomaticSlot: false,
    candidates: [candidate],
    dispatchableCandidates: [candidate],
    allProjectSlots: [slotMeta],
    reviewMachine: '',
  });
  assert.equal(resolved.mode, 'slot');
  assert.equal(resolved.slotId, 'slot-1');
  assert.equal(resolved.machine, 'macwork');
  assert.equal(resolved.platform, 'macos');
  assert.equal(resolved.automatic, false);
  assert.equal(resolved.readyCount, 1);
  assert.equal(resolved.totalCount, 1);
});
