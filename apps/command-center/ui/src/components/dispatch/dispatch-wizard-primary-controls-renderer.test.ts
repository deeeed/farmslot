import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

import { DISPATCH_HELP, renderDispatchHelp } from './dispatch-wizard-help.js';
import type { DispatchWizardPrimaryControlsRenderContext } from './dispatch-wizard-primary-controls-renderer.js';
import type { DispatchWizardViewContext } from './dispatch-wizard-view-renderer.js';

mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../shared/slot-prepare-options.js', { namedExports: {} });
mock.module('../shared/execution-template-picker.js', { namedExports: {} });
mock.module('../shared/hydrating-placeholder.js', { namedExports: {} });
mock.module('../queue/dispatch-queue-panel.js', { namedExports: {} });
mock.module('../runs/run-pipeline-mini.js', { namedExports: {} });
mock.module('../shared/slot-choice-list.js', { namedExports: {} });

const { renderDispatchWizardPrimaryControls } =
  await import('./dispatch-wizard-primary-controls-renderer.js');
const { renderDispatchWizardView } = await import('./dispatch-wizard-view-renderer.js');

function makeContext(
  overrides: Partial<DispatchWizardPrimaryControlsRenderContext> = {},
): DispatchWizardPrimaryControlsRenderContext {
  const executionPicker: Pick<ReviewDispatchViewModel, 'selection'> = {
    selection: { runner: 'claude', model: 'claude-sonnet-4-6', effort: null, mode: 'warm' },
  };
  return {
    transport: 'tmux',
    terminalWorkerAvailable: true,
    nativeWorkerAvailable: true,
    nativeCatalogError: '',
    nativeProfileControl: null,
    setTransport: () => undefined,
    ticketId: '',
    matchingProject: false,
    issueType: '',
    autoFlowType: false,
    flowType: 'dev',
    autoProject: '',
    availableProjects: ['farmslot'],
    project: 'farmslot',
    projectApps: [],
    selectedDispatchApp: undefined,
    interstitialContent: null,
    taskTemplateSelector: null,
    executionPicker: executionPicker as ReviewDispatchViewModel,
    executionChanged: () => undefined,
    workflowControls: null,
    skipPrepare: false,
    prepareProfiles: [],
    prepareProfile: '',
    mode: 'interactive',
    devInteractiveProfile: 'lightweight',
    appLabel: (app) => app,
    setTicket: () => undefined,
    submitTicket: () => undefined,
    selectFlowType: () => undefined,
    selectProject: () => undefined,
    setApp: () => undefined,
    setPrepareOptions: () => undefined,
    setDevInteractiveProfile: () => undefined,
    ...overrides,
  };
}

test('dispatch interface control labels tmux as CLI Terminal and native as compact Chat with glyph', () => {
  const tmuxHtml = litText(renderDispatchWizardPrimaryControls(makeContext({ transport: 'tmux' })));
  assert.match(tmuxHtml, /id="worker-interface-label"[^>]*>\s*Interface\s*</);
  assert.doesNotMatch(tmuxHtml, /Worker interface/i);
  assert.match(tmuxHtml, /data-transport="tmux"[\s\S]*CLI Terminal/);
  assert.match(tmuxHtml, /data-transport="native"[\s\S]*<svg[\s\S]*Chat/);
  assert.match(tmuxHtml, /official CLI inside a tmux terminal session/);

  const nativeHtml = litText(
    renderDispatchWizardPrimaryControls(makeContext({ transport: 'native' })),
  );
  assert.match(
    nativeHtml,
    /Farmslot Chat: run the same official runner with structured messages, tools, and approvals inside Farmslot/,
  );
});

test('dispatch help guide uses Interface, CLI Terminal, and Farmslot Chat terminology', () => {
  assert.equal(DISPATCH_HELP.interface.label, 'Interface');
  assert.match(DISPATCH_HELP.interface.text, /CLI Terminal/);
  assert.match(DISPATCH_HELP.interface.text, /Farmslot Chat/);
  assert.match(DISPATCH_HELP.interface.text, /official harness/);

  const helpHtml = litText(renderDispatchHelp());
  assert.match(helpHtml, /<dt>Interface<\/dt>/);
  assert.doesNotMatch(helpHtml, /<dt>Worker interface<\/dt>/);
  assert.match(helpHtml, /<dt>Compare against a run<\/dt>/);
});

test('progressive disclosure collapses advanced controls by default and reveals them when expanded', () => {
  const collapsed = litText(
    renderDispatchWizardPrimaryControls(
      makeContext({ advancedExpanded: false, hasCustomOptions: true }),
    ),
  );
  assert.match(collapsed, /data-testid="dispatch-advanced-toggle"[^>]*aria-expanded=false/);
  assert.match(collapsed, /Customize options/);
  assert.match(collapsed, /Custom/);
  assert.doesNotMatch(collapsed, /data-testid="dispatch-advanced-drawer"/);

  const expanded = litText(
    renderDispatchWizardPrimaryControls(
      makeContext({ advancedExpanded: true, hasCustomOptions: true }),
    ),
  );
  assert.match(expanded, /data-testid="dispatch-advanced-toggle"[^>]*aria-expanded=true/);
  assert.match(expanded, /Hide options/);
  assert.match(expanded, /data-testid="dispatch-advanced-drawer"/);
});

test('project selector shows inline filter input when more than 6 projects exist', () => {
  const few = litText(
    renderDispatchWizardPrimaryControls(makeContext({ availableProjects: ['a', 'b', 'c'] })),
  );
  assert.doesNotMatch(few, /data-testid="dispatch-project-filter"/);

  const many = litText(
    renderDispatchWizardPrimaryControls(
      makeContext({
        availableProjects: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'],
        project: 'p1',
        projectFilter: 'p7',
      }),
    ),
  );
  assert.match(many, /data-testid="dispatch-project-filter"/);
  assert.match(many, /data-testid=dispatch-project-p7/);
  assert.match(many, /data-testid=dispatch-project-p1/);
  assert.doesNotMatch(many, /data-testid=dispatch-project-p2/);
});

