import { html, nothing } from 'lit';

import type { FlowType, NativeApprovalMode, SlotStatus } from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import './voice-field.js';

import {
  supportsFlowMode,
  type UnifiedLauncherFlowOption,
  type UnifiedLauncherMode,
  type UnifiedLauncherTarget,
  type UnifiedLauncherTransport,
} from './unified-session-launcher-model.js';

export interface UnifiedLauncherRenderState {
  target?: UnifiedLauncherTarget;
  effectiveMode: UnifiedLauncherMode;
  hideModeTabs: boolean;
  showCancel: boolean;
  submitTestId: string;
  isDisabled: boolean;
  busy: boolean;
  canSubmit: boolean;
  error: string;
  prompt: string;
  sessionName: string;
  note: string;
  approvalMode: NativeApprovalMode;
  flows: readonly UnifiedLauncherFlowOption[];
  flowsLoading: boolean;
  flowsError: string;
  selectedFlow: FlowType | '';
  flowInput: string;
  flowNote: string;
  transport: UnifiedLauncherTransport;
  picker: ReviewDispatchViewModel;
  onModeChange: (mode: UnifiedLauncherMode) => void;
  onPromptInput: (value: string) => void;
  onSessionNameInput: (value: string) => void;
  onApprovalModeChange: (mode: NativeApprovalMode) => void;
  onNoteInput: (value: string) => void;
  onSelectFlow: (flowType: FlowType) => void;
  onRetryFlows: (project: string) => void;
  onFlowInput: (value: string) => void;
  onFlowNoteInput: (value: string) => void;
  onTransportChange: (transport: UnifiedLauncherTransport) => void;
  onPickerChange: () => void;
  onCancel: () => void;
  onSubmit: (event?: Event) => void;
}

export function renderUnifiedLauncherModeTabs(state: UnifiedLauncherRenderState) {
  if (state.hideModeTabs || !supportsFlowMode(state.target)) return nothing;
  return html`
    <div class="unified-launcher-header">
      <div
        class="unified-launcher-tabs"
        role="tablist"
        aria-label="Session launch mode"
        data-testid="unified-launcher-mode-tabs"
      >
        <button
          type="button"
          role="tab"
          class="unified-launcher-tab"
          data-testid="unified-launcher-tab-chat"
          aria-selected=${String(state.effectiveMode === 'chat')}
          ?disabled=${state.isDisabled}
          @click=${() => state.onModeChange('chat')}
        >
          Freeform Chat
        </button>
        <button
          type="button"
          role="tab"
          class="unified-launcher-tab"
          data-testid="unified-launcher-tab-flow"
          aria-selected=${String(state.effectiveMode === 'flow')}
          ?disabled=${state.isDisabled}
          @click=${() => state.onModeChange('flow')}
        >
          Run Flow
        </button>
      </div>
      <span class="unified-launcher-slot-pill">
        ${state.target.slot.slot} · ${state.target.slot.project}
      </span>
    </div>
  `;
}

export function renderUnifiedLauncherFolderBanner(target: UnifiedLauncherTarget | undefined) {
  if (!target || target.kind !== 'folder') return nothing;
  return html`
    <div class="folder-banner" data-testid="unified-launcher-folder-cwd">
      <span class="folder-banner-label">Directory</span>
      <span class="folder-banner-cwd">${target.cwd}</span>
      ${target.executionNodeId && target.executionNodeId !== 'local'
        ? html`<span class="folder-banner-node">${target.executionNodeId}</span>`
        : nothing}
    </div>
  `;
}

/** What the launcher's fields are about. */
const launcherSubject = (target: UnifiedLauncherTarget | undefined): string =>
  target?.kind === 'folder' ? `${target.executionNodeId}:${target.cwd}` : (target?.slot.slot ?? '');

