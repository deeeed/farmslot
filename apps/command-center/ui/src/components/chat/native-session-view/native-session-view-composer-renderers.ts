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

import { safeLsRemove, safeLsSet } from '../../../utils/storage.js';
import { renderAttachButton, renderComposerAttachmentStrip } from '../native-attachments.js';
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
  removeDraftAttachment,
  triggerFilePicker,
  uploadDraftAttachment,
} from './native-session-view-card-attachment-effects.js';
import {
  applyQuickSteerChip,
  cancelQueuedFollowUp,
  openQuickAsksSettings,
  startVoiceDictation,
} from './native-session-view-composer-effects.js';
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
          title=${chip.prompt}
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
      title="Configure Quick Asks in Settings"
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
  if (slashMatches.length === 0) return;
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

function syncCompactTextareaHeight(el: HTMLTextAreaElement): void {
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    if (CSS.supports('field-sizing', 'content')) return;
  }
  if (!el.value) {
    el.style.height = '';
    return;
  }
  el.style.height = 'auto';
  if (el.scrollHeight > 0) {
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }
}

/**
 * What of the draft the view renders: whether it is empty, blank or text, and the whole of a
 * slash command. Typing that keeps it updates only the textarea, never the timeline.
 */
export function composerDraftRenderKey(draft: string): string {
  if (/^\s*\//.test(draft)) return `slash:${draft}`;
  return draft.trim() ? 'text' : draft ? 'blank' : 'empty';
}

/** Views whose only pending change is typed text with an unchanged render key. */
const typedDraftOnly = new WeakSet<NativeSessionViewState>();

/** Whether this update carries nothing but such typing, so the view can skip it. Always consumes. */
export function isTypedDraftOnlyUpdate(
  host: NativeSessionViewState,
  changed: ReadonlyMap<PropertyKey, unknown>,
): boolean {
  const typed = typedDraftOnly.delete(host);
  return typed && changed.size === 1 && changed.has('draft');
}

const DRAFT_PERSIST_MS = 300;
const pendingDraftPersist = new WeakMap<
  NativeSessionViewState,
  { timer: ReturnType<typeof setTimeout>; flush: () => void }
>();

/** Write a typed draft once typing pauses, to the session it was typed in. */
function scheduleDraftPersist(host: NativeSessionViewState): void {
  const sessionId = host.selectedId;
  const key = host.sessionKey(`draft:${sessionId}`);
  const typed = host.draft;
  const prior = pendingDraftPersist.get(host);
  if (prior) clearTimeout(prior.timer);
  const flush = () => {
    clearTimeout(entry.timer);
    if (pendingDraftPersist.get(host) === entry) pendingDraftPersist.delete(host);
    // A send or clear since then owns the stored draft; write what the session holds now.
    const value = host.selectedId === sessionId ? host.draft : typed;
    if (value) safeLsSet(key, value);
    else safeLsRemove(key);
  };
  const entry = { timer: setTimeout(flush, DRAFT_PERSIST_MS), flush };
  pendingDraftPersist.set(host, entry);
}

/** Write a draft still waiting on its typing pause now (teardown, page hide). */
export function flushDraftPersist(host: NativeSessionViewState): void {
  pendingDraftPersist.get(host)?.flush();
}

function renderComposerTextarea(
  host: NativeSessionViewState,
  composerState: CommandCenterComposerState,
  slashMatches: readonly NativeSlashCommandSpec[],
) {
  return html`<label
    class=${host.compact ? 'composer-field composer-field--compact' : 'composer-field'}
    ><span class=${host.compact ? 'sr-only' : 'composer-label'}>Message</span
    ><textarea
      data-testid="native-message"
      ?disabled=${!host.inputAllowed}
      aria-label="Message"
      aria-keyshortcuts="/ i Shift+Escape"
      title="Press i or / to focus, Shift+Esc to leave"
      rows=${host.compact ? 1 : 3}
      style=${host.compact && !host.draft ? 'height: auto' : nothing}
      placeholder=${composerState.placeholder}
      .value=${live(host.draft)}
      @paste=${(e: ClipboardEvent) => handleComposerPaste(host, e, false)}
      @input=${(e: Event) => {
        const textarea = e.target as HTMLTextAreaElement;
        const renderKey = composerDraftRenderKey(host.draft);
        host.draft = textarea.value;
        if (composerDraftRenderKey(host.draft) === renderKey) typedDraftOnly.add(host);
        if (host.compact) syncCompactTextareaHeight(textarea);
        host.slashActiveIndex = 0;
        if (host.draft !== host.slashDismissedDraft) host.slashDismissedDraft = '';
        if (host.slashNotice) host.slashNotice = '';
        scheduleDraftPersist(host);
      }}
      @keydown=${(e: KeyboardEvent) => handleComposerKeydown(host, e, composerState, slashMatches)}
    ></textarea>
  </label>`;
}

function renderComposerActions(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  composerState: CommandCenterComposerState,
  lastReceipt: NativeCommandReceipt | undefined,
  canResume: boolean,
) {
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
      disabled: !host.inputAllowed || !host.connected || host.busy,
      count: host.draftAttachments?.length ?? 0,
      inputTestId: 'native-attachment-input',
      onTrigger: () => triggerFilePicker(host, '[data-testid="native-attachment-input"]'),
      onFiles: (files) => addDraftFiles(host, files, false),
    })}
    ${renderVoiceDictationButton({
      supported: isBrowserVoiceDictationSupported(host.voiceSttCapability),
      controller: host.voiceDictation,
      target: 'draft',
      disabled: !host.inputAllowed || !host.connected || host.busy,
      testId: 'native-voice-dictate',
      onStart: () => startVoiceDictation(host, 'draft'),
    })}
    ${!['closed', 'failed'].includes(session.state)
      ? html`<button
          data-testid="native-close"
          ?disabled=${!host.connected || host.busy || !host.inputAllowed}
          @click=${() => void requestCloseNativeSession(host)}
        >
          Close session
        </button>`
      : nothing}
    ${renderManualSlotHoldingPill(host)}
    ${canResume
      ? html`<button
          data-testid="native-resume"
          ?disabled=${!host.connected || !host.historyCurrent || host.busy}
          @click=${() => host.create(session)}
        >
          Resume conversation
        </button>`
      : nothing}
    <span class="meta" data-testid="native-delivery"
      >${lastReceipt || host.localCommand
        ? nativeDeliveryLabel(lastReceipt)
        : composerState.shortcutHint}</span
    >
    ${(lastReceipt || host.localCommand) && composerState.turnActive && composerState.primaryAction
      ? html`<span class="meta" data-testid="native-shortcut-hint"
          >· ${composerState.shortcutHint}</span
        >`
      : nothing}
    <span class="meta key-hint" data-testid="native-focus-hint"
      ><kbd>i</kbd> focus · <kbd>Shift+Esc</kbd> leave</span
    >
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
    ${renderComposerAttachmentStrip(
      host.draftAttachments ?? [],
      (id) => removeDraftAttachment(host, id, false),
      (id) => {
        void uploadDraftAttachment(host, id);
      },
    )}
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
    ${renderQuickSteerBar(host, session, contextFill)}
    ${renderComposerTextarea(host, composerState, slashMatches)}
    ${renderComposerActions(host, session, composerState, lastReceipt, canResume)}
    ${renderManualSlotCloseDialog(host)}
  </div>`;
}
