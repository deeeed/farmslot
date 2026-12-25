import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  Methods,
  type NativeCommandReceipt,
  type NativeSessionInfo,
  resolveQuickAsksForContext,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  nativeDeliveryLabel,
} from '@farmslot/protocol/client-cache';
import { canSteerAllQueuedFollowUps } from '@farmslot/protocol/native-session-models/queued-followups';

import '../inline-token-composer.js';

import type {
  InlineTokenComposer,
  TokenActionDetail,
  TokensChangedDetail,
} from '../inline-token-composer.js';
import { draftTokenIds } from '../inline-token-draft.js';
import { renderAttachButton } from '../native-attachments.js';
import {
  confirmComposerAction,
  isComposerSecondarySubmit,
  isComposerSubmit,
  type NativeQueuedFollowUp,
  renderComposerActionButton,
  renderComposerStopButton,
  renderQueuedFollowUpsStrip,
  type resolveCommandCenterComposerState,
} from '../native-composer-actions.js';
import { draftAttachmentsKey } from '../native-draft-attachments-store.js';
import { splitDraftItems } from '../native-pasted-text.js';
import { renderSteerWaitingNote } from '../native-queued-controls-ui.js';
import { renderNativeSessionRequest } from '../native-session-request.js';
import { buildNativeSessionSteerChips } from '../native-session-steer-model.js';
import { type NativeSlashCommandSpec, renderSlashCommandMenu } from '../native-slash-commands.js';
import {
  isBrowserVoiceDictationSupported,
  renderVoiceDictationBar,
  renderVoiceDictationButton,
} from '../voice-dictation-controller.js';

import {
  renderManualSlotCloseDialog,
  renderManualSlotHoldingPill,
  requestCloseNativeSession,
} from './native-session-manual-slot-close.js';
import { runSessionAction, submitQuestionAnswers } from './native-session-view-action-effects.js';
import {
  addDraftFiles,
  handleComposerDragLeave,
  handleComposerDragOver,
  handleComposerDrop,
  handleComposerPaste,
  triggerFilePicker,
  uploadDraftAttachment,
} from './native-session-view-card-attachment-effects.js';
import {
  applyQuickSteerChip,
  cancelQueuedFollowUp,
  openQuickAsksSettings,
  startVoiceDictation,
} from './native-session-view-composer-effects.js';
import { cancelReplyOnEscape, renderReplyBanner } from './native-session-view-composer-extras.js';
import {
  composerDraft,
  handleTokenAction,
  handleTokensChanged,
} from './native-session-view-composer-field.js';
import {
  composerDraftRenderKey,
  flushDraftPersist,
  isTypedDraftOnlyUpdate,
  markTypedDraftOnly,
  scheduleDraftPersist,
} from './native-session-view-draft-persist.js';
import {
  currentMultimodalCapabilities,
  resolveEffectiveQuickAskContext,
} from './native-session-view-model.js';
import {
  activeQueuedEdit,
  cancelQueuedEdit,
  clearAllQueuedFollowUps,
  isSteeringAllQueued,
  saveQueuedEdit,
  startQueuedEdit,
  steerAllQueuedFollowUps,
  updateQueuedEditDraft,
} from './native-session-view-queued-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { sessionFiles, sessionMentionList } from './native-workspace-files.js';

type CommandCenterComposerState = ReturnType<typeof resolveCommandCenterComposerState>;

function renderQuickSteerBar(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  contextFill: NativeContextFillMetrics | null,
) {
  if (host.hideQuickAsks) return nothing;
  const resolvedQuickAsks = resolveQuickAsksForContext(
    resolveEffectiveQuickAskContext(host),
    host.quickAskConfig,
  );
  const steerChips = buildNativeSessionSteerChips({
    busy: session.state === 'running',
    hasDraft: host.draft.trim().length > 0,
    contextFillPercent: contextFill?.fillPercent ?? null,
    disabled: !host.inputAllowed || !host.connected || host.busy,
    voiceActive: host.voiceDictation.active,
    quickAsks: resolvedQuickAsks,
  });
  const showBar =
    steerChips.length > 0 ||
    (!host.draft.trim() &&
      !host.voiceDictation.active &&
      host.inputAllowed &&
      host.connected &&
      !host.busy);
  if (!showBar) return nothing;
  return html`<div
    class="quick-steer-bar"
    role="toolbar"
    aria-label="Quick Asks and steer prompts"
    data-testid="native-quick-steer-bar"
  >
    ${steerChips.map(
      (chip) =>
        html`<button
          type="button"
          class="quick-steer-chip"
          data-tone=${chip.tone}
          data-quick-ask=${chip.quickAsk ? 'true' : 'false'}
          data-testid=${`native-quick-steer-chip-${chip.id}`}
          aria-label=${chip.ariaLabel}
          data-tooltip=${chip.prompt}
          data-tooltip-pos="bottom-start"
          @click=${() => applyQuickSteerChip(host, chip)}
        >
          ${chip.quickAsk
            ? html`<span class="quick-steer-chip-glyph" aria-hidden="true">✦</span>`
            : nothing}
          <span>${chip.label}</span>
        </button>`,
    )}
    <button
      type="button"
      class="quick-steer-chip quick-steer-chip--config"
      data-testid="native-quick-asks-config"
      aria-label="Configure Quick Asks"
      data-tooltip="Configure Quick Asks in Settings"
      data-tooltip-pos="bottom-end"
      @click=${() => openQuickAsksSettings()}
    >
      <span aria-hidden="true">⚙</span>
    </button>
  </div>`;
}

