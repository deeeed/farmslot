import { html, nothing } from 'lit';

import type {
  DevInteractiveProfile,
  DispatchCandidatesResult,
  ExecutionTemplateCatalogOption,
  ExecutionTemplateOptions,
  FlowType,
  HarnessProfile,
  PressureAdmissionDecision,
  ProfileFitSuggestion,
  QueueItem,
  Run,
  RunListRow,
  SlotStatus,
  WorkerTemplateOption,
} from '@farmslot/protocol';
import { isHeldForResultDecision } from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/execution-template-picker.js';
import '../shared/hydrating-placeholder.js';

import type { EffortLevel } from '../../utils/runner-options.js';

import {
  renderActiveComparisonBanner,
  renderProfileFitBanner,
  renderReplayEntryPoint,
} from './dispatch-wizard-banners-renderer.js';
import { renderDispatchContextRail } from './dispatch-wizard-context-rail-renderer.js';
import type { PrepareProfileOption } from './dispatch-wizard-draft.js';
import { renderDispatchHelp } from './dispatch-wizard-help.js';
import { renderDispatchWizardPrimaryControls } from './dispatch-wizard-primary-controls-renderer.js';
import { renderPublicationReviewConfig } from './dispatch-wizard-publication-review-renderer.js';

export interface DispatchWizardViewContext {
  discoverModels?: boolean;
  transport: 'tmux' | 'native';
  terminalWorkerAvailable?: boolean;
  nativeWorkerAvailable: boolean;
  nativeCatalogError: string;
  nativeProfileControl: unknown;
  setTransport: (transport: 'tmux' | 'native') => void;
  transportFallbackNotice?: string;
  transportPreferenceHint?: string;
  advancedExpanded: boolean;
  hasCustomOptions: boolean;
  toggleAdvanced: () => void;
  summaryEngine: { runner: string; model: string };
  summaryDetails: readonly string[];
  projectFilter: string;
  setProjectFilter: (value: string) => void;
  hydrating: boolean;
  bootstrapFailed: boolean;
  connectionStale: boolean;
  availableProjects: readonly string[];
  ticketId: string;
  matchingProject: boolean;
  issueType: string;
  autoFlowType: boolean;
  flowType: FlowType | null;
  autoProject: string;
  project: string;
  reviewMachine: string;
  selectedSlotOverride: string;
  explicitSlot: boolean;
  allowAutomaticSlot: boolean;
  selectedSlotPlatform: string;
  allProjectSlots: readonly SlotStatus[];
  projectApps: readonly string[];
  selectedDispatchApp: string | undefined;
  templateOptions: readonly WorkerTemplateOption[];
  templateOptionsLoading: boolean;
  templateOptionsError: string;
  selectedTaskTemplateFileName: string;
  executionTemplates: ExecutionTemplateOptions | null;
  selectedExecutionTemplateId: string;
  domain: string;
  runner: string;
  model: string;
  effort: EffortLevel;
  workflowControls: unknown;
  skipPrepare: boolean;
  prepareProfiles: readonly PrepareProfileOption[];
  prepareProfile: string;
  profileFitSuggestion: ProfileFitSuggestion | null;
  recipeCompatibilityControl?: unknown;
  mode: 'interactive' | 'autonomous';
  devInteractiveProfile: DevInteractiveProfile;
  comparisonLane: boolean;
  comparisonFamilyId: string;
  comparisonParentRunId: string;
  comparisonBaselineLabel: string;
  variantPreview: string;
  comparisonBranchHint: string | null;
  comparisonFlow: boolean;
  comparisonPickerRuns: readonly RunListRow[];
  comparisonPickerLoading: boolean;
  comparisonPickerReady: boolean;
  comparisonPickerError: string;
  comparisonPickerSavedAge: string;
  retryComparisonPicker: () => void;
  comparePickerOpen: boolean;
  comparePickerSearch: string;
  variantCollision: boolean;
  variantInput: string;
  publicationReviewsEnabled: boolean;
  reviewPicker: ReviewDispatchViewModel;
  reviewsChanged: () => void;
  executionPicker: ReviewDispatchViewModel;
  harnessProfiles?: Readonly<Record<string, HarnessProfile>>;
  executionChanged: () => void;
  publicationReviewQaPreset: string | null | undefined;
  runnerOptions: readonly string[];
  loadingCandidates: boolean;
  candidates: readonly DispatchCandidatesResult['candidates'][number][];
  dispatchableCandidates: readonly DispatchCandidatesResult['candidates'][number][];
  nudgeIntents: ReadonlyMap<string, 'nudge' | 'fresh'>;
  nudgeIntentVersion: number;
  sameTaskSlot: SlotStatus | null;
  dispatching: boolean;
  activeRunConflict: Pick<Run, 'id' | 'status'> | null;
  error: string;
  candidateRefreshFailed: boolean;
  queueItems: readonly QueueItem[];
  appLabel: (app: string) => string;
  setTicket: (value: string) => void;
  submitTicket: () => void;
  selectFlowType: (flowType: FlowType) => void;
  selectProject: (project: string) => void;
  setApp: (app: string) => void;
  setTaskTemplateFileName: (fileName: string) => void;
  setExecutionTemplateId: (id: string) => void;
  previewExecutionTemplate: (option: ExecutionTemplateCatalogOption, trigger?: HTMLElement) => void;
  setDomain: (domain: string) => void;
  setMode: (mode: 'interactive' | 'autonomous') => void;
  setPrepareOptions: (options: { skipPrepare: boolean; prepareProfile: string }) => void;
  applySuggestedPrepareProfile: (prepareProfile: string) => void;
  setDevInteractiveProfile: (profile: DevInteractiveProfile) => void;
  openEvals: () => void;
  enterComparisonFlow: () => void;
  openComparisonPicker: () => void;
  onSelectBaselineRun: (run: RunListRow) => void;
  setComparePickerOpen: (open: boolean) => void;
  setComparePickerSearch: (value: string) => void;
  exitComparisonMode: () => void;
  setVariantInput: (value: string) => void;
  candidateDispatchable: (candidate: DispatchCandidatesResult['candidates'][number]) => boolean;
  pressureOverrideAvailable: (candidate: DispatchCandidatesResult['candidates'][number]) => boolean;
  beginPressureOverride: (slotId: string, intent?: 'nudge' | 'fresh') => void;
  selectedPressureDecision: PressureAdmissionDecision | null;
  pressureOverrideConfirmed: boolean;
  pressureOverrideReason: string;
  setPressureOverrideConfirmed: (confirmed: boolean) => void;
  setPressureOverrideReason: (reason: string) => void;
  refreshPressureDecision: () => void;
  slotSummaryLabel: (slotId: string) => string;
  selectSlot: (slotId: string) => void;
  refreshSlots: () => void;
  setNudgeIntent: (slotId: string, intent: 'nudge' | 'fresh') => void;
  dispatchBlocked: () => boolean;
  dispatchBlockedReason: () => string | null;
  queueBlocked: () => boolean;
  queueBlockedReason: () => string | null;
  canDispatch: () => boolean;
  validationHint: () => string;
  dispatch: () => void | Promise<void>;
  addToQueue: () => void | Promise<void>;
  cancelConflictingRun: () => void | Promise<void>;
}

