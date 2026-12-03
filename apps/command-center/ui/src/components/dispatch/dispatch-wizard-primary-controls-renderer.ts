import { html, nothing } from 'lit';

import type { DevInteractiveProfile, FlowType, HarnessProfile } from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/slot-prepare-options.js';

import { colors } from '../../styles/theme-tokens.js';
import type { SlotPrepareOptionsChangeDetail } from '../shared/slot-prepare-options.js';

import type { PrepareProfileOption } from './dispatch-wizard-draft.js';
import { DISPATCH_HELP } from './dispatch-wizard-help.js';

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

export function renderDispatchWizardPrimaryControls(
  ctx: DispatchWizardPrimaryControlsRenderContext,
) {
  return html`
    ${renderTicketInput(ctx)} ${ctx.interstitialContent} ${renderFlowSelector(ctx)}
    ${renderProjectSelector(ctx)} ${renderAppSelector(ctx)} ${ctx.taskTemplateSelector}
    ${ctx.workflowControls}
    <section class="config-group" data-testid="dispatch-execution-options">
      <div class="section-label" data-testid="dispatch-execution-summary">
        Execution options · ${ctx.executionPicker.selection!.runner} /
        ${ctx.executionPicker.selection!.model ?? 'default model'}
      </div>
      ${renderRunnerModelConfig(ctx)}
      ${html`<div>
          <div
            class="section-label"
            id="worker-interface-label"
            title=${DISPATCH_HELP.interface.text}
          >
            Interface
          </div>
          <div
            class="pill-row"
            role="group"
            aria-labelledby="worker-interface-label"
            data-testid="dispatch-transport"
          >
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
            <button
              type="button"
              class="pill ${ctx.transport === 'native' ? 'selected' : ''}"
              data-transport="native"
              aria-pressed=${ctx.transport === 'native'}
              ?disabled=${!ctx.nativeWorkerAvailable}
              title=${ctx.nativeWorkerAvailable
                ? 'Run the same official runner with structured messages, tools, and approvals inside Farmslot'
                : 'Farmslot Chat workers are unavailable for this runner'}
              @click=${() => ctx.setTransport('native')}
            >
              Farmslot Chat
            </button>
          </div>
        </div>
        ${ctx.nativeCatalogError
          ? html`<p class="section-help" role="status">${ctx.nativeCatalogError}</p>`
          : nothing}
        <p class="section-help" data-testid="dispatch-interface-help">
          ${ctx.transport === 'native'
            ? 'Runs the same official runner with structured messages, tools, and approvals inside Farmslot, using its own login and model.'
            : 'Runs the selected runner’s official CLI inside a tmux terminal session, using its own login and model.'}
        </p>
        ${ctx.transport === 'native' ? ctx.nativeProfileControl : nothing}`}
    </section>
    ${renderPrepareToggle(ctx)} ${renderInteractiveDevProfile(ctx)}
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
  return html`
    <div>
      <div class="section-label" title=${DISPATCH_HELP.project.text}>
        Project${ctx.autoProject
          ? html` <span style="color:${colors.accent}; text-transform:none; letter-spacing:normal"
              >auto</span
            >`
          : ''}
      </div>
      <div class="pill-row">
        ${ctx.availableProjects.map(
          (project) => html`
            <button
              class="pill ${ctx.project === project ? 'selected' : ''}"
              data-testid=${`dispatch-project-${project}`}
              @click=${() => ctx.selectProject(project)}
            >
              ${project}
            </button>
          `,
        )}
      </div>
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

function renderRunnerModelConfig(ctx: DispatchWizardPrimaryControlsRenderContext) {
  return html`<review-dispatch-picker
    .viewModel=${ctx.executionPicker}
    .harnessProfiles=${ctx.harnessProfiles}
    .review=${ctx.flowType === 'review-pr'}
    .discover=${ctx.discoverModels !== false}
    @review-dispatch-change=${ctx.executionChanged}
    @review-dispatch-status-change=${ctx.executionChanged}
  ></review-dispatch-picker>`;
}

function renderPrepareToggle(ctx: DispatchWizardPrimaryControlsRenderContext) {
  if (ctx.flowType === 'review-pr') return nothing;
  const profiles = ctx.prepareProfiles;
  return html`
    <div class="config-group" style="margin-top: 4px" title=${DISPATCH_HELP.prepare.text}>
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
          class="pill ${ctx.devInteractiveProfile === 'lightweight' ? 'selected' : ''}"
          title="Skip review and human gate by default; finish through operator actions."
          @click=${() => ctx.setDevInteractiveProfile('lightweight')}
        >
          Lightweight
        </button>
        <button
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
