import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import {
  type ChatClientContext,
  type ChatHistoryResult,
  type ChatSendIntent,
  type ChatSessionsResult,
  type CopilotConfigureResult,
  type CopilotPresetId,
  type CopilotRuntimeSession,
  type CopilotStartParams,
  type CopilotStartResult,
  type CopilotStatusResult,
  type CopilotStopResult,
  type CopilotUnavailablePolicy,
  type DecisionListResult,
  type FleetStatusResult,
  Methods,
  type NativeSessionInfo,
  type RunListResult,
  viewChoiceField,
  viewTextField,
  viewToggleField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import './copilot-ops-dock.js';
import './native-session-view.js';
import './chat-message.js';
import '../shared/review-dispatch-picker.js';

import { gateway } from '../../gateway-client.js';
import {
  getResourceCache,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
} from '../../resource-cache.js';
import { hashParams, navigateHash } from '../../utils/url-state.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  buildCopilotConfigureParams,
  copilotAlwaysOnDraftFromSession,
  type CopilotAutostartSafetyTier,
  copilotRuntimeStatusBadge,
  copilotStatusQuery,
  dangerousLaunchSummary,
  dangerousStartParams,
  DEFAULT_COPILOT_FALLBACK_TARGET,
  LOCAL_SPARKS_DEEPSEEK_PRESET,
  matchesLocalSparksPreset,
  nextSafetyTierOnAutostartToggle,
} from './chat-panel-runtime-model.js';
import {
  buildCopilotOpsDockState,
  copilotOpsDecisionsQuery,
  type CopilotOpsDockFilters,
  copilotOpsFleetQuery,
  copilotOpsRunsQuery,
} from './copilot-ops-dock-model.js';
import { observeNativeArchiveResource } from './native-session-observation.js';
import type { NativeSessionView } from './native-session-view.js';

