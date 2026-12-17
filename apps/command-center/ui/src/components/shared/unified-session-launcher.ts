import { LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ConfigTemplateOptionsResult,
  DEFAULT_STANDALONE_APPROVAL_MODE,
  type FlowType,
  Methods,
  type NativeApprovalMode,
  type NativeSessionInfo,
  type NativeSessionSendResult,
  type RunCreateResult,
  type SessionTransportSettings,
  type SlotClaimManualResult,
  type SlotStatus,
} from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import './review-dispatch-picker.js';

import { readConfiguration } from '../../configuration-resources.js';
import { gateway } from '../../gateway-client.js';
import {
  effectiveSessionTransport,
  SESSION_TRANSPORT_QUERY,
} from '../../utils/ui-preferences-storage.js';

import { ResourceQueryController } from './resource-query-controller.js';
import {
  buildFolderSessionCreateParams,
  buildSlotClaimManualParams,
  buildSlotFlowRunRequest,
  canSubmitUnifiedLauncher,
  createLauncherExecutionPicker,
  extractConfiguredFlows,
  resolveEffectiveLauncherMode,
  resolveSelectedFlowType,
  supportsFlowMode,
  type UnifiedLauncherFlowLoader,
  type UnifiedLauncherFlowOption,
  type UnifiedLauncherGatewayClient,
  type UnifiedLauncherLaunchResult,
  type UnifiedLauncherMode,
  type UnifiedLauncherTarget,
  unifiedLauncherTargetKey,
  type UnifiedLauncherTransport,
} from './unified-session-launcher-model.js';
import {
  renderUnifiedLauncherForm,
  type UnifiedLauncherRenderState,
} from './unified-session-launcher-renderers.js';
import { unifiedSessionLauncherStyles } from './unified-session-launcher-styles.js';

@customElement('unified-session-launcher')
export class UnifiedSessionLauncher extends LitElement {
  @property({ attribute: false }) target?: UnifiedLauncherTarget;
  @property({ attribute: false }) executionPicker?: ReviewDispatchViewModel;
  @property({ attribute: false }) gatewayClient?: UnifiedLauncherGatewayClient;
  @property({ attribute: false }) loadFlows?: UnifiedLauncherFlowLoader;
  @property({ type: String }) initialMode: UnifiedLauncherMode = 'chat';
  /** Omitted follows the gateway session default (Farmslot Chat unless set to tmux). */
  @property({ type: String }) initialTransport?: UnifiedLauncherTransport;
  @property({ type: Boolean }) showCancel = false;
  @property({ type: Boolean }) hideModeTabs = false;
  @property({ type: Boolean }) disabled = false;
  @property({ type: String }) submitTestId = 'unified-launcher-submit';
  @property({ attribute: false }) onLaunched?: (result: UnifiedLauncherLaunchResult) => void;
  @property({ attribute: false }) onCancel?: () => void;
  @property({ attribute: false }) onBusyChange?: (busy: boolean) => void;

  @state() private mode: UnifiedLauncherMode = 'chat';
  @state() private prompt = '';
  @state() private sessionName = '';
  @state() private note = '';
  @state() private approvalMode: NativeApprovalMode = DEFAULT_STANDALONE_APPROVAL_MODE;
  @state() private flows: UnifiedLauncherFlowOption[] = [];
  @state() private flowsLoading = false;
  @state() private flowsError = '';
  @state() private selectedFlow: FlowType | '' = '';
  @state() private flowInput = '';
  @state() private flowNote = '';
  @state() private transport: UnifiedLauncherTransport = 'native';
  @state() private busy = false;
  @state() private error = '';