export function renderDispatchWizardView(ctx: DispatchWizardViewContext) {
  if (ctx.hydrating && ctx.availableProjects.length === 0) {
    return html`<farm-hydrating message="Loading dispatch options…"></farm-hydrating>`;
  }
  const rehydrating = ctx.hydrating || ctx.bootstrapFailed || ctx.connectionStale;
  return html`
    ${renderDispatchHeader(ctx)} ${renderRehydratingBanner(ctx)}
    <div class="body ${rehydrating ? 'rehydrating' : ''}">
      <div class="dispatch-layout" data-testid="dispatch-layout">
        ${renderDispatchMainColumn(ctx)}
        ${renderDispatchContextRail({
          flowType: ctx.flowType,
          project: ctx.project,
          runner: ctx.runner,
          transport: ctx.transport,
          reviewMachine: ctx.reviewMachine,
          selectedSlotOverride: ctx.selectedSlotOverride,
          allowAutomaticSlot: ctx.allowAutomaticSlot,
          loadingCandidates: ctx.loadingCandidates,
          candidateRefreshFailed: ctx.candidateRefreshFailed,
          candidates: ctx.candidates,
          dispatchableCandidates: ctx.dispatchableCandidates,
          allProjectSlots: ctx.allProjectSlots,
          nudgeIntents: ctx.nudgeIntents,
          nudgeIntentVersion: ctx.nudgeIntentVersion,
          sameTaskSlot: ctx.sameTaskSlot,
          candidateDispatchable: ctx.candidateDispatchable,
          pressureOverrideAvailable: ctx.pressureOverrideAvailable,
          slotSummaryLabel: ctx.slotSummaryLabel,
          selectSlot: ctx.selectSlot,
          refreshSlots: ctx.refreshSlots,
          setNudgeIntent: ctx.setNudgeIntent,
          beginPressureOverride: ctx.beginPressureOverride,
          selectedPressureDecision: ctx.selectedPressureDecision,
          pressureOverrideConfirmed: ctx.pressureOverrideConfirmed,
          pressureOverrideReason: ctx.pressureOverrideReason,
          setPressureOverrideConfirmed: ctx.setPressureOverrideConfirmed,
          setPressureOverrideReason: ctx.setPressureOverrideReason,
          refreshPressureDecision: ctx.refreshPressureDecision,
          queueItems: ctx.queueItems,
        })}
      </div>
    </div>
  `;
}

