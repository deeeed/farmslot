import { html, nothing } from 'lit';

import {
  type ComposerReplyTarget,
  composerReplyTarget,
  isLargePaste,
  normalizePastedText,
} from '@farmslot/protocol/native-session-models/composer-extras';

import {
  discardDraftAttachments,
  draftAttachmentsKey,
  putDraftAttachments,
} from '../native-draft-attachments-store.js';
import { pastedDraftItem } from '../native-pasted-text.js';

import { focusComposer } from './native-session-view-launch-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** A subagent's timeline shows above the same composer, which writes to its parent. */
export function canReply(host: NativeSessionViewState): boolean {
  return host.inputAllowed && !host.subagentView;
}

/** Neither the reply nor an open preview belongs to the next conversation. */
export function resetComposerExtras(host: NativeSessionViewState): void {
  host.replyTarget = undefined;
  host.pastePreviewId = '';
}

export function startReply(
  host: NativeSessionViewState,
  author: ComposerReplyTarget['author'],
  text: string,
): void {
  const label = author === 'user' ? 'You' : (host.session?.runner ?? 'Agent');
  host.replyTarget = composerReplyTarget(author, label, text);
  focusComposer(host);
}

export function cancelReplyOnEscape(host: NativeSessionViewState, event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.shiftKey || !host.replyTarget) return;
  event.preventDefault();
  host.replyTarget = undefined;
}

export function renderReplyBanner(host: NativeSessionViewState) {
  const reply = host.replyTarget;
  if (!reply) return nothing;
  return html`<div class="reply-banner" data-testid="native-reply-banner">
    <span class="reply-banner-author">Replying to ${reply.label}</span>
    <span class="reply-banner-preview">${reply.preview}</span>
    <button
      type="button"
      class="reply-cancel"
      data-testid="native-reply-cancel"
      aria-label="Cancel reply"
      @click=${() => {
        host.replyTarget = undefined;
        focusComposer(host);
      }}
    >
      ×
    </button>
  </div>`;
}

/** Writes at the caret as typing would, so the textarea's own input handler keeps the draft. */
function insertAtCaret(textarea: HTMLTextAreaElement, text: string): void {
  textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end');
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Holds a large text paste as a chip; a short one is left to the browser. */
export function collapseLargePaste(
  host: NativeSessionViewState,
  event: ClipboardEvent,
  forNewSession: boolean,
): void {
  const text = normalizePastedText(event.clipboardData?.getData('text/plain') ?? '');
  const key = draftAttachmentsKey(host, forNewSession);
  if (!key || !isLargePaste(text)) return;
  event.preventDefault();
  putDraftAttachments(key, [pastedDraftItem(text)]);
  const textarea = event.currentTarget;
  if (
    textarea instanceof HTMLTextAreaElement &&
    textarea.selectionStart !== textarea.selectionEnd
  ) {
    insertAtCaret(textarea, '');
  }
}

/** After the render that adds the preview: a dialog cannot open before it is in the page. */
export function showPastePreview(host: NativeSessionViewState): void {
  if (!host.pastePreviewId) return;
  const dialog = host.renderRoot.querySelector<HTMLDialogElement>('.paste-preview');
  if (dialog && !dialog.open) dialog.showModal();
}

export function renderPastePreview(host: NativeSessionViewState) {
  const id = host.pastePreviewId;
  if (!id) return nothing;
  const isOpen = (item: { attachmentId: string }) => item.attachmentId === id;
  const forNewSession = host.newSessionAttachments.some(isOpen);
  const item = (forNewSession ? host.newSessionAttachments : host.draftAttachments).find(isOpen);
  const text = item?.pastedText;
  if (!item || text === undefined) return nothing;
  const close = () => {
    host.pastePreviewId = '';
  };
  const pasteInline = () => {
    const textarea = host.renderRoot.querySelector<HTMLTextAreaElement>(
      `[data-testid="${forNewSession ? 'native-prompt' : 'native-message'}"]`,
    );
    if (!textarea) return;
    close();
    discardDraftAttachments(draftAttachmentsKey(host, forNewSession), id);
    insertAtCaret(textarea, text);
    void host.updateComplete.then(() => textarea.focus());
  };
  return html`<dialog
    class="paste-preview"
    data-testid="native-paste-preview"
    aria-label=${item.filename}
    @close=${close}
    @click=${(event: Event) => {
      if (event.target === event.currentTarget) close();
    }}
  >
    <h2>${item.filename}</h2>
    <pre data-testid="native-paste-preview-text" tabindex="0">${text}</pre>
    <div class="actions">
      <button
        type="button"
        class="primary"
        data-testid="native-paste-inline"
        ?disabled=${host.busy}
        @click=${pasteInline}
      >
        Paste inline
      </button>
      <button
        type="button"
        data-testid="native-paste-preview-remove"
        @click=${() => {
          close();
          discardDraftAttachments(draftAttachmentsKey(host, forNewSession), id);
        }}
      >
        Remove
      </button>
      <button type="button" data-testid="native-paste-preview-close" @click=${close}>Close</button>
    </div>
  </dialog>`;
}
