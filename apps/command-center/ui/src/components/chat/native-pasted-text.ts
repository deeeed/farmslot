import {
  type ComposerPaste,
  pasteChipLabel,
} from '@farmslot/protocol/native-session-models/composer-extras';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../utils/storage.js';
import {
  type DiffReviewNote,
  formatReviewNote,
  reviewNoteRef,
} from '../diff-viewer/diff-review-nav-model.js';

import { plainDraftText } from './inline-token-draft.js';
import type { DraftNativeAttachment } from './native-attachments.js';

/**
 * Pasted text is a chip among the composer's words, but joins the message text when sent: it is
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

/** A diff comment is pasted text that knows its place: its chip names the lines. */
export function commentDraftItem(comment: DiffReviewNote, id?: string): DraftNativeAttachment {
  return {
    ...pastedDraftItem(plainDraftText(formatReviewNote(comment)), id),
    filename: `Comment on ${reviewNoteRef(comment)}`,
    comment,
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
  const pastes = items.flatMap(({ attachmentId: id, pastedText: text, comment }) =>
    text === undefined ? [] : { id, text, comment },
  );
  if (pastes.length) safeLsSet(storedKey(key), JSON.stringify(pastes));
  else safeLsRemove(storedKey(key));
}

function isDiffComment(value: unknown): value is DiffReviewNote {
  if (!value || typeof value !== 'object') return false;
  const { filename, lineNumber, endLineNumber, removed, code, note }: Partial<DiffReviewNote> =
    value;
  return (
    typeof filename === 'string' &&
    (lineNumber === null || typeof lineNumber === 'number') &&
    (endLineNumber === undefined || typeof endLineNumber === 'number') &&
    (removed === undefined || typeof removed === 'boolean') &&
    typeof code === 'string' &&
    typeof note === 'string'
  );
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
    if (typeof id !== 'string' || typeof text !== 'string') return [];
    const comment: unknown = Reflect.get(item, 'comment');
    return [isDiffComment(comment) ? commentDraftItem(comment, id) : pastedDraftItem(text, id)];
  });
}
