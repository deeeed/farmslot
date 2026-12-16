import { html, nothing } from 'lit';

import type { DevInteractiveProfile, FlowType, HarnessProfile } from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/slot-prepare-options.js';

import { colors } from '../../styles/theme-tokens.js';
import type { EffortLevel } from '../../utils/runner-options.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';
import type { SlotPrepareOptionsChangeDetail } from '../shared/slot-prepare-options.js';

import type { PrepareProfileOption } from './dispatch-wizard-draft.js';
import { DISPATCH_HELP } from './dispatch-wizard-help.js';
import {
  buildExecutionSummary,
  type ExecutionSummary,
  filterDispatchProjects,
} from './dispatch-wizard-layout-model.js';

type DispatchMode = 'interactive' | 'autonomous';

interface FlowOption {
  type: FlowType;
  label: string;
  key: string;
}

const FLOW_OPTIONS: readonly FlowOption[] = [
  { type: 'fix-bug', label: 'Fix Bug', key: 'B' },
  { type: 'review-pr', label: 'Review', key: 'R' },
  { type: 'qa', label: 'QA', key: 'Q' },
  { type: 'dev', label: 'Dev', key: 'D' },
  { type: 'pr-complete', label: 'PR Complete', key: 'C' },
];

export interface DispatchWizardPrimaryControlsRenderContext {
  discoverModels?: boolean;
  transport: 'tmux' | 'native';
  terminalWorkerAvailable?: boolean;
  nativeWorkerAvailable: boolean;
  nativeCatalogError: string;
  nativeProfileControl: unknown;
  setTransport: (transport: 'tmux' | 'native') => void;
  transportFallbackNotice?: string;
  transportPreferenceHint?: string;
  advancedExpanded?: boolean;
  hasCustomOptions?: boolean;
  toggleAdvanced?: () => void;
  summaryEngine?: ExecutionSummary['engine'];
  summaryDetails?: readonly string[];
  projectFilter?: string;
  setProjectFilter?: (value: string) => void;
  ticketId: string;
  matchingProject: boolean;
  issueType: string;
  autoFlowType: boolean;
  flowType: FlowType | null;
  autoProject: string;
  availableProjects: readonly string[];
  project: string;
  projectApps: readonly string[];
  selectedDispatchApp: string | undefined;
  interstitialContent: unknown;
  taskTemplateSelector: unknown;
  recipeCompatibilityControl?: unknown;
  publicationReviewControl?: unknown;
  replayEntryPoint?: unknown;
  executionPicker: ReviewDispatchViewModel;
  harnessProfiles?: Readonly<Record<string, HarnessProfile>>;
  executionChanged: () => void;
  workflowControls: unknown;
  skipPrepare: boolean;
  prepareProfiles: readonly PrepareProfileOption[];
  prepareProfile: string;
  mode: DispatchMode;
  devInteractiveProfile: DevInteractiveProfile;
  appLabel: (app: string) => string;
  setTicket: (value: string) => void;
  submitTicket: () => void;
  selectFlowType: (flowType: FlowType) => void;
  selectProject: (project: string) => void;
  setApp: (app: string) => void;
  setPrepareOptions: (options: { skipPrepare: boolean; prepareProfile: string }) => void;
  setDevInteractiveProfile: (profile: DevInteractiveProfile) => void;
}

/** Standalone renders (no wizard state) derive the summary from the picker selection. */
function fallbackExecutionSummary(ctx: DispatchWizardPrimaryControlsRenderContext) {
  const selection = ctx.executionPicker.selection;
  const summary = buildExecutionSummary({
    runner: selection?.runner ?? 'claude',
    model: selection?.model ?? '',
    effort: (selection?.effort ?? '') as EffortLevel,
    transport: ctx.transport,
    flowType: ctx.flowType,
    skipPrepare: ctx.skipPrepare,
    prepareProfile: ctx.prepareProfile,
    domain: '',
    selectedSlotOverride: '',
    explicitSlot: false,
    reviewCount: 0,
  });
  return {
    engine: ctx.summaryEngine ?? summary.engine,
    details: ctx.summaryDetails ?? summary.details,
  };
}

