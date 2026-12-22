import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { live } from 'lit/directives/live.js';

import {
  NATIVE_SESSION_NAME_MAX_LENGTH,
  type NativeApprovalMode,
  type NativeSessionInfo,
  recordedApprovalMode,
  resolveQuickAsksForContext,
  type SlotStatus,
} from '@farmslot/protocol';

import { getState } from '../../../state.js';
import { safeLsSet } from '../../../utils/storage.js';
import { navigateHash } from '../../../utils/url-state.js';
import { renderObservableWorkToggle } from '../../shared/observable-work-toggle.js';
import {
  resolveEffectiveLauncherMode,
  resolveSlotForLaunchChoice,
  type UnifiedLauncherLaunchResult,
  type UnifiedLauncherMode,
} from '../../shared/unified-session-launcher-model.js';
import { renderAttachButton, renderComposerAttachmentStrip } from '../native-attachments.js';
import { isComposerSubmit } from '../native-composer-actions.js';
import type { NativeProfileSelection } from '../native-profiles.js';
import type { NativeWorkspacePickDetail } from '../native-workspace-picker.js';
import type { SessionListStatus } from '../native-workspace-picker-farms.js';
import {
  isBrowserVoiceDictationSupported,
  renderVoiceDictationBar,
  renderVoiceDictationButton,
} from '../voice-dictation-controller.js';

import {
  addDraftFiles,
  handleComposerDragLeave,
  handleComposerDragOver,
  handleComposerDrop,
  handleComposerPaste,
  removeDraftAttachment,
  triggerFilePicker,
} from './native-session-view-card-attachment-effects.js';
import {
  openQuickAsksSettings,
  startVoiceDictation,
} from './native-session-view-composer-effects.js';
import {
  chooseCustomLaunch,
  chooseLaunch,
  filledLaunches,
} from './native-session-view-launch-effects.js';
import { recentLaunchFolders, rememberFlowLaunch } from './native-session-view-launch-memory.js';
import {
  currentMultimodalCapabilities,
  isCreateButtonDisabled,
  resolveEffectiveQuickAskContext,
  resolveLaunchChoices,
  resolveLaunchSelectionKey,
} from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