export function renderUnifiedLauncherChatFields(state: UnifiedLauncherRenderState) {
  const isSlot = state.target?.kind === 'slot';
  const placeholder = isSlot
    ? 'Describe a task or leave blank to open an interactive session…'
    : 'Describe what you want to work on in this directory…';
  return html`
    <div class="field">
      <label class="field-label--prompt" for="unified-launcher-prompt">
        What would you like to work on?
      </label>
      <voice-field .subject=${launcherSubject(state.target)} ?disabled=${state.isDisabled}>
        <textarea
          id="unified-launcher-prompt"
          data-testid="unified-launcher-prompt"
          rows="4"
          placeholder=${placeholder}
          .value=${state.prompt}
          ?disabled=${state.isDisabled}
          @input=${(e: Event) => state.onPromptInput((e.target as HTMLTextAreaElement).value)}
          @keydown=${(e: KeyboardEvent) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && state.prompt.trim()) {
              e.preventDefault();
              state.onSubmit();
            }
          }}
        ></textarea>
      </voice-field>
    </div>
    <review-dispatch-picker
      .viewModel=${state.picker}
      .discover=${false}
      .disabled=${state.isDisabled}
      @review-dispatch-change=${() => state.onPickerChange()}
    ></review-dispatch-picker>
    <div class="field-grid">
      <div class="field">
        <label for="unified-session-name">Session name</label>
        <input
          id="unified-session-name"
          data-testid="unified-launcher-session-name"
          type="text"
          placeholder="Optional session name…"
          .value=${state.sessionName}
          ?disabled=${state.isDisabled}
          @input=${(e: Event) => state.onSessionNameInput((e.target as HTMLInputElement).value)}
        />
      </div>
      <div class="field">
        <label for="unified-approval-mode">Approval mode</label>
        <select
          id="unified-approval-mode"
          data-testid="unified-launcher-approval-mode"
          .value=${state.approvalMode}
          ?disabled=${state.isDisabled}
          @change=${(e: Event) =>
            state.onApprovalModeChange((e.target as HTMLSelectElement).value as NativeApprovalMode)}
        >
          <option value="ask">ask</option>
          <option value="bypass">bypass</option>
        </select>
      </div>
    </div>
    ${isSlot
      ? html`
          <div class="field">
            <label for="unified-slot-note">Reservation note (optional)</label>
            <voice-field .subject=${launcherSubject(state.target)} ?disabled=${state.isDisabled}
              ><input
                id="unified-slot-note"
                data-testid="unified-launcher-note"
                type="text"
                placeholder="Why this slot is reserved…"
                .value=${state.note}
                ?disabled=${state.isDisabled}
                @input=${(e: Event) => state.onNoteInput((e.target as HTMLInputElement).value)}
            /></voice-field>
          </div>
        `
      : nothing}
  `;
}

function renderFlowPickerSection(slot: SlotStatus, state: UnifiedLauncherRenderState) {
  if (state.flowsLoading) {
    return html`
      <div class="flow-status" data-testid="unified-launcher-flows-loading">
        Loading configured flows for ${slot.project}…
      </div>
    `;
  }
  if (state.flowsError) {
    return html`
      <div class="flow-status" role="alert" data-testid="unified-launcher-flows-error">
        <span>${state.flowsError}</span>
        <button
          type="button"
          class="btn btn--small"
          ?disabled=${state.isDisabled}
          @click=${() => state.onRetryFlows(slot.project)}
        >
          Retry
        </button>
      </div>
    `;
  }
  if (state.flows.length === 0) {
    return html`
      <div class="flow-status" data-testid="unified-launcher-flows-empty">
        No configured flows found for ${slot.project}.
      </div>
    `;
  }
  const activeFlow = state.flows.find((flow) => flow.flowType === state.selectedFlow);
  return html`
    <div class="field">
      <span class="field-heading">Configured flow</span>
      <div class="flow-list" data-testid="unified-launcher-flow-list">
        ${state.flows.map(
          (flow) => html`
            <button
              type="button"
              class="flow-chip"
              data-testid=${`unified-launcher-flow-${flow.flowType}`}
              aria-pressed=${String(state.selectedFlow === flow.flowType)}
              ?disabled=${state.isDisabled}
              @click=${() => state.onSelectFlow(flow.flowType)}
            >
              ${flow.label}
            </button>
          `,
        )}
      </div>
      ${activeFlow ? html`<div class="flow-description">${activeFlow.description}</div>` : nothing}
    </div>
  `;
}