export function renderDispatchWizardPrimaryControls(
  ctx: DispatchWizardPrimaryControlsRenderContext,
) {
  const advancedExpanded = ctx.advancedExpanded === true;
  const { engine, details } =
    ctx.summaryEngine && ctx.summaryDetails
      ? { engine: ctx.summaryEngine, details: ctx.summaryDetails }
      : fallbackExecutionSummary(ctx);

  return html`
    <div class="dispatch-card" data-testid="dispatch-work-target">
      ${renderTicketInput(ctx)} ${renderFlowSelector(ctx)} ${renderProjectSelector(ctx)}
      ${ctx.workflowControls} ${ctx.interstitialContent}
    </div>
    <section class="config-group execution-profile-card" data-testid="dispatch-execution-options">
      <div class="execution-summary-bar">
        <div class="execution-summary-text" data-testid="dispatch-execution-summary">
          <span class="execution-summary-label">Execution</span>
          ${renderRunnerModelBadge({
            runner: engine.runner || 'default runner',
            model: engine.model || 'default model',
          })}
          ${details.map((part) => html`<span class="execution-summary-chip">${part}</span>`)}
        </div>
        <button
          type="button"
          class="advanced-toggle-btn"
          data-testid="dispatch-advanced-toggle"
          aria-expanded=${String(advancedExpanded)}
          @click=${() => ctx.toggleAdvanced?.()}
        >
          ${ctx.hasCustomOptions && !advancedExpanded
            ? html`<span class="advanced-custom-badge">Custom</span>`
            : nothing}
          ${advancedExpanded ? 'Hide options ▴' : 'Customize options ▾'}
        </button>
      </div>
      ${renderRunnerModelConfig(ctx, !advancedExpanded)} ${renderInterfaceControls(ctx)}
      ${advancedExpanded ? renderAdvancedDrawer(ctx) : nothing}
    </section>
  `;
}

function renderInterfaceControls(ctx: DispatchWizardPrimaryControlsRenderContext) {
  return html`
    <div class="execution-interface-row">
      <div class="execution-interface-head">
        <div
          class="section-label"
          id="worker-interface-label"
          title=${DISPATCH_HELP.interface.text}
        >
          Interface
        </div>
        <span class="interface-client-hint" data-testid="dispatch-interface-hint">
          ${ctx.transportPreferenceHint || 'Default for this client'}
        </span>
      </div>
      <div
        class="pill-row"
        role="group"
        aria-labelledby="worker-interface-label"
        data-testid="dispatch-transport"
      >
        <button
          type="button"
          class="pill ${ctx.transport === 'native' ? 'selected' : ''}"
          data-transport="native"
          aria-pressed=${ctx.transport === 'native'}
          ?disabled=${!ctx.nativeWorkerAvailable}
          title=${ctx.nativeWorkerAvailable
            ? 'Farmslot Chat: run the same official runner with structured messages, tools, and approvals inside Farmslot'
            : 'Farmslot Chat workers are unavailable for this runner'}
          @click=${() => ctx.setTransport('native')}
        >
          ${renderChatGlyph(12)} Chat
        </button>
        <button
          type="button"
          class="pill ${ctx.transport === 'tmux' ? 'selected' : ''}"
          data-transport="tmux"
          aria-pressed=${ctx.transport === 'tmux'}
          ?disabled=${ctx.terminalWorkerAvailable === false}
          title=${ctx.terminalWorkerAvailable === false
            ? 'CLI Terminal is not supported for this runner'
            : 'Run the official runner CLI inside a tmux terminal session'}
          @click=${() => ctx.setTransport('tmux')}
        >
          CLI Terminal
        </button>
      </div>
      ${ctx.transportFallbackNotice
        ? html`<p
            class="interface-fallback-note"
            role="status"
            data-testid="dispatch-transport-fallback"
          >
            ${ctx.transportFallbackNotice}
          </p>`
        : nothing}
      ${ctx.nativeCatalogError
        ? html`<p class="section-help" role="status">${ctx.nativeCatalogError}</p>`
        : nothing}
      <p class="section-help" data-testid="dispatch-interface-help">
        ${ctx.transport === 'native'
          ? 'Runs the same official runner with structured messages, tools, and approvals inside Farmslot, using its own login and model.'
          : 'Runs the selected runner’s official CLI inside a tmux terminal session, using its own login and model.'}
      </p>
      ${ctx.transport === 'native' ? ctx.nativeProfileControl : nothing}
    </div>
  `;
}