function makeViewContext(
  overrides: Partial<DispatchWizardViewContext> = {},
): DispatchWizardViewContext {
  const base = makeContext();
  return {
    ...base,
    advancedExpanded: false,
    hasCustomOptions: false,
    toggleAdvanced: () => undefined,
    summaryParts: ['Claude', 'default model', 'Chat', 'Full Prepare'],
    summaryEngine: { runner: 'claude', model: '' },
    projectFilter: '',
    setProjectFilter: () => undefined,
    hydrating: false,
    bootstrapFailed: false,
    connectionStale: false,
    reviewMachine: '',
    selectedSlotOverride: '',
    explicitSlot: false,
    allowAutomaticSlot: false,
    selectedSlotPlatform: '',
    allProjectSlots: [],
    templateOptions: [],
    templateOptionsLoading: false,
    templateOptionsError: '',
    selectedTaskTemplateFileName: '',
    executionTemplates: null,
    selectedExecutionTemplateId: '',
    domain: '',
    runner: 'claude',
    model: '',
    effort: '',
    profileFitSuggestion: null,
    comparisonLane: false,
    comparisonFamilyId: '',
    comparisonParentRunId: '',
    comparisonBaselineLabel: '',
    variantPreview: '',
    comparisonBranchHint: null,
    comparisonFlow: false,
    comparisonPickerRuns: [],
    comparisonPickerLoading: false,
    comparisonPickerReady: true,
    comparisonPickerError: '',
    comparisonPickerSavedAge: '',
    retryComparisonPicker: () => undefined,
    comparePickerOpen: false,
    comparePickerSearch: '',
    variantCollision: false,
    variantInput: '',
    publicationReviewsEnabled: false,
    reviewPicker: base.executionPicker,
    reviewsChanged: () => undefined,
    publicationReviewQaPreset: null,
    runnerOptions: ['claude', 'codex'],
    loadingCandidates: false,
    candidates: [],
    dispatchableCandidates: [],
    nudgeIntents: new Map(),
    nudgeIntentVersion: 0,
    sameTaskSlot: null,
    dispatching: false,
    activeRunConflict: null,
    error: '',
    candidateRefreshFailed: false,
    queueItems: [],
    setTaskTemplateFileName: () => undefined,
    setExecutionTemplateId: () => undefined,
    previewExecutionTemplate: () => undefined,
    setDomain: () => undefined,
    setMode: () => undefined,
    applySuggestedPrepareProfile: () => undefined,
    openEvals: () => undefined,
    enterComparisonFlow: () => undefined,
    openComparisonPicker: () => undefined,
    onSelectBaselineRun: () => undefined,
    setComparePickerOpen: () => undefined,
    setComparePickerSearch: () => undefined,
    exitComparisonMode: () => undefined,
    setVariantInput: () => undefined,
    candidateDispatchable: () => true,
    pressureOverrideAvailable: () => false,
    beginPressureOverride: () => undefined,
    selectedPressureDecision: null,
    pressureOverrideConfirmed: false,
    pressureOverrideReason: '',
    setPressureOverrideConfirmed: () => undefined,
    setPressureOverrideReason: () => undefined,
    refreshPressureDecision: () => undefined,
    slotSummaryLabel: () => '',
    selectSlot: () => undefined,
    refreshSlots: () => undefined,
    setNudgeIntent: () => undefined,
    dispatchBlocked: () => false,
    dispatchBlockedReason: () => null,
    queueBlocked: () => false,
    queueBlockedReason: () => null,
    canDispatch: () => true,
    validationHint: () => '',
    dispatch: () => undefined,
    addToQueue: () => undefined,
    cancelConflictingRun: () => undefined,
    ...overrides,
  };
}

test('full-width dispatch view renders 2-column layout, right rail, and Compare against a run without Comparison sibling clutter', () => {
  const normal = litText(renderDispatchWizardView(makeViewContext()));
  assert.match(normal, /data-testid="dispatch-layout"/);
  assert.match(normal, /data-testid="dispatch-main"/);
  assert.match(normal, /data-testid="dispatch-context-rail"/);
  assert.match(normal, /data-testid="dispatch-target-summary"/);
  assert.match(normal, /<dispatch-queue-panel/);
  assert.match(normal, /data-testid="dispatch-compare-toggle"[^>]*aria-pressed=false/);
  assert.match(normal, /Compare against a run/);
  assert.doesNotMatch(normal, /Comparison sibling/i);
  assert.doesNotMatch(normal, /Fresh root run/i);
  assert.doesNotMatch(normal, /data-testid="dispatch-comparison-banner"/);

  const comparing = litText(
    renderDispatchWizardView(
      makeViewContext({
        comparisonFlow: true,
        comparisonLane: true,
        comparisonFamilyId: 'fam-12345678',
        comparisonParentRunId: 'run-abcdef12',
        comparisonBaselineLabel: 'PROJ-42',
        variantPreview: 'codex-gpt',
      }),
    ),
  );
  assert.match(comparing, /data-testid="dispatch-compare-toggle"[^>]*aria-pressed=true/);
  assert.match(comparing, /data-testid="dispatch-comparison-banner"/);
  assert.match(comparing, /Comparing against PROJ-42/);
  assert.match(comparing, /Runs a second runner or model on the same ticket\/branch side-by-side/);
  assert.match(comparing, /data-testid="dispatch-comparison-variant"/);
  assert.match(comparing, /data-testid="dispatch-compare-exit"/);
});
