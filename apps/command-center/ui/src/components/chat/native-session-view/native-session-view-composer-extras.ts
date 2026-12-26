import { html, nothing } from 'lit';

import { formatNativeAttachmentBytes } from '@farmslot/protocol';
import {
  type ComposerReplyTarget,
  composerReplyTarget,
  isLargePaste,
  normalizePastedText,
} from '@farmslot/protocol/native-session-models/composer-extras';

import { draftAttachmentsKey } from '../native-draft-attachments-store.js';
import { pastedDraftItem } from '../native-pasted-text.js';

import {
  addComposerItems,
  composerField,
  editComposerComment,
  replaceComposerItem,
} from './native-session-view-composer-field.js';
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

/** Puts the clipboard's plain text at the caret, a large one as a chip. */
export function pasteText(
  host: NativeSessionViewState,
  event: ClipboardEvent,
  forNewSession: boolean,
): void {
  event.preventDefault();
  const text = normalizePastedText(event.clipboardData?.getData('text/plain') ?? '');
  if (!text) return;
  if (isLargePaste(text) && draftAttachmentsKey(host, forNewSession)) {
    addComposerItems(host, [pastedDraftItem(text)], forNewSession);
  } else composerField(host, forNewSession)?.insertText(text);
}

/** After the render that adds the preview: a dialog cannot open before it is in the page. */
export function showPastePreview(host: NativeSessionViewState): void {
  if (!host.pastePreviewId) return;
  const dialog = host.renderRoot.querySelector<HTMLDialogElement>('.paste-preview');
  if (dialog && !dialog.open) dialog.showModal();
}

function commentNoteField(host: NativeSessionViewState): HTMLTextAreaElement | null {
  return host.renderRoot.querySelector<HTMLTextAreaElement>('.paste-preview-note');
}

export function renderPastePreview(host: NativeSessionViewState) {
  const id = host.pastePreviewId;
  if (!id) return nothing;
  const isOpen = (item: { attachmentId: string }) => item.attachmentId === id;
  const forNewSession = host.newSessionAttachments.some(isOpen);
  const item = (forNewSession ? host.newSessionAttachments : host.draftAttachments).find(isOpen);
  if (!item) return nothing;
  const { comment } = item;
  const text = comment ? comment.code : item.pastedText;
  const close = () => {
    host.pastePreviewId = '';
  };
  const replaceWith = (replacement: string) => {
    close();
    replaceComposerItem(host, id, replacement, forNewSession);
    void host.updateComplete.then(() => composerField(host, forNewSession)?.focus());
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
    ${text !== undefined
      ? html`<pre data-testid="native-paste-preview-text" tabindex="0">${text}</pre>`
      : item.previewUrl
        ? html`<img
            class="paste-preview-image"
            data-testid="native-attachment-preview-image"
            src=${item.previewUrl}
            alt=${item.filename}
          />`
        : html`<p class="meta">
            ${item.error ?? `${item.mimeType}, ${formatNativeAttachmentBytes(item.byteLength)}`}
          </p>`}
    ${comment
      ? html`<textarea
          class="paste-preview-note"
          data-testid="native-comment-note"
          aria-label="Comment"
          placeholder="Write a comment"
          rows="3"
          .value=${comment.note}
        ></textarea>`
      : nothing}
    <div class="actions">
      ${comment
        ? html`<button
            type="button"
            class="primary"
            data-testid="native-comment-save"
            ?disabled=${host.busy}
            @click=${() => {
              const field = commentNoteField(host);
              if (!field?.value.trim()) return field?.focus();
              editComposerComment(host, id, field.value, forNewSession);
              close();
            }}
          >
            Save comment
          </button>`
        : nothing}
      ${text === undefined || comment
        ? nothing
        : html`<button
            type="button"
            class="primary"
            data-testid="native-paste-inline"
            ?disabled=${host.busy}
            @click=${() => replaceWith(text)}
          >
            Paste inline
          </button>`}
      <button
        type="button"
        data-testid="native-paste-preview-remove"
        @click=${() => replaceWith('')}
      >
        Remove
      </button>
      <button type="button" data-testid="native-paste-preview-close" @click=${close}>Close</button>
    </div>
  </dialog>`;
}