  private internalPicker: ReviewDispatchViewModel = createLauncherExecutionPicker(undefined);
  private lastTargetKey = '';
  private lastInitialMode: UnifiedLauncherMode = 'chat';
  private lastInitialTransport?: UnifiedLauncherTransport;
  private readonly sessionTransport = new ResourceQueryController<SessionTransportSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );
  private flowsLoadedProject = '';
  private flowLoadSeq = 0;

  static styles = unifiedSessionLauncherStyles;

  override connectedCallback(): void {
    super.connectedCallback();
    this.sessionTransport.setQuery(SESSION_TRANSPORT_QUERY);
  }

  private get activePicker(): ReviewDispatchViewModel {
    return this.executionPicker ?? this.internalPicker;
  }

  private get client(): UnifiedLauncherGatewayClient {
    return this.gatewayClient ?? gateway;
  }

  private get effectiveMode(): UnifiedLauncherMode {
    return resolveEffectiveLauncherMode(this.target, this.mode);
  }

  protected override willUpdate(_changed?: PropertyValues): void {
    const initialTransport =
      this.initialTransport ?? effectiveSessionTransport(this.sessionTransport.state.data);
    if (initialTransport !== this.lastInitialTransport) {
      this.lastInitialTransport = initialTransport;
      this.transport = initialTransport;
    }
    if (this.initialMode !== this.lastInitialMode) {
      this.lastInitialMode = this.initialMode;
      this.mode = resolveEffectiveLauncherMode(this.target, this.initialMode);
    }

    const nextKey = unifiedLauncherTargetKey(this.target);
    if (nextKey !== this.lastTargetKey) {
      this.syncForTargetChange(nextKey);
    }

    if (
      this.effectiveMode === 'flow' &&
      supportsFlowMode(this.target) &&
      this.flowsLoadedProject !== this.target.slot.project &&
      !this.flowsLoading
    ) {
      void this.refreshFlowsForProject(this.target.slot.project);
    }
  }

  private syncForTargetChange(nextKey: string): void {
    this.lastTargetKey = nextKey;
    this.error = '';
    this.mode = resolveEffectiveLauncherMode(this.target, this.mode);
    if (!this.executionPicker) {
      this.internalPicker = createLauncherExecutionPicker(this.target);
    }
    this.note = '';
    this.approvalMode = DEFAULT_STANDALONE_APPROVAL_MODE;
    if (this.target?.kind === 'slot') {
      this.sessionName = this.target.slot.slot;
      if (this.flowsLoadedProject !== this.target.slot.project) {
        this.resetFlowState();
      }
      return;
    }
    this.sessionName = '';
    this.resetFlowState();
  }

  private resetFlowState(): void {
    this.flows = [];
    this.selectedFlow = '';
    this.flowsError = '';
    this.flowsLoadedProject = '';
  }

  private setBusyState(next: boolean): void {
    if (this.busy === next) return;
    this.busy = next;
    this.onBusyChange?.(next);
    this.dispatchEvent(
      new CustomEvent('unified-launcher-busy-change', {
        detail: { busy: next },
        bubbles: true,
        composed: true,
      }),
    );
  }

  setMode(nextMode: UnifiedLauncherMode): void {
    const resolved = resolveEffectiveLauncherMode(this.target, nextMode);
    if (this.mode === resolved) return;
    this.mode = resolved;
    this.error = '';
    this.dispatchEvent(
      new CustomEvent('unified-launcher-mode-change', {
        detail: { mode: resolved },
        bubbles: true,
        composed: true,
      }),
    );
    if (
      resolved === 'flow' &&
      supportsFlowMode(this.target) &&
      this.flowsLoadedProject !== this.target.slot.project &&
      !this.flowsLoading
    ) {
      void this.refreshFlowsForProject(this.target.slot.project);
    }
  }

  async refreshFlowsForProject(project: string): Promise<void> {
    const trimmedProject = project.trim();
    if (!trimmedProject) return;
    const seq = ++this.flowLoadSeq;
    this.flowsLoading = true;
    this.flowsError = '';
    try {
      const result = this.loadFlows
        ? await this.loadFlows(trimmedProject)
        : await readConfiguration<ConfigTemplateOptionsResult>(Methods.CONFIG_TEMPLATE_OPTIONS, {
            project: trimmedProject,
            unfiltered: true,
          });
      if (seq !== this.flowLoadSeq) return;
      this.flows = extractConfiguredFlows(result);
      this.selectedFlow = resolveSelectedFlowType(this.flows, this.selectedFlow);
      this.flowsLoadedProject = trimmedProject;
    } catch (err) {
      if (seq !== this.flowLoadSeq) return;
      this.flows = [];
      this.selectedFlow = '';
      this.flowsError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === this.flowLoadSeq) {
        this.flowsLoading = false;
      }
    }
  }

  private emitCancel(): void {
    if (this.busy) return;
    this.error = '';
    this.onCancel?.();
    this.dispatchEvent(
      new CustomEvent('unified-launcher-cancel', { bubbles: true, composed: true }),
    );
  }

  private emitLaunched(result: UnifiedLauncherLaunchResult): void {
    this.onLaunched?.(result);
    this.dispatchEvent(
      new CustomEvent('unified-launcher-launched', {
        detail: result,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async sendOptionalInitialPrompt(
    sessionId: string,
    executionNodeId: string,
    text: string,
  ): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed) return false;
    try {
      await this.client.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
        sessionId,
        executionNodeId,
        commandId: crypto.randomUUID(),
        text: trimmed,
      });
      return true;
    } catch (err) {
      console.warn(
        `[unified-session-launcher] session ${sessionId} started, but sending initial prompt failed:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  private async submitSlotChat(slot: SlotStatus): Promise<UnifiedLauncherLaunchResult> {
    const selected = this.activePicker.toSelection();
    const params = buildSlotClaimManualParams({
      slot,
      runner: selected.runner,
      model: selected.model ?? undefined,
      effort: selected.effort ?? undefined,
      sessionName: this.sessionName,
      note: this.note,
      approvalMode: this.approvalMode,
    });
    const result = await this.client.request<SlotClaimManualResult>(
      Methods.SLOT_CLAIM_MANUAL,
      params,
    );
    const promptSent = await this.sendOptionalInitialPrompt(
      result.reservation.sessionId,
      result.reservation.executionNodeId,
      this.prompt,
    );
    this.prompt = '';
    return {
      kind: 'slot-chat',
      slotId: result.slotId,
      reservation: result.reservation,
      session: result.session,
      promptSent,
    };
  }

  private async submitFolderChat(
    executionNodeId: string,
    cwd: string,
  ): Promise<UnifiedLauncherLaunchResult> {
    const selected = this.activePicker.toSelection();
    const params = buildFolderSessionCreateParams({
      executionNodeId,
      cwd,
      runner: selected.runner,
      model: selected.model ?? undefined,
      effort: selected.effort ?? undefined,
      sessionName: this.sessionName,
      approvalMode: this.approvalMode,
    });
    const result = await this.client.request<{ session: NativeSessionInfo }>(
      Methods.NATIVE_SESSION_CREATE,
      params,
    );
    const promptSent = await this.sendOptionalInitialPrompt(
      result.session.id,
      result.session.executionNodeId,
      this.prompt,
    );
    this.prompt = '';
    return {
      kind: 'folder-chat',
      session: result.session,
      promptSent,
    };
  }

  private async submitSlotFlow(slot: SlotStatus): Promise<UnifiedLauncherLaunchResult> {
    if (!this.selectedFlow) {
      throw new Error('Select a configured flow before starting.');
    }
    const selected = this.activePicker.toSelection();
    const request = buildSlotFlowRunRequest({
      slot,
      flowType: this.selectedFlow,
      ticketOrPr: this.flowInput,
      taskNote: this.flowNote,
      transport: this.transport,
      runner: selected.runner,
      model: selected.model ?? undefined,
      effort: selected.effort ?? undefined,
    });
    const result = await this.client.request<RunCreateResult>(request.method, request.params);
    this.flowInput = '';
    this.flowNote = '';
    return {
      kind: 'run',
      runId: result.run.id,
      flowType: this.selectedFlow,
      transport: this.transport,
      slotId: slot.slot,
    };
  }

  async submit(event?: Event): Promise<UnifiedLauncherLaunchResult | null> {
    event?.preventDefault();
    const selected = this.activePicker.toSelection();
    if (
      !canSubmitUnifiedLauncher({
        target: this.target,
        mode: this.mode,
        busy: this.busy,
        disabled: this.disabled,
        prompt: this.prompt,
        flowType: this.selectedFlow,
        flowInput: this.flowInput,
        runner: selected.runner,
        flowsLoading: this.flowsLoading,
      }) ||
      !this.target
    ) {
      return null;
    }

    this.setBusyState(true);
    this.error = '';
    try {
      const outcome =
        this.effectiveMode === 'flow' && this.target.kind === 'slot'
          ? await this.submitSlotFlow(this.target.slot)
          : this.target.kind === 'slot'
            ? await this.submitSlotChat(this.target.slot)
            : await this.submitFolderChat(this.target.executionNodeId, this.target.cwd);
      this.setBusyState(false);
      this.emitLaunched(outcome);
      return outcome;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.setBusyState(false);
      return null;
    }
  }

  private buildRenderState(): UnifiedLauncherRenderState {
    const selected = this.activePicker.toSelection();
    return {
      target: this.target,
      effectiveMode: this.effectiveMode,
      hideModeTabs: this.hideModeTabs,
      showCancel: this.showCancel,
      submitTestId: this.submitTestId,
      isDisabled: this.busy || this.disabled,
      busy: this.busy,
      canSubmit: canSubmitUnifiedLauncher({
        target: this.target,
        mode: this.mode,
        busy: this.busy,
        disabled: this.disabled,
        prompt: this.prompt,
        flowType: this.selectedFlow,
        flowInput: this.flowInput,
        runner: selected.runner,
        flowsLoading: this.flowsLoading,
      }),
      error: this.error,
      prompt: this.prompt,
      sessionName: this.sessionName,
      note: this.note,
      approvalMode: this.approvalMode,
      flows: this.flows,
      flowsLoading: this.flowsLoading,
      flowsError: this.flowsError,
      selectedFlow: this.selectedFlow,
      flowInput: this.flowInput,
      flowNote: this.flowNote,
      transport: this.transport,
      picker: this.activePicker,
      onModeChange: (mode) => this.setMode(mode),
      onPromptInput: (value) => {
        this.prompt = value;
        this.error = '';
      },
      onSessionNameInput: (value) => {
        this.sessionName = value;
      },
      onApprovalModeChange: (mode) => {
        this.approvalMode = mode;
      },
      onNoteInput: (value) => {
        this.note = value;
      },
      onSelectFlow: (flowType) => {
        this.selectedFlow = flowType;
        this.error = '';
      },
      onRetryFlows: (project) => {
        void this.refreshFlowsForProject(project);
      },
      onFlowInput: (value) => {
        this.flowInput = value;
        this.error = '';
      },
      onFlowNoteInput: (value) => {
        this.flowNote = value;
      },
      onTransportChange: (transport) => {
        this.transport = transport;
        this.error = '';
      },
      onPickerChange: () => {
        this.error = '';
        this.requestUpdate();
      },
      onCancel: () => this.emitCancel(),
      onSubmit: (event) => {
        void this.submit(event);
      },
    };
  }

  render() {
    if (!this.target) return nothing;
    return renderUnifiedLauncherForm(this.buildRenderState());
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'unified-session-launcher': UnifiedSessionLauncher;
  }
}
