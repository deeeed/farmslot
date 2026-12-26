import {
  composeComposerMessage,
  type ComposerReplyTarget,
  pasteSizeLabel,
} from '@farmslot/protocol/native-session-models/composer-extras';

import { reviewNoteRef } from '../diff-viewer/diff-review-nav-model.js';

import type { DraftNativeAttachment } from './native-attachments.js';

/**
 * A draft is one string. Each pasted text, image or file in it is a token holding the item's id, so
 * saving, moving or joining draft text keeps every item where it was put.
 */
const MARK = '\uFFFC';
const TOKEN = /\uFFFC([\w-]+)\uFFFC/g;

type DraftItems = readonly DraftNativeAttachment[];
export type DraftPart = { text: string } | { id: string };

export const draftToken = (id: string) => `${MARK}${id}${MARK}`;

/** Text from outside the draft, which cannot name an item. */
export const plainDraftText = (text: string) => text.replace(/\r\n?/g, '\n').replaceAll(MARK, '');

export function draftParts(draft: string): DraftPart[] {
  // Splitting on a pattern with one group alternates text and id.
  return draft
    .split(TOKEN)
    .map((part, index) => (index % 2 ? { id: part } : { text: part }))
    .filter((part) => 'id' in part || part.text);
}

export const draftTokenIds = (draft: string): string[] =>
  [...draft.matchAll(TOKEN)].map((match) => match[1]!);

/** Strips `ids` from `draft` while shifting a selection range past removed tokens. */
export function dropDraftTokens(
  draft: string,
  ids: readonly string[],
  start: number,
  end: number,
): { value: string; start: number; end: number } {
  const drop = new Set(ids);
  let value = '';
  let offset = 0;
  let nextStart = start;
  let nextEnd = end;
  for (const part of draftParts(draft)) {
    const raw = 'id' in part ? draftToken(part.id) : part.text;
    if ('id' in part && drop.has(part.id)) {
      if (offset < start) nextStart -= Math.min(raw.length, start - offset);
      if (offset < end) nextEnd -= Math.min(raw.length, end - offset);
    } else value += raw;
    offset += raw.length;
  }
  return { value, start: nextStart, end: nextEnd };
}

/**
 * The draft with one token for each item and none for items that are gone. An item without a place
 * (a draft saved before tokens, or a file handed back by a failed send) goes where it used to be
 * sent: pasted text ahead of the typed text, files after it.
 */
export function placeDraftTokens(draft: string, items: DraftItems): string {
  const missing = new Map(items.map((item) => [item.attachmentId, item]));
  const placed = draft.replace(TOKEN, (token, id: string) => (missing.delete(id) ? token : ''));
  if (!missing.size) return placed;
  const pastes: string[] = [];
  const files: string[] = [];
  for (const [id, item] of missing)
    (item.pastedText === undefined ? files : pastes).push(draftToken(id));
  const typed = [placed + (placed && !/\s$/.test(placed) && files.length ? ' ' : ''), ...files];
  const text = typed[0] + typed.slice(1).join(' ');
  // Runners look for a slash command at the start.
  const blocks = /^\s*\/\S/.test(placed) ? [text, ...pastes] : [...pastes, text];
  return blocks.filter(Boolean).join('\n\n');
}

export function orderDraftItems(draft: string, items: DraftItems): DraftNativeAttachment[] {
  const order = new Map(draftTokenIds(draft).map((id, index) => [id, index]));
  const place = (item: DraftNativeAttachment) => order.get(item.attachmentId) ?? items.length;
  return [...items].sort((a, b) => place(a) - place(b));
}

/**
 * What each item is called, by its order in the draft. Images count among images because runners
 * receive them as an unnamed sequence; other files are also named, as runners name them.
 */
export function draftTokenLabels(draft: string, items: DraftItems): Map<string, string> {
  const byId = new Map(items.map((item) => [item.attachmentId, item]));
  const labels = new Map<string, string>();
  const count = { Comment: 0, Pasted: 0, Image: 0, File: 0 };
  for (const id of draftTokenIds(draft)) {
    const item = byId.get(id);
    if (!item || labels.has(id)) continue;
    if (item.comment) {
      const place = reviewNoteRef(item.comment).split('/').at(-1);
      labels.set(id, `[Comment #${(count.Comment += 1)} · ${place}]`);
      continue;
    }
    const kind =
      item.pastedText !== undefined ? 'Pasted' : item.kind === 'image' ? 'Image' : 'File';
    const detail =
      item.pastedText !== undefined
        ? ` · ${pasteSizeLabel(item.pastedText)}`
        : kind === 'File'
          ? `: ${item.filename}`
          : '';
    labels.set(id, `[${kind} #${(count[kind] += 1)}${detail}]`);
  }
  return labels;
}

/** Pasted text where it was pasted; a comment on diff lines as a paragraph of its own there. */
export function expandPastes(draft: string, items: DraftItems): string {
  const byId = new Map(items.map((item) => [item.attachmentId, item]));
  let text = '';
  let afterComment = false;
  for (const part of draftParts(draft)) {
    const item = 'id' in part ? byId.get(part.id) : undefined;
    let next = 'id' in part ? (item?.pastedText ?? draftToken(part.id)) : part.text;
    if (item?.comment) text = text.trimEnd();
    else if (afterComment && 'text' in part) {
      if (!next.trim()) continue;
      next = next.replace(/^(?:[ \t]*\n)+|^ (?! )/, '');
    }
    const apart = (item?.comment || afterComment) && text;
    text += (apart ? '\n\n' : '') + next;
    afterComment = Boolean(item?.comment);
  }
  return text;
}

/** Files as the numbered markers the model reads; an item no longer held leaves nothing. */
export function markFiles(draft: string, items: DraftItems): string {
  const labels = draftTokenLabels(draft, items);
  return draft.replace(TOKEN, (_token, id: string) => labels.get(id) ?? '');
}

/**
 * The message a draft makes: the reply quote, then the draft with pasted text in full where it
 * was pasted. Files stay tokens, so a message that could not be sent is still a draft.
 */
export function composeDraftMessage(input: {
  draft: string;
  items: DraftItems;
  reply?: ComposerReplyTarget;
}): string {
  const text = placeDraftTokens(input.draft, input.items);
  return expandPastes(composeComposerMessage({ text, reply: input.reply }), input.items)
    .replace(/^\n+/, '')
    .trimEnd();
}