function renderAdvancedDrawer(ctx: DispatchWizardPrimaryControlsRenderContext) {
  return html`
    <div class="dispatch-advanced-drawer" data-testid="dispatch-advanced-drawer">
      ${renderPrepareToggle(ctx)} ${renderAppSelector(ctx)} ${ctx.taskTemplateSelector}
      ${renderInteractiveDevProfile(ctx)} ${ctx.recipeCompatibilityControl ?? nothing}
      ${ctx.publicationReviewControl ?? nothing} ${ctx.replayEntryPoint ?? nothing}
    </div>
  `;
}

function renderTicketInput(ctx: DispatchWizardPrimaryControlsRenderContext) {
  return html`
    <div>
      <div class="section-label" title=${DISPATCH_HELP.ticket.text}>
        ${ctx.flowType === 'qa' ? 'Validation context' : 'Ticket / PR'}${ctx.matchingProject
          ? html` <span
              style="color:${colors.textMuted}; text-transform:none; letter-spacing:normal"
              >detecting...</span
            >`
          : ctx.issueType
            ? html` <span
                style="color:${colors.statusOk}; text-transform:none; letter-spacing:normal"
                >${ctx.issueType}</span
              >`
            : ''}
      </div>
      <input
        class="ticket-input"
        data-testid="dispatch-ticket"
        type="text"
        placeholder=${ctx.flowType === 'qa'
          ? 'PR URL, release or change window'
          : 'PROJ-2368, PR #123, or paste Jira/GitHub URL'}
        .value=${ctx.ticketId}
        @input=${(event: InputEvent) => ctx.setTicket((event.target as HTMLInputElement).value)}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Enter') ctx.submitTicket();
        }}
      />
    </div>
  `;
}