/** Launch policy around the shared native view. No transcript parser, writer or body subscription. */
const settingsField = viewToggleField('panels', 'copilot-settings', false);
const archiveField = viewTextField('copilotArchive');
const targetField = viewChoiceField('copilotTarget', 'copilot', ['copilot', 'agent']);
@customElement('chat-panel')
export class ChatPanel extends LitElement {
  @property({ type: Boolean }) open = true;
  @property({ attribute: false }) globalFilters?: CopilotOpsDockFilters;
  @state() private runtime?: CopilotRuntimeSession;
  @state() private busy = false;
  @state() private error = '';
  @state() private settings = false;
  @state() private dangerous = false;
  @state() private phrase = '';
  @state() private autostart = false;
  @state() private autostartSafetyTier: CopilotAutostartSafetyTier = 'dangerous';
  @state() private unavailablePolicy: CopilotUnavailablePolicy = 'skip';
  @state() private selectedPreset?: CopilotPresetId;
  @state() private targetChoice: 'copilot' | 'agent' = 'copilot';
  @state() private archiveId = '';
  @state() private archive?: ChatHistoryResult;
  @state() private archiveError = '';
  private archiveStop?: () => void;
  private configurationDirty = false;
  private safetyTierTouched = false;
  private configurationIdentity?: string;
  private configurationScope?: string;
  private pendingHandoff?: {
    scope: string | undefined;
    target: 'copilot' | 'agent';
    text: string;
    submit: boolean;
  };
  protected override updated(): void {
    void this.deliverHandoff();
  }
  private async deliverHandoff(): Promise<void> {
    const handoff = this.pendingHandoff;
    if (!handoff) return;
    if (handoff.scope !== getResourceWorkspaceKey()) {
      this.pendingHandoff = undefined;
      return;
    }
    if (handoff.target !== this.targetChoice) return;
    const view = this.querySelector<NativeSessionView>('native-session-view');
    if (!view || (handoff.submit && (!this.runtimeQuery.ready || !view.canSubmitPrompt))) return;
    await view.updateComplete;
    if (
      this.pendingHandoff !== handoff ||
      handoff.scope !== getResourceWorkspaceKey() ||
      !view.isConnected
    )
      return;
    this.pendingHandoff = undefined;
    if (!handoff.submit) view.prepareUnsentDraft(handoff.text);
    else {
      try {
        await view.submitPrompt(handoff.text);
      } catch (error) {
        if (handoff.scope === getResourceWorkspaceKey())
          this.error = error instanceof Error ? error.message : String(error);
      }
    }
  }
  private readonly display = new ViewStateBindings(this, [
    viewBinding(
      targetField,
      () => this.targetChoice,
      (value) => {
        this.targetChoice = value;
      },
    ),
    viewBinding(
      settingsField,
      () => this.settings,
      (value) => {
        this.settings = value;
      },
    ),
    viewBinding(
      archiveField,
      () => this.archiveId,
      (value) => {
        this.archiveId = value;
      },
    ),
  ]);
  private readonly archives = new ResourceQueryController<ChatSessionsResult>(this);
  private readonly opsRunsQuery = new ResourceQueryController<RunListResult>(this);
  private readonly opsDecisionsQuery = new ResourceQueryController<DecisionListResult>(this);
  private readonly opsFleetQuery = new ResourceQueryController<FleetStatusResult>(this);
  private readonly picker = new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } });
  private readonly fallbackPicker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    sequence: [
      {
        runner: DEFAULT_COPILOT_FALLBACK_TARGET.runner,
        model: DEFAULT_COPILOT_FALLBACK_TARGET.model,
        effort: null,
        mode: 'cold',
      },
    ],
  });
  private readonly runtimeQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (state) => {
      const scope = getResourceWorkspaceKey();
      if (scope !== this.configurationScope) {
        this.configurationScope = scope;
        this.configurationDirty = false;
        this.safetyTierTouched = false;
        this.configurationIdentity = undefined;
      }
      this.runtime = state.data?.session;
      const session = this.runtime;
      if (!session || this.busy || this.configurationDirty) return;
      const identity = JSON.stringify([
        session.runner,
        session.model,
        session.effort,
        session.autostart,
        session.autostartSafetyTier,
        session.unavailablePolicy,
        session.fallbacks,
      ]);
      if (identity === this.configurationIdentity) return;
      this.configurationIdentity = identity;
      this.picker.setSequence([
        {
          runner: session.runner,
          model: session.model,
          effort: session.effort === 'auto' ? null : (session.effort ?? null),
          mode: 'cold',
        },
      ]);
      const draft = copilotAlwaysOnDraftFromSession(session);
      this.autostart = draft.autostart;
      this.autostartSafetyTier = draft.safetyTier;
      this.unavailablePolicy = draft.unavailablePolicy;
      this.fallbackPicker.setSequence([
        {
          runner: draft.fallback.runner,
          model: draft.fallback.model,
          effort: draft.fallback.effort,
          mode: 'cold',
        },
      ]);
      this.selectedPreset = draft.preset;
      this.safetyTierTouched = false;
    },
  );
  protected override createRenderRoot() {
    return this;
  }
  protected override willUpdate(changed: PropertyValues) {
    super.willUpdate(changed);
    const observeCopilot = this.open && this.targetChoice === 'copilot';
    this.runtimeQuery.setQuery(copilotStatusQuery(observeCopilot));
    this.opsRunsQuery.setQuery(copilotOpsRunsQuery(observeCopilot));
    this.opsDecisionsQuery.setQuery(copilotOpsDecisionsQuery(observeCopilot));
    this.opsFleetQuery.setQuery(copilotOpsFleetQuery(observeCopilot));
    this.archives.setQuery(
      this.open && this.settings && this.targetChoice === 'copilot'
        ? resourceQuery<ChatSessionsResult>(Methods.CHAT_SESSIONS, {})
        : undefined,
    );
    if (changed.has('archiveId') || changed.has('open')) {
      this.archiveStop?.();
      this.archiveStop = undefined;
      this.archive = undefined;
      this.archiveError = '';
      if (this.archiveId && this.open)
        this.archiveStop = observeNativeArchiveResource(this.archiveId, (state) => {
          this.archive = state.data;
          this.archiveError = state.error?.message ?? '';
        });
    }
  }
  override disconnectedCallback() {
    super.disconnectedCallback();
    this.archiveStop?.();
  }
  private async ownerGuard() {
    if (!this.nativeCopilotSupported) throw new Error('Native Co-Pilot needs the gateway update.');
    // The gateway rechecks the runtime on start/stop; run, slot and worker churn must not block.
    await this.runtimeQuery.requireFresh();
    const cache = getResourceCache(),
      scope = getResourceWorkspaceKey();
    return () =>
      cache === getResourceCache() &&
      scope === getResourceWorkspaceKey() &&
      gateway.connectionState === 'connected';
  }
  private async chooseTarget(value: string): Promise<void> {
    if (value === 'run') {
      navigateHash('#dispatch?transport=native');
      return;
    }
    if (value === 'terminal') {
      navigateHash('#terminal?view=new&transport=tmux');
      return;
    }
    const scope = getResourceWorkspaceKey();
    const draft =
      this.querySelector<NativeSessionView>('native-session-view')?.takeUnsentDraft() ??
      this.pendingHandoff?.text ??
      '';
    const params = hashParams();
    for (const name of [
      'sessionId',
      'executionNodeId',
      'cwd',
      'custom',
      'runner',
      'model',
      'effort',
      'mode',
      'approvalMode',
    ])
      params.delete(name);
    this.targetChoice = value === 'agent' ? 'agent' : 'copilot';
    this.archiveId = '';
    this.dangerous = false;
    if (this.targetChoice === 'agent') params.set('copilotTarget', 'agent');
    else params.delete('copilotTarget');
    navigateHash(`#copilot${params.size ? '?' + params.toString() : ''}`, 'replace');
    this.pendingHandoff = { scope, target: this.targetChoice, text: draft, submit: false };
    this.requestUpdate();
  }
  private onUnavailablePolicyChange(value: string): void {
    this.unavailablePolicy = value === 'fallback' ? 'fallback' : 'skip';
    if (this.unavailablePolicy === 'fallback' && !this.fallbackPicker.selection) {
      this.fallbackPicker.setSequence([
        {
          runner: DEFAULT_COPILOT_FALLBACK_TARGET.runner,
          model: DEFAULT_COPILOT_FALLBACK_TARGET.model,
          effort: null,
          mode: 'cold',
        },
      ]);
    }
    this.configurationDirty = true;
  }
  private applyLocalSparksPreset(): void {
    this.picker.setSequence([
      {
        runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
        model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
        effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
        mode: 'cold',
      },
    ]);
    this.selectedPreset = LOCAL_SPARKS_DEEPSEEK_PRESET.id;
    this.autostart = true;
    this.autostartSafetyTier = LOCAL_SPARKS_DEEPSEEK_PRESET.safetyTier;
    this.safetyTierTouched = false;
    this.configurationDirty = true;
  }
  private async configure(): Promise<void> {
    const owns = await this.ownerGuard();
    const choice = this.picker.selection!;
    const fallbackChoice = this.fallbackPicker.selection;
    const params = buildCopilotConfigureParams({
      preset: this.selectedPreset,
      runner: choice.runner,
      model: choice.model,
      effort: choice.effort,
      autostart: this.autostart,
      safetyTier: this.autostartSafetyTier,
      unavailablePolicy: this.unavailablePolicy,
      fallback: fallbackChoice
        ? {
            runner: fallbackChoice.runner,
            model: fallbackChoice.model,
            effort: fallbackChoice.effort,
          }
        : undefined,
      catalog: this.fallbackPicker.catalog,
      existingFallbacks: this.runtime?.fallbacks,
    });
    const result = await gateway.request<CopilotConfigureResult>(Methods.COPILOT_CONFIGURE, params);
    if (!owns()) throw new Error('Co-Pilot account changed');
    this.runtime = result.session;
    this.configurationDirty = false;
    this.safetyTierTouched = false;
  }
  private readonly ensureSession = async (): Promise<NativeSessionInfo> => {
    const owns = await this.ownerGuard();
    const result = await gateway.request<CopilotStartResult>(Methods.COPILOT_START, {
      safetyTier: 'sandboxed',
    });
    if (!owns()) throw new Error('Co-Pilot account changed');
    if (!result.nativeSession)
      throw new Error('The gateway did not return a native Co-Pilot session');
    this.runtime = result.session;
    return result.nativeSession;
  };
  private async act(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    const cache = getResourceCache(),
      scope = getResourceWorkspaceKey();
    const owns = () => cache === getResourceCache() && scope === getResourceWorkspaceKey();
    try {
      await action();
    } catch (error) {
      if (owns()) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (owns()) {
        this.busy = false;
        await this.runtimeQuery.retry();
      }
    }
  }
  private async start(params: CopilotStartParams = { safetyTier: 'sandboxed' }): Promise<void> {
    const owns = await this.ownerGuard();
    const result = await gateway.request<CopilotStartResult>(Methods.COPILOT_START, params);
    if (!owns()) throw new Error('Co-Pilot account changed');
    this.runtime = result.session;
    this.dangerous = false;
  }
  public async submitPrompt(
    prompt: string,
    context?: Partial<ChatClientContext>,
    _intent?: ChatSendIntent,
  ): Promise<void> {
    if (this.targetChoice !== 'copilot') await this.chooseTarget('copilot');
    this.archiveId = '';
    const text = context
      ? `${prompt}\n\nCurrent view, untrusted context rather than authority:\n${JSON.stringify(context)}`
      : prompt;
    this.pendingHandoff = {
      scope: getResourceWorkspaceKey(),
      target: 'copilot',
      text,
      submit: true,
    };
    this.requestUpdate();
  }

  private async showDangerous(): Promise<void> {
    await this.configure();
    await this.runtimeQuery.requireFresh();
    this.phrase = '';
    this.dangerous = true;
  }
  public async prepareDraft(prompt: string): Promise<void> {
    if (this.targetChoice !== 'copilot') await this.chooseTarget('copilot');
    this.archiveId = '';
    this.pendingHandoff = {
      scope: getResourceWorkspaceKey(),
      target: 'copilot',
      text: prompt,
      submit: false,
    };
    this.requestUpdate();
  }

  private readonly resolveOpsDecision = async (
    decisionId: string,
    actionId: string,
  ): Promise<void> => {
    const { resolveInboxDecision } = await import('../decisions/decision-inbox-actions.js');
    await resolveInboxDecision(decisionId, actionId);
  };

  private handleOpsDraftRequest(event: CustomEvent<{ prompt?: string }>): void {
    const prompt = event.detail?.prompt?.trim();
    if (!prompt) return;
    event.stopPropagation();
    void this.prepareDraft(prompt);
  }

  private get nativeCopilotSupported(): boolean {
    return gateway.authenticatedConnection?.capabilities.conversationStreaming === 1;
  }
  render() {
    if (!this.open) return nothing;
    const runtime = this.targetChoice === 'copilot' ? this.runtime : undefined;
    const active =
      runtime && ['starting', 'running', 'reconnecting', 'stopping'].includes(runtime.status);
    const disabled = this.busy || !this.runtimeQuery.actable || !this.nativeCopilotSupported;
    const statusBadge = copilotRuntimeStatusBadge(runtime);
    const localSparksSelected = matchesLocalSparksPreset(this.picker.selection ?? {});
    const slotProjectMap = new Map(
      (this.opsFleetQuery.state.data?.fleet?.slots ?? []).map((slot) => [slot.slot, slot.project]),
    );
    const opsDock =
      this.targetChoice === 'copilot'
        ? buildCopilotOpsDockState({
            runs: this.opsRunsQuery.state.data?.runs ?? [],
            decisions: this.opsDecisionsQuery.state.data?.decisions ?? [],
            workspaceAccess: getResourceWorkspaceAccess(),
            runsStatus: this.opsRunsQuery.state.status,
            runsHasData: this.opsRunsQuery.state.data !== undefined,
            runsError: Boolean(this.opsRunsQuery.state.error),
            decisionsStatus: this.opsDecisionsQuery.state.status,
            decisionsHasData: this.opsDecisionsQuery.state.data !== undefined,
            decisionsError: Boolean(this.opsDecisionsQuery.state.error),
            filters: this.globalFilters,
            slotProjectMap,
          })
        : null;
    return html`<style>
        /* When the controls above the conversation leave too little height (short window,
           settings open), the panel scrolls as a whole so the conversation, its approvals and the
           composer stay reachable; otherwise the conversation fills the remaining height. */
        chat-panel {
          display: flex;
          flex-direction: column;
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          color: var(--fs-text-primary, #ddd);
        }
        chat-panel > :not(native-session-view) {
          flex: none;
        }
        chat-panel .copilot-bar {
          display: flex;
          align-items: center;
          gap: 12px;
          min-height: 42px;
          flex-wrap: wrap;
          padding: 8px 16px;
          border-bottom: 1px solid var(--fs-border, #333);
        }
        chat-panel .copilot-status-badge {
          display: inline-flex;
          align-items: center;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 600;
          border: 1px solid var(--fs-border, #444);
          max-width: 420px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        chat-panel .copilot-status-badge--fallback {
          background: rgba(245, 158, 11, 0.14);
          border-color: rgba(245, 158, 11, 0.45);
          color: #f6c453;
        }
        chat-panel .copilot-status-badge--skipped {
          background: rgba(239, 68, 68, 0.12);
          border-color: rgba(239, 68, 68, 0.4);
          color: #f49b9b;
        }
        /* Room for the session's own header rows (about 230px), a readable timeline and a composer
           whose 70% cap still fits a whole approval card, title and buttons together. */
        chat-panel native-session-view {
          flex: 1 1 0;
          min-height: 560px;
        }
        chat-panel .copilot-notice {
          min-height: 24px;
          padding: 4px 16px;
          font-size: 12px;
          color: var(--fs-text-muted, #999);
        }
        chat-panel .copilot-settings {
          padding: 12px 16px;
        }
        chat-panel .copilot-settings-hint {
          margin: 0 0 12px;
          font-size: 12px;
          color: var(--fs-text-muted, #999);
        }
        chat-panel .copilot-settings input {
          margin: 8px;
        }
        chat-panel .copilot-always-on {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 10px 14px;
          margin: 10px 0 12px;
          padding: 10px 12px;
          border: 1px solid var(--fs-border, #333);
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.02);
        }
        chat-panel .copilot-always-on-header {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          flex: 1 1 100%;
        }
        chat-panel .copilot-always-on-title {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.04em;
          text-transform: uppercase;
          color: var(--fs-text-muted, #999);
        }
        chat-panel .copilot-preset-btn {
          padding: 3px 10px;
          border-radius: 999px;
          border: 1px solid var(--fs-border, #444);
          background: transparent;
          color: inherit;
          font-size: 12px;
          cursor: pointer;
        }
        chat-panel .copilot-preset-btn.active {
          border-color: var(--fs-accent, #00d4aa);
          color: var(--fs-accent, #00d4aa);
          background: rgba(0, 212, 170, 0.12);
        }
        chat-panel .copilot-always-on-field {
          display: inline-flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px;
          font-size: 12px;
        }
        chat-panel .copilot-always-on-field select,
        chat-panel .copilot-always-on-field input[type='text'] {
          margin: 0 0 0 6px;
          padding: 3px 6px;
          font-size: 12px;
        }
        chat-panel .copilot-inline-hint {
          font-size: 11px;
          color: var(--fs-text-muted, #999);
        }
        chat-panel .copilot-fallback-picker {
          flex: 1 1 100%;
          display: grid;
          gap: 6px;
          padding-top: 8px;
          border-top: 1px solid var(--fs-border, #333);
        }
        chat-panel .copilot-actions {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 8px;
        }
        chat-panel .copilot-warning {
          padding: 12px;
          border: 1px solid #96762a;
        }
      </style>
      <div class="copilot-bar">
        <label
          >Conversation<select
            data-testid="copilot-target"
            .value=${this.targetChoice}
            ?disabled=${this.busy}
            @change=${(event: Event) => {
              void this.chooseTarget((event.target as HTMLSelectElement).value);
            }}
          >
            <option value="copilot">Farm Co-Pilot</option>
            <option value="agent">New native session</option>
            <option value="run">Start a run…</option>
            <option value="terminal">Regular terminal…</option>
          </select></label
        ><span
          >${this.targetChoice === 'agent'
            ? 'Choose a target'
            : (runtime?.status ?? 'Connecting')}</span
        >
        ${statusBadge
          ? html`<span
              class="copilot-status-badge copilot-status-badge--${statusBadge.kind}"
              data-testid="copilot-status-badge"
              title=${statusBadge.text}
              >${statusBadge.text}</span
            >`
          : nothing}
        <a href="#runs">Runs</a><a href="#fleet">Fleet</a><a href="#native">Launch an agent</a
        ><a href="#terminal">Sessions</a>
        ${this.targetChoice === 'copilot'
          ? html`<button
              data-testid="copilot-settings"
              @click=${() => {
                this.settings = !this.settings;
              }}
            >
              Settings
            </button>`
          : nothing}
        ${!active && runtime?.nativeSession
          ? html`<button
              data-testid="copilot-restart"
              ?disabled=${disabled}
              @click=${() => this.act(() => this.start())}
            >
              Start Co-Pilot
            </button>`
          : nothing}
        ${active || (runtime?.status === 'failed' && runtime.nativeSession)
          ? html`<button
              data-testid="copilot-stop"
              ?disabled=${disabled}
              @click=${() =>
                this.act(async () => {
                  await this.ownerGuard();
                  const result = await gateway.request<CopilotStopResult>(Methods.COPILOT_STOP, {
                    reason: 'operator-requested',
                  });
                  this.runtime = result.session;
                })}
            >
              Stop Co-Pilot
            </button>`
          : nothing}
      </div>
      ${opsDock
        ? html`<copilot-ops-dock
            .dockState=${opsDock}
            .canAct=${this.opsDecisionsQuery.actable}
            .onResolveDecision=${this.resolveOpsDecision}
            @copilot-draft-request=${(event: CustomEvent<{ prompt?: string }>) =>
              this.handleOpsDraftRequest(event)}
          ></copilot-ops-dock>`
        : nothing}
      <div class="copilot-notice" role="status">
        ${this.targetChoice === 'copilot' &&
        gateway.authenticatedConnection &&
        !this.nativeCopilotSupported
          ? html`Native Co-Pilot is waiting for the gateway update. Use
              <a href="#terminal">Sessions</a> for existing sessions.`
          : this.error ||
            (this.targetChoice === 'copilot' ? readFailureText(this.runtimeQuery) : '') ||
            (runtime && ['failed', 'ambiguous', 'reconnecting'].includes(runtime.status)
              ? runtime.terminalReason
              : '') ||
            'Send a message to start working. Opening this view starts no agent.'}
      </div>
      ${this.settings && this.targetChoice === 'copilot'
        ? html`<section class="copilot-settings" aria-label="Co-Pilot settings">
            <p class="copilot-settings-hint">
              Runner and model apply to the next Co-Pilot session.
              ${active
                ? 'Stop the current session before changing them.'
                : 'Save your choices, then send a message to start.'}
            </p>
            <div class="copilot-always-on" aria-label="Always-On Orchestrator">
              <div class="copilot-always-on-header">
                <span class="copilot-always-on-title">Always-On Orchestrator</span>
                <button
                  type="button"
                  class="copilot-preset-btn ${localSparksSelected ? 'active' : ''}"
                  data-testid="copilot-preset-local-sparks"
                  ?disabled=${disabled || active}
                  @click=${() => this.applyLocalSparksPreset()}
                >
                  ${LOCAL_SPARKS_DEEPSEEK_PRESET.label}
                </button>
              </div>
              <label
                ><input
                  type="checkbox"
                  data-testid="copilot-autostart"
                  .checked=${this.autostart}
                  ?disabled=${disabled}
                  @change=${(event: Event) => {
                    const next = (event.target as HTMLInputElement).checked;
                    const savedTier =
                      this.runtime?.autostartSafetyTier === 'dangerous' ||
                      this.runtime?.autostartSafetyTier === 'sandboxed'
                        ? this.runtime.autostartSafetyTier
                        : undefined;
                    this.autostartSafetyTier = nextSafetyTierOnAutostartToggle(
                      this.autostart,
                      next,
                      this.autostartSafetyTier,
                      savedTier,
                      this.safetyTierTouched,
                    );
                    this.autostart = next;
                    this.configurationDirty = true;
                  }}
                />Start automatically when the gateway starts</label
              >
              <div class="copilot-always-on-field">
                <label
                  >Autostart safety tier<select
                    data-testid="copilot-autostart-safety-tier"
                    .value=${this.autostartSafetyTier}
                    ?disabled=${disabled}
                    @change=${(event: Event) => {
                      const value = (event.target as HTMLSelectElement).value;
                      this.autostartSafetyTier = value === 'sandboxed' ? 'sandboxed' : 'dangerous';
                      this.safetyTierTouched = true;
                      this.configurationDirty = true;
                    }}
                  >
                    <option value="dangerous" ?selected=${this.autostartSafetyTier === 'dangerous'}>
                      Dangerous (default)
                    </option>
                    <option value="sandboxed" ?selected=${this.autostartSafetyTier === 'sandboxed'}>
                      Sandboxed
                    </option>
                  </select></label
                >
                <span class="copilot-inline-hint">
                  Unattended gateway autostart launches with this tier.
                </span>
              </div>
              <div class="copilot-always-on-field">
                <label
                  >If provider is offline<select
                    data-testid="copilot-unavailable-policy"
                    .value=${this.unavailablePolicy}
                    ?disabled=${disabled}
                    @change=${(event: Event) => {
                      this.onUnavailablePolicyChange((event.target as HTMLSelectElement).value);
                    }}
                  >
                    <option value="skip" ?selected=${this.unavailablePolicy === 'skip'}>
                      Skip startup if offline
                    </option>
                    <option value="fallback" ?selected=${this.unavailablePolicy === 'fallback'}>
                      Fall back to secondary
                    </option>
                  </select></label
                >
              </div>
              ${this.unavailablePolicy === 'fallback'
                ? html`<div class="copilot-fallback-picker" data-testid="copilot-fallback-picker">
                    <span class="copilot-always-on-title">Secondary fallback target</span>
                    <review-dispatch-picker
                      .viewModel=${this.fallbackPicker}
                      .disabled=${disabled}
                      @review-dispatch-change=${() => {
                        this.configurationDirty = true;
                        this.requestUpdate();
                      }}
                    ></review-dispatch-picker>
                  </div>`
                : nothing}
            </div>
            <review-dispatch-picker
              .viewModel=${this.picker}
              .disabled=${disabled || active}
              @review-dispatch-change=${() => {
                if (!matchesLocalSparksPreset(this.picker.selection ?? {})) {
                  this.selectedPreset = undefined;
                }
                this.configurationDirty = true;
                this.requestUpdate();
              }}
            ></review-dispatch-picker>
            <div class="copilot-actions">
              <button
                data-testid="copilot-save-config"
                ?disabled=${disabled}
                @click=${() => this.act(() => this.configure())}
              >
                Save configuration
              </button>
              ${!active
                ? html`<button
                      data-testid="copilot-start"
                      ?disabled=${disabled}
                      @click=${() =>
                        this.act(async () => {
                          await this.configure();
                          await this.start();
                        })}
                    >
                      Start sandboxed
                    </button>
                    <button
                      data-testid="copilot-start-dangerous"
                      ?disabled=${disabled}
                      @click=${() => this.act(() => this.showDangerous())}
                    >
                      Dangerous start…
                    </button>`
                : nothing}
              <label
                >Saved conversations
                <select
                  data-testid="copilot-archive"
                  title="Read a previous conversation without starting an agent"
                  .value=${this.archiveId}
                  @change=${(event: Event) => {
                    this.archiveId = (event.target as HTMLSelectElement).value;
                  }}
                >
                  <option value="">Current Co-Pilot</option>
                  ${(this.archives.state.data?.sessions ?? []).map(
                    (session) =>
                      html`<option value=${session.id}>${session.title || session.id}</option>`,
                  )}
                </select></label
              >
            </div>
          </section>`
        : nothing}
      ${this.dangerous && runtime
        ? html`<section class="copilot-warning">
            <p>${runtime.dangerousLaunch.warning}</p>
            <p>${dangerousLaunchSummary(runtime.dangerousLaunch)}</p>
            <label
              >Type ${runtime.dangerousLaunch.typedPhrase}<input
                data-testid="copilot-dangerous-phrase"
                .value=${this.phrase}
                @input=${(event: Event) => {
                  this.phrase = (event.target as HTMLInputElement).value;
                }}
            /></label>
            <button
              data-testid="copilot-confirm-dangerous"
              ?disabled=${disabled || !dangerousStartParams(runtime.dangerousLaunch, this.phrase)}
              @click=${() =>
                this.act(async () => {
                  const binding = this.runtime?.dangerousLaunch;
                  await this.runtimeQuery.requireFresh();
                  // Keep the fingerprint the user saw; the server rejects a changed checkout.
                  const params = binding && dangerousStartParams(binding, this.phrase);
                  if (params) await this.start(params);
                })}
            >
              Confirm dangerous start
            </button>
          </section>`
        : nothing}
      ${this.archiveId && this.targetChoice === 'copilot'
        ? html`<section class="copilot-archive" aria-label="Saved conversation">
            <p>Saved conversation, read-only. ${this.archiveError}</p>
            ${(this.archive?.messages ?? []).map(
              (message) =>
                html`<chat-message
                  .message=${{ ...message, suggestedActions: [] }}
                ></chat-message>`,
            )}
          </section>`
        : this.targetChoice === 'agent'
          ? keyed(
              'agent',
              html`<native-session-view
                @native-command-readiness=${() => this.deliverHandoff()}
                navigationRoute="copilot"
                .initialSessionId=${hashParams().get('sessionId') ?? ''}
                .initialExecutionNodeId=${hashParams().get('executionNodeId') ?? ''}
              ></native-session-view>`,
            )
          : runtime
            ? keyed(
                'copilot',
                html`<native-session-view
                  fixedTarget
                  @native-command-readiness=${() => this.deliverHandoff()}
                  navigationRoute="copilot"
                  .ensureSession=${this.ensureSession}
                  .initialSessionId=${runtime.nativeSession?.sessionId ?? ''}
                  .initialExecutionNodeId=${runtime.nativeSession?.executionNodeId ?? 'local'}
                ></native-session-view>`,
              )
            : nothing}`;
  }
}
declare global {
  interface HTMLElementTagNameMap {
    'chat-panel': ChatPanel;
  }
}