function renderDispatchHeader(ctx: DispatchWizardViewContext) {
  const comparing = ctx.comparisonFlow || ctx.comparisonLane;
  return html`
    <div class="header">
      <span class="header-title">Dispatch</span>
      <div class="header-actions">
        <button
          type="button"
          class="header-btn ${comparing ? 'active' : ''}"
          data-testid="dispatch-compare-toggle"
          aria-pressed=${String(comparing)}
          title="Run a second runner or model on the same ticket/branch side-by-side"
          @click=${() => (comparing ? ctx.exitComparisonMode() : ctx.enterComparisonFlow())}
        >
          ${comparing ? 'Comparing against a run' : 'Compare against a run'}
        </button>
        ${renderDispatchHelp()}
      </div>
    </div>
  `;
}

function renderDispatchMainColumn(ctx: DispatchWizardViewContext) {
  const comparisonBaselineSelected = Boolean(ctx.comparisonParentRunId || ctx.comparisonLane);
  const showDispatchForm = !ctx.comparisonFlow || comparisonBaselineSelected;
  return html`
    <div class="dispatch-main" data-testid="dispatch-main">
      ${renderActiveComparisonBanner({
        comparisonFlow: ctx.comparisonFlow,
        comparisonLane: ctx.comparisonLane,
        familyId: ctx.comparisonFamilyId,
        parentRunId: ctx.comparisonParentRunId,
        baselineLabel: ctx.comparisonBaselineLabel,
        variantPreview: ctx.variantPreview,
        variantInput: ctx.variantInput,
        variantCollision: ctx.variantCollision,
        branchHint: ctx.comparisonBranchHint,
        pickerOpen: ctx.comparePickerOpen,
        pickerSearch: ctx.comparePickerSearch,
        pickerRuns: ctx.comparisonPickerRuns,
        pickerLoading: ctx.comparisonPickerLoading,
        pickerReady: ctx.comparisonPickerReady,
        pickerError: ctx.comparisonPickerError,
        pickerSavedAge: ctx.comparisonPickerSavedAge,
        retryPicker: ctx.retryComparisonPicker,
        openComparisonPicker: ctx.openComparisonPicker,
        onSelectBaselineRun: ctx.onSelectBaselineRun,
        setPickerOpen: ctx.setComparePickerOpen,
        setPickerSearch: ctx.setComparePickerSearch,
        exitComparisonMode: ctx.exitComparisonMode,
        setVariantInput: ctx.setVariantInput,
      })}
      ${showDispatchForm
        ? html`
            ${renderDispatchWizardPrimaryControls({
              discoverModels: ctx.discoverModels,
              transport: ctx.transport,
              terminalWorkerAvailable: ctx.terminalWorkerAvailable,
              nativeWorkerAvailable: ctx.nativeWorkerAvailable,
              nativeCatalogError: ctx.nativeCatalogError,
              nativeProfileControl: ctx.nativeProfileControl,
              setTransport: ctx.setTransport,
              transportFallbackNotice: ctx.transportFallbackNotice,
              transportPreferenceHint: ctx.transportPreferenceHint,
              advancedExpanded: ctx.advancedExpanded,
              hasCustomOptions: ctx.hasCustomOptions,
              toggleAdvanced: ctx.toggleAdvanced,
              summaryEngine: ctx.summaryEngine,
              summaryDetails: ctx.summaryDetails,
              projectFilter: ctx.projectFilter,
              setProjectFilter: ctx.setProjectFilter,
              ticketId: ctx.ticketId,
              matchingProject: ctx.matchingProject,
              issueType: ctx.issueType,
              autoFlowType: ctx.autoFlowType,
              flowType: ctx.flowType,
              autoProject: ctx.autoProject,
              availableProjects: ctx.availableProjects,
              project: ctx.project,
              projectApps: ctx.projectApps,
              selectedDispatchApp: ctx.selectedDispatchApp,
              interstitialContent: renderProfileFitBanner({
                profileFit: ctx.profileFitSuggestion,
                prepareProfile: ctx.prepareProfile,
                explicitSlot: ctx.explicitSlot,
                applySuggestedPrepareProfile: ctx.applySuggestedPrepareProfile,
              }),
              taskTemplateSelector:
                ctx.flowType === 'review-pr' || ctx.flowType === 'qa'
                  ? nothing
                  : renderTaskTemplateSelector(ctx),
              recipeCompatibilityControl: ctx.recipeCompatibilityControl,
              publicationReviewControl: renderPublicationReviewConfig({
                enabled: ctx.publicationReviewsEnabled,
                viewModel: ctx.reviewPicker,
                qaPreset: ctx.publicationReviewQaPreset,
                changed: ctx.reviewsChanged,
              }),
              replayEntryPoint: renderReplayEntryPoint({
                flowType: ctx.flowType,
                openEvals: ctx.openEvals,
              }),
              executionPicker: ctx.executionPicker,
              harnessProfiles: ctx.harnessProfiles,
              executionChanged: ctx.executionChanged,
              workflowControls: ctx.workflowControls,
              skipPrepare: ctx.skipPrepare,
              prepareProfiles: ctx.prepareProfiles,
              prepareProfile: ctx.prepareProfile,
              mode: ctx.mode,
              devInteractiveProfile: ctx.devInteractiveProfile,
              appLabel: ctx.appLabel,
              setTicket: ctx.setTicket,
              submitTicket: ctx.submitTicket,
              selectFlowType: ctx.selectFlowType,
              selectProject: ctx.selectProject,
              setApp: ctx.setApp,
              setPrepareOptions: ctx.setPrepareOptions,
              setDevInteractiveProfile: ctx.setDevInteractiveProfile,
            })}
            ${renderActionFooter(ctx)}
          `
        : nothing}
    </div>
  `;
}