function renderFlowSelector(ctx: DispatchWizardPrimaryControlsRenderContext) {
  return html`
    <div>
      <div class="section-label" title=${DISPATCH_HELP.flow.text}>
        Flow${ctx.autoFlowType
          ? html` <span style="color:${colors.accent}; text-transform:none; letter-spacing:normal"
              >auto</span
            >`
          : ''}
      </div>
      <div class="pill-row">
        ${FLOW_OPTIONS.map(
          (option) => html`
            <button
              type="button"
              class="pill ${ctx.flowType === option.type ? 'selected' : ''}"
              data-testid=${`dispatch-flow-${option.type}`}
              @click=${() => ctx.selectFlowType(option.type)}
            >
              ${option.label}<span class="pill-key">${option.key}</span>
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

function renderProjectSelector(ctx: DispatchWizardPrimaryControlsRenderContext) {
  const filterQuery = ctx.projectFilter ?? '';
  const filtered = filterDispatchProjects(ctx.availableProjects, ctx.project, filterQuery);
  return html`
    <div>
      <div class="project-section-head">
        <div class="section-label" title=${DISPATCH_HELP.project.text}>
          Project${ctx.autoProject
            ? html` <span style="color:${colors.accent}; text-transform:none; letter-spacing:normal"
                >auto</span
              >`
            : ''}
        </div>
        ${filtered.showFilter
          ? html`<input
              class="project-filter-input"
              data-testid="dispatch-project-filter"
              type="search"
              aria-label="Filter projects"
              placeholder=${`Filter projects (${filtered.totalCount})…`}
              .value=${filterQuery}
              @input=${(event: InputEvent) =>
                ctx.setProjectFilter?.((event.target as HTMLInputElement).value)}
            />`
          : nothing}
      </div>
      ${filtered.visibleProjects.length === 0 && filterQuery.trim()
        ? html`<div class="project-filter-empty">
            <span>No projects match "${filterQuery.trim()}".</span>
            <button
              type="button"
              class="pill pill--compact"
              @click=${() => ctx.setProjectFilter?.('')}
            >
              Clear filter
            </button>
          </div>`
        : html`<div class="pill-row ${filtered.showFilter ? 'pill-row--compact' : ''}">
            ${filtered.visibleProjects.map(
              (project) => html`
                <button
                  type="button"
                  class="pill ${filtered.showFilter ? 'pill--compact' : ''} ${ctx.project ===
                  project
                    ? 'selected'
                    : ''}"
                  data-testid=${`dispatch-project-${project}`}
                  @click=${() => ctx.selectProject(project)}
                >
                  ${project}
                </button>
              `,
            )}
          </div>`}
    </div>
  `;
}

function renderAppSelector(ctx: DispatchWizardPrimaryControlsRenderContext) {
  if (!ctx.project || ctx.projectApps.length <= 1) return nothing;
  return html`
    <div>
      <div class="section-label" title=${DISPATCH_HELP.project.text}>App</div>
      <div class="pill-row">
        ${ctx.projectApps.map(
          (app) => html`
            <button
              type="button"
              class="pill ${ctx.selectedDispatchApp === app ? 'selected' : ''}"
              title=${app}
              @click=${() => ctx.setApp(app)}
            >
              ${ctx.appLabel(app)}
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

function renderRunnerModelConfig(
  ctx: DispatchWizardPrimaryControlsRenderContext,
  compact: boolean,
) {
  return html`<review-dispatch-picker
    .viewModel=${ctx.executionPicker}
    .harnessProfiles=${ctx.harnessProfiles}
    .review=${ctx.flowType === 'review-pr'}
    .discover=${ctx.discoverModels !== false}
    ?compact=${compact}
    @review-dispatch-change=${ctx.executionChanged}
    @review-dispatch-status-change=${ctx.executionChanged}
  ></review-dispatch-picker>`;
}

function renderPrepareToggle(ctx: DispatchWizardPrimaryControlsRenderContext) {
  if (ctx.flowType === 'review-pr') return nothing;
  const profiles = ctx.prepareProfiles;
  return html`
    <div class="config-group" title=${DISPATCH_HELP.prepare.text}>
      ${profiles.length > 0 ? html`<div class="section-label">Prepare</div>` : nothing}
      <slot-prepare-options
        variant="dispatch"
        .project=${ctx.project}
        .prepareProfile=${ctx.prepareProfile}
        .skipPrepare=${ctx.skipPrepare}
        persist-prefs=${false}
        show-plan=${false}
        ?show-advanced=${false}
        @prepare-options-change=${(event: CustomEvent<SlotPrepareOptionsChangeDetail>) => {
          ctx.setPrepareOptions({
            skipPrepare: event.detail.skipPrepare === true,
            prepareProfile: event.detail.prepareProfile,
          });
        }}
      ></slot-prepare-options>
    </div>
  `;
}

function renderInteractiveDevProfile(ctx: DispatchWizardPrimaryControlsRenderContext) {
  if (ctx.flowType !== 'dev' || ctx.mode !== 'interactive') return nothing;
  return html`
    <div class="config-group">
      <div class="section-label" title=${DISPATCH_HELP.interactive.text}>Interactive dev</div>
      <div class="pill-row">
        <button
          type="button"
          class="pill ${ctx.devInteractiveProfile === 'lightweight' ? 'selected' : ''}"
          title="Skip review and human gate by default; finish through operator actions."
          @click=${() => ctx.setDevInteractiveProfile('lightweight')}
        >
          Lightweight
        </button>
        <button
          type="button"
          class="pill ${ctx.devInteractiveProfile === 'reviewed' ? 'selected' : ''}"
          title="Run the normal review checkpoints for this dev task."
          @click=${() => ctx.setDevInteractiveProfile('reviewed')}
        >
          Reviewed
        </button>
      </div>
      <div class="section-help">
        ${ctx.devInteractiveProfile === 'lightweight'
          ? 'Initial context accepted; review and human gate are recorded as policy skips.'
          : 'Uses the dev lane with interactive review checkpoints enabled.'}
      </div>
    </div>
  `;
}
