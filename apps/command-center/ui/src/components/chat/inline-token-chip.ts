import { formatNativeAttachmentBytes } from '@farmslot/protocol';

import type { DraftNativeAttachment } from './native-attachments.js';

export type ChipAction = 'open' | 'retry' | 'remove';

function chipStatus(item: DraftNativeAttachment): string {
  if (item.stored === 'restoring') return 'Restoring…';
  if (item.status === 'uploading') return `Uploading ${Math.round(item.progress * 100)}%`;
  return item.status === 'error' ? (item.error ?? 'Upload failed') : '';
}

function button(action: ChipAction, testId: string, text: string, label: string) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `token-${action}`;
  element.dataset.action = action;
  element.dataset.testid = testId;
  element.setAttribute('aria-label', label);
  element.textContent = text;
  return element;
}

/** Draws an item's chip, or redraws it when what it shows has changed. */
export function drawChip(chip: HTMLElement, item: DraftNativeAttachment, label: string): void {
  const status = chipStatus(item);
  const drawn = JSON.stringify([
    label,
    status,
    item.status,
    item.previewUrl,
    item.stored,
    item.comment,
  ]);
  if (chip.dataset.drawn === drawn) return;
  const pasted = item.pastedText !== undefined;
  const kind = item.comment ? 'comment' : pasted ? 'paste' : 'attachment';
  const name = pasted ? label : `${label} ${item.filename}`;
  chip.className = 'token';
  chip.contentEditable = 'false';
  chip.dataset.drawn = drawn;
  chip.dataset.testid = `native-${kind}-chip`;
  chip.dataset.status = item.status;
  if (item.comment) chip.title = `${item.filename}\n${item.comment.note}`;
  else if (pasted) chip.title = label;
  else chip.title = `${item.filename} · ${formatNativeAttachmentBytes(item.byteLength)}`;

  const open = button(
    'open',
    `native-${kind}-open`,
    '',
    `${item.comment ? 'Edit' : 'Preview'} ${name}`,
  );
  open.setAttribute('aria-haspopup', 'dialog');
  if (item.previewUrl) {
    const thumb = document.createElement('img');
    thumb.src = item.previewUrl;
    thumb.alt = '';
    open.append(thumb);
  }
  const text = document.createElement('span');
  text.className = 'token-label';
  text.textContent = label;
  open.append(text);

  const parts: HTMLElement[] = [open];
  if (status) {
    const note = document.createElement('span');
    note.className = 'token-status';
    note.textContent = status;
    parts.push(note);
  }
  if (item.status === 'error' && !item.stored)
    parts.push(button('retry', 'native-attachment-retry', 'Retry', `Retry uploading ${name}`));
  parts.push(button('remove', `native-${kind}-remove`, '×', `Remove ${name}`));
  // A press on a button that is being redrawn keeps the focus it had.
  const root = chip.getRootNode();
  const focused =
    root instanceof ShadowRoot || root instanceof Document ? root.activeElement : null;
  const action =
    focused instanceof HTMLElement && chip.contains(focused) ? focused.dataset.action : undefined;
  chip.replaceChildren(...parts);
  if (action) chip.querySelector<HTMLElement>(`[data-action="${action}"]`)?.focus();
}