function handleComposerKeydown(
  host: NativeSessionViewState,
  event: KeyboardEvent,
  composerState: CommandCenterComposerState,
  slashMatches: readonly NativeSlashCommandSpec[],
): void {
  if (event.isComposing) return;
  if (sessionMentionList(host)?.handleKey(event)) {
    event.preventDefault();
    return;
  }
  const selectingSlash =
    slashMatches.length > 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey;
  if (isComposerSecondarySubmit(event) && composerState.secondaryAction) {
    event.preventDefault();
    const action = composerState.secondaryAction;
    if (!action.disabled && !event.repeat && confirmComposerAction(action))
      void host.send(action.delivery);
    return;
  }
  if (!selectingSlash && isComposerSubmit(event, host.composerShortcut)) {
    event.preventDefault();
    const action = composerState.primaryAction;
    if (action && !action.disabled && !event.repeat && confirmComposerAction(action))
      void host.send(action.delivery);
    return;
  }
  if (slashMatches.length === 0) {
    cancelReplyOnEscape(host, event);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    host.slashActiveIndex = (host.slashActiveIndex + 1) % slashMatches.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    host.slashActiveIndex = (host.slashActiveIndex - 1 + slashMatches.length) % slashMatches.length;
  } else if (event.key === 'Escape') {
    event.preventDefault();
    host.slashDismissedDraft = host.draft;
  } else if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
    event.preventDefault();
    const index = Math.max(0, Math.min(host.slashActiveIndex, slashMatches.length - 1));
    const selected = slashMatches[index];
    if (selected) host.handleSelectSlashCommand(selected);
  }
}

export { composerDraftRenderKey, flushDraftPersist, isTypedDraftOnlyUpdate };

function renderComposerField(
  host: NativeSessionViewState,
  composerState: CommandCenterComposerState,
  slashMatches: readonly NativeSlashCommandSpec[],
) {
  const followCaret = (e: Event) =>
    sessionMentionList(host)?.follow(e.currentTarget as InlineTokenComposer);
  // Not a <label>: a press on the text would then press the first chip in it.
  return html`<file-mention-list .files=${sessionFiles(host)}></file-mention-list>
    <div class=${host.compact ? 'composer-field composer-field--compact' : 'composer-field'}>
      <span class=${host.compact ? 'sr-only' : 'composer-label'}>Message</span>
      <inline-token-composer
        data-testid="native-message"
        ?disabled=${!host.inputAllowed}
        aria-label="Message"
        aria-keyshortcuts="/ i Shift+Escape"
        title="Press i or / to focus, Shift+Esc to leave"
        data-placeholder=${composerState.placeholder}
        .draftKey=${draftAttachmentsKey(host, false)}
        .items=${host.draftAttachments ?? []}
        .value=${live(composerDraft(host, false))}
        @paste=${(e: ClipboardEvent) => handleComposerPaste(host, e, false)}
        @composer-tokens-changed=${(e: CustomEvent<TokensChangedDetail>) =>
          handleTokensChanged(host, e.detail, false)}
        @composer-token-action=${(e: CustomEvent<TokenActionDetail>) =>
          handleTokenAction(host, e.detail, (id) => void uploadDraftAttachment(host, id))}
        @input=${(e: Event) => {
          const field = e.target as InlineTokenComposer;
          const previous = host.draft;
          const renderKey = composerDraftRenderKey(previous);
          host.draft = field.value;
          if (composerDraftRenderKey(host.draft) === renderKey) markTypedDraftOnly(host);
          host.slashActiveIndex = 0;
          if (host.draft !== host.slashDismissedDraft) host.slashDismissedDraft = '';
          if (host.slashNotice) host.slashNotice = '';
          scheduleDraftPersist(host);
          // Token storage writes immediately; keep the draft holding their places in step.
          if (draftTokenIds(host.draft).join() !== draftTokenIds(previous).join()) {
            flushDraftPersist(host);
          }
          sessionMentionList(host)?.follow(field);
        }}
        @keyup=${followCaret}
        @click=${followCaret}
        @blur=${() => sessionMentionList(host)?.end()}
        @keydown=${(e: KeyboardEvent) =>
          handleComposerKeydown(host, e, composerState, slashMatches)}
      ></inline-token-composer>
    </div>`;
}

