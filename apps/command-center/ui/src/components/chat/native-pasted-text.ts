import { html } from 'lit';

import {
  type ComposerPaste,
  pasteChipLabel,
} from '@farmslot/protocol/native-session-models/composer-extras';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../utils/storage.js';

import type { DraftNativeAttachment } from './native-attachments.js';

/** Asks the view that owns the composer to show a pasted text in full. */
export const COMPOSER_PASTE_OPEN = 'composer-paste-open';

/**
 * Pasted text sits in the composer's attachment strip, but joins the message text when sent: it is
 * never uploaded.
 */
export function pastedDraftItem(
  text: string,
  id: string = crypto.randomUUID(),
): DraftNativeAttachment {
  const file = new File([text], 'pasted.txt', { type: 'text/plain' });
  return {
    attachmentId: id,
    file,
    filename: pasteChipLabel(text),
    mimeType: 'text/plain',
    kind: 'document',
    byteLength: file.size,
    status: 'pending',
    progress: 0,
    pastedText: text,
  };
}

export function splitDraftItems(items: readonly DraftNativeAttachment[]): {
  pastes: ComposerPaste[];
  files: DraftNativeAttachment[];
} {
  const pastes: ComposerPaste[] = [];
  const files: DraftNativeAttachment[] = [];
  for (const item of items) {
    if (item.pastedText === undefined) files.push(item);
    else pastes.push({ id: item.attachmentId, text: item.pastedText });
  }
  return { pastes, files };
}

const storedKey = (key: string) => `${key}:pastes`;

/** Text survives a reload like the typed draft beside it; files cannot. */
export function savePastes(key: string, items: readonly DraftNativeAttachment[]): void {
  const { pastes } = splitDraftItems(items);
  if (pastes.length) safeLsSet(storedKey(key), JSON.stringify(pastes));
  else safeLsRemove(storedKey(key));
}

export function loadPastes(key: string): DraftNativeAttachment[] {
  const raw = safeLsGet(storedKey(key));
  if (!raw) return [];
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    // Not written by savePastes: there is no pasted text to recover from it.
    safeLsRemove(storedKey(key));
    return [];
  }
  if (!Array.isArray(saved)) return [];
  return saved.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const id: unknown = Reflect.get(item, 'id');
    const text: unknown = Reflect.get(item, 'text');
    return typeof id === 'string' && typeof text === 'string' ? [pastedDraftItem(text, id)] : [];
  });
}

export function renderPastedTextChip(
  item: DraftNativeAttachment,
  onRemove: (attachmentId: string) => void,
) {
  return html`<div class="att-chip paste-chip" data-testid="native-paste-chip">
    <button
      type="button"
      class="paste-chip-open"
      data-testid="native-paste-open"
      aria-label=${`Preview ${item.filename}`}
      aria-haspopup="dialog"
      @click=${(event: Event) => {
        event.currentTarget?.dispatchEvent(
          new CustomEvent<string>(COMPOSER_PASTE_OPEN, {
            detail: item.attachmentId,
            bubbles: true,
            composed: true,
          }),
        );
      }}
    >
      ${item.filename}
    </button>
    <button
      type="button"
      class="att-remove"
      data-testid="native-paste-remove"
      aria-label=${`Remove ${item.filename}`}
      @click=${() => onRemove(item.attachmentId)}
    >
      ×
    </button>
  </div>`;
}