function renderRehydratingBanner(ctx: DispatchWizardViewContext) {
  return ctx.bootstrapFailed
    ? html`<div class="rehydrating-banner">
        Fleet refresh failed… cached slot availability is shown, dispatch stays paused
      </div>`
    : ctx.connectionStale
      ? html`<div class="rehydrating-banner">
          Gateway disconnected… cached slot availability is shown, dispatch stays paused
        </div>`
      : ctx.hydrating
        ? html`<div class="rehydrating-banner">
            Reconnecting… refreshing slot availability before dispatch resumes
          </div>`
        : nothing;
}

function renderTaskTemplateSelector(ctx: DispatchWizardViewContext) {
  if (!ctx.project || !ctx.flowType) return nothing;
  if (ctx.templateOptionsLoading && !ctx.executionTemplates && ctx.templateOptions.length === 0) {
    return html`<div class="config-group template-selector-loading" aria-busy="true">
      <div class="section-label">Task template</div>
      <div class="section-help">Loading template versions...</div>
    </div>`;
  }
  if (ctx.templateOptionsError) {
    return html`<div class="config-group">
      <div class="section-label">Task template</div>
      <div class="error-inline">${ctx.templateOptionsError}</div>
    </div>`;
  }
  if (ctx.executionTemplates) {
    return html`<div
      class="template-selector-region ${ctx.templateOptionsLoading ? 'refreshing' : ''}"
      aria-busy=${ctx.templateOptionsLoading ? 'true' : 'false'}
    >
      <div class="config-group">
        <div class="section-label">Execution template</div>
        <execution-template-picker
          .catalog=${ctx.executionTemplates}
          .selectedId=${ctx.selectedExecutionTemplateId}
          .domain=${ctx.domain}
          .mode=${ctx.mode}
          .flow=${ctx.flowType ?? ''}
          .platform=${ctx.selectedSlotPlatform ?? ''}
          .loading=${ctx.templateOptionsLoading}
          @template-select=${(event: CustomEvent<{ id: string }>) =>
            ctx.setExecutionTemplateId(event.detail.id)}
          @domain-change=${(event: CustomEvent<{ domain: string }>) =>
            ctx.setDomain(event.detail.domain)}
          @mode-change=${(event: CustomEvent<{ mode: 'interactive' | 'autonomous' }>) =>
            ctx.setMode(event.detail.mode)}
          @template-preview=${(
            event: CustomEvent<{ option: ExecutionTemplateCatalogOption; trigger?: HTMLElement }>,
          ) => ctx.previewExecutionTemplate(event.detail.option, event.detail.trigger)}
        ></execution-template-picker>
      </div>
    </div>`;
  }
  if (ctx.templateOptions.length <= 1) return nothing;
  const setTaskTemplateWhenReady = (fileName: string): void => {
    if (!ctx.templateOptionsLoading) ctx.setTaskTemplateFileName(fileName);
  };
  return html`
    <div
      class="config-group ${ctx.templateOptionsLoading ? 'refreshing' : ''}"
      aria-busy=${ctx.templateOptionsLoading ? 'true' : 'false'}
    >
      <div class="section-label">Task template</div>
      <div class="pill-row">
        ${ctx.templateOptions.map(
          (option) => html`
            <button
              type="button"
              class="pill ${ctx.selectedTaskTemplateFileName === option.fileName ? 'selected' : ''}"
              title=${option.fileName}
              aria-disabled=${ctx.templateOptionsLoading}
              @click=${() => setTaskTemplateWhenReady(option.fileName)}
            >
              ${option.isDefault ? 'default' : option.label}
            </button>
          `,
        )}
      </div>
      <div class="section-help">
        Render-only for this run; project templates are not modified. Interactive template variants
        set interactive mode.
      </div>
    </div>
  `;
}