function hasUrgentDeliveryReceipt(
  host: NativeSessionViewState,
  lastReceipt: NativeCommandReceipt | undefined,
): boolean {
  if (host.localCommand) return true;
  if (!lastReceipt) return false;
  return (
    lastReceipt.state === 'failed' ||
    lastReceipt.state === 'pending' ||
    lastReceipt.state === 'unknown' ||
    Boolean(lastReceipt.queued) ||
    lastReceipt.outcome === 'interrupted'
  );
}

function renderComposerFooterMeta(
  host: NativeSessionViewState,
  composerState: CommandCenterComposerState,
  lastReceipt: NativeCommandReceipt | undefined,
) {
  const quietCompactFooter = host.compact && host.hideQuickAsks;
  const showDelivery = !quietCompactFooter || hasUrgentDeliveryReceipt(host, lastReceipt);
  const hasDelivery = Boolean(lastReceipt || host.localCommand);
  return html`${showDelivery
    ? html`<span class="meta" data-testid="native-delivery"
        >${hasDelivery ? nativeDeliveryLabel(lastReceipt) : composerState.shortcutHint}</span
      >`
    : nothing}
  ${!quietCompactFooter && hasDelivery && composerState.turnActive && composerState.primaryAction
    ? html`<span class="meta" data-testid="native-shortcut-hint"
        >· ${composerState.shortcutHint}</span
      >`
    : nothing}
  ${!quietCompactFooter
    ? html`<span class="meta key-hint" data-testid="native-focus-hint"
        ><kbd>i</kbd> focus · <kbd>Shift+Esc</kbd> leave</span
      >`
    : nothing}`;
}

function renderComposerActions(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  composerState: CommandCenterComposerState,
  lastReceipt: NativeCommandReceipt | undefined,
  canResume: boolean,
) {
  const canClose = !host.compact && !['closed', 'failed'].includes(session.state);
  const composerDisabled = !host.inputAllowed || !host.connected || host.busy;
  return html`<div class="actions">
    ${composerState.primaryAction
      ? renderComposerActionButton(composerState.primaryAction, {
          primary: true,
          onSend: (delivery) => {
            void host.send(delivery);
          },
        })
      : nothing}
    ${composerState.secondaryAction
      ? renderComposerActionButton(composerState.secondaryAction, {
          primary: false,
          onSend: (delivery) => {
            void host.send(delivery);
          },
        })
      : nothing}
    ${composerState.stopAction
      ? renderComposerStopButton(composerState.stopAction, () => {
          void runSessionAction(host, Methods.NATIVE_SESSION_INTERRUPT);
        })
      : nothing}
    ${renderAttachButton({
      capabilities: currentMultimodalCapabilities(host),
      disabled: composerDisabled,
      count: splitDraftItems(host.draftAttachments ?? []).files.length,
      inputTestId: 'native-attachment-input',
      onTrigger: () => triggerFilePicker(host, '[data-testid="native-attachment-input"]'),
      onFiles: (files) => addDraftFiles(host, files, false),
    })}
    ${renderVoiceDictationButton({
      supported: isBrowserVoiceDictationSupported(host.voiceSttCapability),
      controller: host.voiceDictation,
      target: 'draft',
      disabled: composerDisabled,
      testId: 'native-voice-dictate',
      onStart: () => startVoiceDictation(host, 'draft'),
    })}
    ${canClose
      ? html`<button
          type="button"
          class="danger"
          data-testid="native-close"
          aria-label="End this session on the host"
          data-tooltip="End this session on the host"
          ?disabled=${composerDisabled}
          @click=${() => void requestCloseNativeSession(host)}
        >
          Close session
        </button>`
      : nothing}
    ${renderManualSlotHoldingPill(host)}
    ${canResume
      ? html`<button
          type="button"
          data-testid="native-resume"
          aria-label="Resume conversation"
          data-tooltip="Resume this conversation in a new live turn"
          ?disabled=${!host.connected || !host.historyCurrent || host.busy}
          @click=${() => host.create(session)}
        >
          Resume conversation
        </button>`
      : nothing}
    ${renderComposerFooterMeta(host, composerState, lastReceipt)}
  </div>`;
}