export function renderUnifiedLauncherFlowFields(
  slot: SlotStatus,
  state: UnifiedLauncherRenderState,
) {
  const activeFlow = state.flows.find((flow) => flow.flowType === state.selectedFlow);
  return html`
    ${renderFlowPickerSection(slot, state)}
    <div class="field">
      <label for="unified-flow-input">Ticket, PR, or task</label>
      <voice-field .subject=${launcherSubject(state.target)} ?disabled=${state.isDisabled}
        ><input
          id="unified-flow-input"
          data-testid="unified-launcher-flow-input"
          type="text"
          placeholder=${activeFlow?.placeholder ?? 'Ticket, PR number, or task summary…'}
          .value=${state.flowInput}
          ?disabled=${state.isDisabled}
          @input=${(e: Event) => state.onFlowInput((e.target as HTMLInputElement).value)}
      /></voice-field>
    </div>
    <div class="field">
      <label for="unified-flow-note">Note (optional)</label>
      <voice-field .subject=${launcherSubject(state.target)} ?disabled=${state.isDisabled}
        ><input
          id="unified-flow-note"
          data-testid="unified-launcher-flow-note"
          type="text"
          placeholder="Extra context appended to the task note…"
          .value=${state.flowNote}
          ?disabled=${state.isDisabled}
          @input=${(e: Event) => state.onFlowNoteInput((e.target as HTMLInputElement).value)}
      /></voice-field>
    </div>
    <div class="field">
      <span class="field-heading">Transport</span>
      <div class="transport-row" data-testid="unified-launcher-transport">
        <button
          type="button"
          class="flow-chip"
          data-testid="unified-launcher-transport-native"
          aria-pressed=${String(state.transport === 'native')}
          ?disabled=${state.isDisabled}
          @click=${() => state.onTransportChange('native')}
        >
          Chat (Native)
        </button>
        <button
          type="button"
          class="flow-chip"
          data-testid="unified-launcher-transport-tmux"
          aria-pressed=${String(state.transport === 'tmux')}
          ?disabled=${state.isDisabled}
          @click=${() => state.onTransportChange('tmux')}
        >
          Terminal (tmux)
        </button>
      </div>
    </div>
    <review-dispatch-picker
      .viewModel=${state.picker}
      .discover=${false}
      .disabled=${state.isDisabled}
      @review-dispatch-change=${() => state.onPickerChange()}
    ></review-dispatch-picker>
    <div class="pinned-hint" data-testid="unified-launcher-pinned-slot">
      Pinned to <strong>${slot.slot}</strong> (${slot.project} · ${slot.machine})
    </div>
  `;
}

export function unifiedLauncherSubmitLabel(state: UnifiedLauncherRenderState): string {
  if (state.effectiveMode === 'flow') {
    if (state.busy) return 'Starting flow…';
    const activeFlow = state.flows.find((flow) => flow.flowType === state.selectedFlow);
    return activeFlow ? `Run ${activeFlow.label}` : 'Run flow';
  }
  if (state.target?.kind === 'slot') {
    return state.busy ? 'Launching…' : 'Launch session';
  }
  return state.busy ? 'Starting…' : 'Start session';
}

export function renderUnifiedLauncherForm(view: UnifiedLauncherRenderState) {
  if (!view.target) return nothing;
  return html`
    <form
      class="launcher-form"
      data-testid="unified-session-launcher"
      @submit=${(e: Event) => view.onSubmit(e)}
    >
      ${renderUnifiedLauncherModeTabs(view)} ${renderUnifiedLauncherFolderBanner(view.target)}
      ${view.effectiveMode === 'flow' && view.target.kind === 'slot'
        ? renderUnifiedLauncherFlowFields(view.target.slot, view)
        : renderUnifiedLauncherChatFields(view)}
      ${view.error ? html`<div class="error" role="alert">${view.error}</div>` : nothing}
      <div class="actions">
        ${view.showCancel
          ? html`
              <button
                type="button"
                class="btn"
                data-testid="unified-launcher-cancel"
                ?disabled=${view.isDisabled}
                @click=${() => view.onCancel()}
              >
                Cancel
              </button>
            `
          : nothing}
        <button
          type="submit"
          class="btn btn--primary"
          data-testid=${view.submitTestId}
          ?disabled=${!view.canSubmit}
        >
          ${unifiedLauncherSubmitLabel(view)}
        </button>
      </div>
    </form>
  `;
}