export function renderApprovalModeControl(
  host: NativeSessionViewState,
  session?: NativeSessionInfo,
) {
  if (host.fixedTarget) {
    return html`<span class="meta">Tool policy follows the Co-Pilot launch confirmation.</span>`;
  }
  if (host.worker) return nothing;
  const pending = session?.approvalModePending;
  const selected = pending ?? (session ? recordedApprovalMode(session) : host.approvalMode);
  return html`<label
      >Tool approvals<sleek-select
        compact
        mode="modal"
        heading="Tool approvals"
        description="Control whether native tools ask for approval before running."
        data-testid="native-approval-mode"
        .value=${live(selected)}
        ?disabled=${session
          ? !host.canChangeApprovalMode || !session.capabilities.approvalModes
          : host.busy}
        @change=${(event: Event) => {
          const mode: NativeApprovalMode =
            (event.target as HTMLElement & { value: string }).value === 'bypass' ? 'bypass' : 'ask';
          if (session) void host.setApprovalMode(mode);
          else {
            host.approvalMode = mode;
            host.syncLaunchUrl();
          }
        }}
      >
        <option value="ask" data-subtitle="Prompt before running shell or file-modifying tools">
          Ask
        </option>
        <option
          value="bypass"
          data-subtitle="Run tools automatically without confirmation prompts"
          data-badge="Yolo"
          data-badge-tone="warn"
        >
          Bypass / yolo
        </option>
      </sleek-select></label
    >
    ${session && pending && !host.currentApprovalAcknowledgement
      ? html`<span class="meta">Approval change unconfirmed. Retry before sending.</span>
          <button
            data-testid="native-approval-retry"
            ?disabled=${!host.canChangeApprovalMode}
            @click=${() => void host.setApprovalMode(pending)}
          >
            Retry approval change
          </button>`
      : nothing}
    ${session && !session.capabilities.approvals
      ? html`<span class="meta">This runner's native tools do not request approval.</span>`
      : nothing}`;
}

function renderLaunchSummaryText(host: NativeSessionViewState) {
  const choices = resolveLaunchChoices(host);
  const selectedKey = resolveLaunchSelectionKey(host);
  const selected = choices.find((choice) => choice.key === selectedKey);
  const unavailableNode = host.catalog?.executionNodes?.find(
    (node) => node.executionNodeId === host.executionNodeId && node.unavailableReason,
  );
  const summaryParts = [
    selected ? `${selected.label} · ${selected.cwd}` : '',
    unavailableNode ? `${unavailableNode.executionNodeId} · Unavailable` : '',
  ].filter(Boolean);
  if (summaryParts.length === 0) {
    const first = choices[0];
    if (first) {
      summaryParts.push(
        `${first.label} · ${first.cwd}${first.unavailableReason ? ' · Unavailable' : ''}`,
      );
    }
  }
  return summaryParts.length
    ? html`<span class="sr-only">${summaryParts.join(' — ')}</span>`
    : nothing;
}

function renderLaunchQuickAsks(host: NativeSessionViewState) {
  if (!host.fixedTarget || host.hideQuickAsks || host.prompt.trim() || host.busy) return nothing;
  const asks = resolveQuickAsksForContext(
    resolveEffectiveQuickAskContext(host),
    host.quickAskConfig,
  );
  return html`<div
    class="quick-steer-bar"
    role="toolbar"
    aria-label="Quick Asks"
    data-testid="native-launch-quick-asks"
  >
    ${asks.map(
      (ask) =>
        html`<button
          type="button"
          class="quick-steer-chip"
          data-quick-ask="true"
          data-testid=${`native-quick-ask-chip-${ask.id}`}
          title=${ask.prompt}
          @click=${() => {
            void host.submitPrompt(ask.prompt).catch((err: unknown) => {
              host.error = err instanceof Error ? err.message : String(err);
            });
          }}
        >
          <span class="quick-steer-chip-glyph" aria-hidden="true">✦</span>
          <span>${ask.label}</span>
        </button>`,
    )}
    <button
      type="button"
      class="quick-steer-chip quick-steer-chip--config"
      data-testid="native-quick-asks-config"
      aria-label="Configure Quick Asks"
      title="Configure Quick Asks in Settings"
      @click=${() => openQuickAsksSettings()}
    >
      <span aria-hidden="true">⚙</span>
    </button>
  </div>`;
}

function renderLaunchAdvanced(host: NativeSessionViewState) {
  const supportsProfiles = host.catalog?.contexts.some(
    (context) =>
      (context.executionNodeId ?? 'local') === host.executionNodeId && context.supportsProfiles,
  );
  const runnerModes =
    host.catalog?.runners.find((option) => option.runner === host.runner)?.modes ?? [];
  return html`<details class="launch-advanced" data-testid="native-advanced">
    <summary>Advanced</summary>
    ${supportsProfiles
      ? keyed(
          host.revision,
          html`<native-profiles
            .api=${host.api}
            .executionNodeId=${host.executionNodeId}
            .runner=${host.runner}
            .disabled=${host.busy || !host.connected}
            .manageable=${false}
            .showWhenEmpty=${host.showAccountProfiles}
            @native-profile-change=${(event: CustomEvent<NativeProfileSelection>) => {
              const selected = event.detail;
              if (selected.executionNodeId !== host.executionNodeId) return;
              host.error = '';
              host.profile = selected.profile;
              host.profileReady = selected.ready;
              host.profileNodeId = selected.executionNodeId;
              if (selected.profile && selected.profile.runner !== host.runner) {
                host.runner = selected.profile.runner;
                host.model =
                  host.catalog?.runners.find((option) => option.runner === host.runner)
                    ?.defaultModel ?? '';
                host.mode = 'default';
              }
            }}
          ></native-profiles>`,
        )
      : nothing}
    <label
      >Interaction mode<sleek-select
        block
        mode="modal"
        heading="Interaction mode"
        description="Choose whether the runner starts in default execution or planning mode."
        data-testid="native-mode"
        .value=${host.mode}
        ?disabled=${host.busy}
        @change=${(e: Event) => {
          host.mode =
            (e.target as HTMLElement & { value: string }).value === 'plan' ? 'plan' : 'default';
          host.error = '';
          host.syncLaunchUrl();
        }}
      >
        ${runnerModes.map(
          (mode) =>
            html`<option
              value=${mode}
              data-subtitle=${mode === 'plan'
                ? 'Draft an implementation plan before editing files'
                : 'Standard interactive coding session'}
              .selected=${mode === 'plan' ? host.mode === 'plan' : host.mode === 'default'}
            >
              ${mode === 'plan' ? 'Plan' : 'Default'}
            </option>`,
        )}
      </sleek-select></label
    >
  </details>`;
}

function resolveLaunchTargetSlot(host: NativeSessionViewState): SlotStatus | undefined {
  if (host.fixedTarget || host.worker || host.customCwd) return undefined;
  const choices = resolveLaunchChoices(host);
  const selectedKey = resolveLaunchSelectionKey(host);
  const selected = choices.find((choice) => choice.key === selectedKey);
  const slots = host.fleetSlotsOverride ?? getState().fleet?.slots ?? [];
  return resolveSlotForLaunchChoice(selected, slots);
}

function renderSlotModeSwitcher(
  host: NativeSessionViewState,
  slot: SlotStatus,
  effectiveMode: UnifiedLauncherMode,
) {
  return html`<div class="unified-launcher-header">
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
        aria-selected=${String(effectiveMode === 'chat')}
        ?disabled=${host.busy}
        @click=${() => {
          host.launchMode = 'chat';
          host.error = '';
        }}
      >
        Freeform Chat
      </button>
      <button
        type="button"
        role="tab"
        class="unified-launcher-tab"
        data-testid="unified-launcher-tab-flow"
        aria-selected=${String(effectiveMode === 'flow')}
        ?disabled=${host.busy}
        @click=${() => {
          host.launchMode = 'flow';
          host.error = '';
        }}
      >
        Run Flow
      </button>
    </div>
    <span class="unified-launcher-slot-pill">${slot.slot} · ${slot.project}</span>
  </div>`;
}

function sessionListStatus(host: NativeSessionViewState): SessionListStatus {
  if (!host.connected || host.inventoryError) return 'failed';
  return host.inventoryCurrent || host.fixture ? 'current' : 'refreshing';
}

function renderLaunchWorkspacePicker(host: NativeSessionViewState) {
  return html`<label
    >Where to run<native-workspace-picker
      data-testid="native-context"
      .choices=${resolveLaunchChoices(host)}
      .catalogNodes=${host.catalog?.executionNodes ?? []}
      .unavailableNodes=${host.unavailableNodes}
      .sessions=${host.sessions}
      .recentFolders=${recentLaunchFolders}
      .sessionsStatus=${sessionListStatus(host)}
      .slots=${host.fleetSlotsOverride ?? getState().fleet?.slots}
      .runs=${getState().runs}
      .value=${resolveLaunchSelectionKey(host)}
      .executionNodeId=${host.executionNodeId}
      .cwd=${host.cwd}
      .customCwd=${host.customCwd}
      ?disabled=${host.busy}
      @change=${(event: Event) => {
        const detail = (event as CustomEvent<NativeWorkspacePickDetail | null>).detail;
        if (detail?.kind === 'custom' && detail.executionNodeId) {
          chooseCustomLaunch(host, detail.executionNodeId, detail.cwd);
          return;
        }
        const value =
          detail?.key ?? (event.target as (HTMLElement & { value?: string }) | null)?.value ?? '';
        chooseLaunch(host, value);
      }}
    >
      ${renderLaunchSummaryText(host)}
    </native-workspace-picker></label
  >`;
}

function renderLaunchControls(host: NativeSessionViewState) {
  if (host.fixedTarget) return nothing;
  return html`<div class="launch-controls">
      ${renderLaunchWorkspacePicker(host)}
      ${host.customCwd
        ? html`<label
            >Directory on ${host.executionNodeId}<input
              data-testid="native-cwd"
              .value=${host.cwd}
              ?disabled=${host.busy}
              @input=${(event: Event) => {
                filledLaunches.delete(host);
                host.cwd = (event.target as HTMLInputElement).value;
                host.error = '';
                host.syncLaunchUrl();
              }}
          /></label>`
        : nothing}
      <review-dispatch-picker
        .viewModel=${host.executionPicker}
        .discover=${false}
        .disabled=${host.busy}
        @review-dispatch-change=${() => {
          host.mode = 'default';
          host.error = '';
          host.syncLaunchUrl();
          host.requestUpdate();
        }}
      ></review-dispatch-picker>
      <label class="launch-session-name"
        >Session name<input
          type="text"
          data-testid="native-session-name-input"
          maxlength=${NATIVE_SESSION_NAME_MAX_LENGTH}
          placeholder="Optional session name…"
          .value=${host.sessionName ?? ''}
          ?disabled=${host.busy}
          @input=${(event: Event) => {
            host.sessionName = (event.target as HTMLInputElement).value;
            host.error = '';
          }}
      /></label>
    </div>

    ${host.renderApprovalMode()}
    ${renderObservableWorkToggle({
      checked: host.observableWork,
      disabled: host.busy,
      onChange: (checked) => {
        host.observableWork = checked;
      },
    })}
    ${renderLaunchAdvanced(host)}`;
}

export function renderNewSessionView(host: NativeSessionViewState) {
  const slot = resolveLaunchTargetSlot(host);
  const target = slot
    ? ({ kind: 'slot', slot } as const)
    : ({ kind: 'folder', executionNodeId: host.executionNodeId, cwd: host.cwd } as const);
  const effectiveMode = resolveEffectiveLauncherMode(target, host.launchMode);

  if (slot && effectiveMode === 'flow') {
    return html`<section class="new-session" data-testid="native-flow-launcher">
      ${renderSlotModeSwitcher(host, slot, effectiveMode)}
      <div class="launch-controls">${renderLaunchWorkspacePicker(host)}</div>
      <unified-session-launcher
        .target=${target}
        .executionPicker=${host.executionPicker}
        .initialMode=${'flow'}
        .hideModeTabs=${true}
        .disabled=${host.busy || !host.connected}
        @unified-launcher-launched=${(event: CustomEvent<UnifiedLauncherLaunchResult>) => {
          if (event.detail.kind !== 'run') return;
          rememberFlowLaunch(host, event.detail.slotId);
          navigateHash(`run/${event.detail.runId}`);
        }}
      ></unified-session-launcher>
    </section>`;
  }

  return html`<section
    class="new-session ${host.dragOver ? 'drag-over' : ''}"
    @dragover=${(event: DragEvent) => handleComposerDragOver(host, event)}
    @dragleave=${(event: DragEvent) => handleComposerDragLeave(host, event)}
    @drop=${(event: DragEvent) => handleComposerDrop(host, event, true)}
  >
    ${slot ? renderSlotModeSwitcher(host, slot, effectiveMode) : nothing}
    <label class="launch-prompt"
      >What would you like to work on?
      ${renderComposerAttachmentStrip(host.newSessionAttachments ?? [], (id) =>
        removeDraftAttachment(host, id, true),
      )}
      ${renderVoiceDictationBar({ controller: host.voiceDictation, target: 'new-prompt' })}
      ${renderLaunchQuickAsks(host)}
      <textarea
        data-testid="native-prompt"
        rows="7"
        .value=${host.prompt}
        ?disabled=${host.busy}
        @paste=${(event: ClipboardEvent) => handleComposerPaste(host, event, true)}
        @input=${(event: Event) => {
          host.prompt = (event.target as HTMLTextAreaElement).value;
          safeLsSet(host.key('new-prompt'), host.prompt);
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (isComposerSubmit(event, host.composerShortcut, true)) {
            event.preventDefault();
            if (!event.repeat && !isCreateButtonDisabled(host)) void host.create();
          }
        }}
      ></textarea>
    </label>
    ${renderLaunchControls(host)}
    <div class="actions">
      <button
        class="primary"
        data-testid="native-create"
        ?disabled=${isCreateButtonDisabled(host)}
        @click=${() => host.create()}
      >
        ${host.busy ? 'Starting…' : host.fixedTarget ? 'Send to Co-Pilot' : 'Start session'}
      </button>
      ${renderAttachButton({
        capabilities: currentMultimodalCapabilities(host),
        disabled: host.busy || !host.connected,
        count: host.newSessionAttachments?.length ?? 0,
        inputTestId: 'native-new-attachment-input',
        onTrigger: () => triggerFilePicker(host, '[data-testid="native-new-attachment-input"]'),
        onFiles: (files) => addDraftFiles(host, files, true),
      })}
      ${renderVoiceDictationButton({
        supported: isBrowserVoiceDictationSupported(host.voiceSttCapability),
        controller: host.voiceDictation,
        target: 'new-prompt',
        disabled: host.busy || !host.connected,
        testId: 'native-new-voice-dictate',
        onStart: () => startVoiceDictation(host, 'new-prompt'),
      })}
    </div>
  </section>`;
}