export interface SessionComposerRenderParams {
  session: NativeSessionInfo;
  composerState: CommandCenterComposerState;
  queuedFollowUps: readonly NativeQueuedFollowUp[];
  canStop: boolean;
  slashMatches: readonly NativeSlashCommandSpec[];
  contextFill: NativeContextFillMetrics | null;
  lastReceipt: NativeCommandReceipt | undefined;
  canResume: boolean;
}

export function renderSessionComposer(
  host: NativeSessionViewState,
  params: SessionComposerRenderParams,
) {
  const {
    session,
    composerState,
    queuedFollowUps,
    canStop,
    slashMatches,
    contextFill,
    lastReceipt,
    canResume,
  } = params;
  const hasPriorUnconfirmed = host.receipts.some(
    (receipt) =>
      receipt.generation !== session.generation &&
      ['pending', 'unknown', 'accepted'].includes(receipt.state),
  );
  const recoveryNote = session.capabilities.resumeUnavailableReason || session.recovery;
  return html`<div
    class="composer ${host.dragOver ? 'drag-over' : ''}"
    @dragover=${(e: DragEvent) => handleComposerDragOver(host, e)}
    @dragleave=${(e: DragEvent) => handleComposerDragLeave(host, e)}
    @drop=${(e: DragEvent) => handleComposerDrop(host, e, false)}
  >
    ${hasPriorUnconfirmed
      ? html`<p class="meta">
          An earlier generation has an unconfirmed outcome. It was not replayed on resume.
        </p>`
      : nothing}
    <div class="requests" role="region" aria-label="Pending runner requests">
      <span class="sr-only" role="status" aria-live="polite"
        >${host.requests.length
          ? `${host.requests.length} runner request${host.requests.length === 1 ? '' : 's'} awaiting your response`
          : ''}</span
      >
      ${repeat(
        host.requests,
        (event) => event.request?.id,
        (event) =>
          renderNativeSessionRequest({
            event,
            disabled: host.responseDisabled(event),
            session: host.session,
            connected: host.connected,
            answer: (form) => submitQuestionAnswers(host, event, form),
            respond: (response) => {
              void host.respond(event, response);
            },
          }),
      )}
    </div>
    ${recoveryNote ? html`<p class="meta">${recoveryNote}</p>` : nothing}
    ${renderQueuedFollowUpsStrip({
      items: queuedFollowUps,
      disabled: !host.connected || !host.inputAllowed || host.busy,
      steeringAll: isSteeringAllQueued(host),
      editState: activeQueuedEdit(host),
      onCancel: (item) => {
        void cancelQueuedFollowUp(host, item);
      },
      onSteer: canStop
        ? () => {
            void runSessionAction(host, Methods.NATIVE_SESSION_INTERRUPT);
          }
        : undefined,
      onEditStart: (item) => startQueuedEdit(host, item),
      onEditDraftChange: (draft) => updateQueuedEditDraft(host, draft),
      onEditSave: () => {
        void saveQueuedEdit(host);
      },
      onEditCancel: () => cancelQueuedEdit(host),
      onSteerAll: canSteerAllQueuedFollowUps(session, queuedFollowUps, host.requests)
        ? (items) => {
            void steerAllQueuedFollowUps(host, items);
          }
        : undefined,
      onClearAll: (items) => {
        void clearAllQueuedFollowUps(host, items);
      },
    })}
    ${renderSteerWaitingNote(host, session, canStop)}
    ${composerState.showInterruptUnavailableNote
      ? html`<p class="composer-note" data-testid="native-interrupt-unavailable">
          Interruption unavailable for this session.
        </p>`
      : nothing}
    ${renderSlashCommandMenu({
      matches: slashMatches,
      activeIndex: host.slashActiveIndex,
      currentMode: host.displayMode,
      onSelect: (spec) => host.handleSelectSlashCommand(spec),
    })}
    ${host.slashNotice
      ? html`<p class="slash-notice" role="status" data-testid="native-slash-notice">
          ${host.slashNotice}
        </p>`
      : nothing}
    ${renderVoiceDictationBar({ controller: host.voiceDictation, target: 'draft' })}
    ${renderQuickSteerBar(host, session, contextFill)} ${renderReplyBanner(host)}
    ${renderComposerField(host, composerState, slashMatches)}
    ${renderComposerActions(host, session, composerState, lastReceipt, canResume)}
    ${renderManualSlotCloseDialog(host)}
  </div>`;
}