function renderActionFooter(ctx: DispatchWizardViewContext) {
  return html`
    <div class="actions actions--sticky" data-testid="dispatch-actions">
      <button
        type="button"
        class="btn primary"
        data-testid="dispatch-submit"
        ?disabled=${ctx.dispatchBlocked()}
        title=${ctx.dispatchBlockedReason() ?? ''}
        @click=${() => ctx.dispatch()}
      >
        ${ctx.dispatching ? 'Dispatching...' : 'Dispatch'}
      </button>
      <button
        type="button"
        class="btn"
        data-testid="dispatch-queue"
        ?disabled=${ctx.queueBlocked()}
        title=${ctx.queueBlockedReason() ?? ''}
        @click=${() => ctx.addToQueue()}
      >
        Queue
      </button>
      <span class="spacer"></span>
      ${renderActionMessage(ctx)}
    </div>
  `;
}

function renderActionMessage(ctx: DispatchWizardViewContext) {
  return ctx.comparisonFlow
    ? ctx.error
      ? html`<span class="error-msg">${ctx.error}</span>`
      : ctx.candidateRefreshFailed
        ? html`<span class="error-msg"
            >Slot list failed to refresh. Use Refresh on the slot list to retry.</span
          >`
        : !ctx.canDispatch()
          ? html`<span class="validation-hint">${ctx.validationHint()}</span>`
          : nothing
    : ctx.activeRunConflict
      ? html`<span class="error-msg"
          >Active run for ${ctx.ticketId}: ${ctx.activeRunConflict.id.slice(0, 8)}
          (${ctx.activeRunConflict.status}).
          <a class="error-action" href="#run/${ctx.activeRunConflict.id}">Go to run</a>
          ${isHeldForResultDecision(ctx.activeRunConflict)
            ? nothing
            : html`<a class="error-action" @click=${() => ctx.cancelConflictingRun()}
                >Cancel it</a
              >`}
        </span>`
      : ctx.error
        ? html`<span class="error-msg">${ctx.error}</span>`
        : ctx.candidateRefreshFailed
          ? html`<span class="error-msg"
              >Slot list failed to refresh. Use Refresh on the slot list to retry.</span
            >`
          : !ctx.canDispatch()
            ? html`<span class="validation-hint">${ctx.validationHint()}</span>`
            : nothing;
}
