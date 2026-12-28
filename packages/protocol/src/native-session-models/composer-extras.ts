import { classifyNativeUserMessage } from '../client-cache/native-message-origin.js';
import { formatNativeAttachmentBytes } from '../rpc/native-attachment.js';

/** A paste this long, by either measure, becomes a chip instead of filling the composer. */
export const PASTE_CHIP_MIN_LINES = 6;
export const PASTE_CHIP_MIN_CHARS = 400;
/** What a reply quotes of the message it answers, at most. */
export const REPLY_QUOTE_MAX_LINES = 6;
export const REPLY_QUOTE_MAX_CHARS = 400;
const REPLY_PREVIEW_MAX_CHARS = 140;
const REPLY_SENDER_MAX_CHARS = 80;

/** Pasted text held beside the typed draft until the message is sent. */
export interface ComposerPaste {
  id: string;
  text: string;
}

/** The message the next one replies to; `quote` is already bounded. */
export interface ComposerReplyTarget {
  author: 'user' | 'assistant';
  /** Who wrote it, as the conversation shows them. */
  label: string;
  /** One line for the banner above the composer. */
  preview: string;
  /** The quote's first line when neither the operator nor the agent wrote the message. */
  relayHeader?: string;
  quote: string;
}

const REPLY_HEADERS = {
  user: 'Replying to my earlier message:',
  assistant: 'Replying to your earlier message:',
} as const;

const CARD_FENCE = /^```farmslot-card\b[\s\S]*?^```[ \t]*$/gm;
/** A quote this module put before a message: replying to a reply quotes only what it added. */
const LEADING_REPLY_QUOTE =
  /^> Replying to (?:(?:my|your) earlier|the watch|[^\n]+'s) message:[^\n]*(?:\n>[^\n]*)*(?:\n|$)/;

export function pasteLineCount(text: string): number {
  return text.replace(/\n+$/, '').split('\n').length;
}

export function isLargePaste(text: string): boolean {
  if (!text.trim()) return false;
  return text.length >= PASTE_CHIP_MIN_CHARS || pasteLineCount(text) >= PASTE_CHIP_MIN_LINES;
}

/** Clipboard text as a composer holds it. */
export function normalizePastedText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** How long a pasted text is, in lines or, when it has few, in bytes. */
export function pasteSizeLabel(text: string): string {
  const lines = pasteLineCount(text);
  return lines >= PASTE_CHIP_MIN_LINES
    ? `${lines} lines`
    : formatNativeAttachmentBytes(new TextEncoder().encode(text).byteLength);
}

export function pasteChipLabel(text: string): string {
  return `Pasted text · ${pasteSizeLabel(text)}`;
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // Never end on half of a surrogate pair.
  return `${text
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd()}…`;
}

/** A message in the operator's place can be another session's relay or a watch's wake. */
function relayHeader(text: string): string | undefined {
  const origin = classifyNativeUserMessage(text);
  if (origin.kind === 'watch') return 'Replying to the watch message:';
  if (origin.kind === 'worker')
    return `Replying to ${clip(origin.name, REPLY_SENDER_MAX_CHARS)}'s message:`;
  return undefined;
}

export function composerReplyTarget(
  author: ComposerReplyTarget['author'],
  label: string,
  text: string,
): ComposerReplyTarget {
  const shown = text.replace(CARD_FENCE, '').trim() || '[interactive card]';
  const own = shown.replace(LEADING_REPLY_QUOTE, '').trim() || shown;
  const header = author === 'user' ? relayHeader(text) : undefined;
  const lines = own.split('\n');
  const kept = lines.slice(0, REPLY_QUOTE_MAX_LINES).join('\n').trimEnd();
  return {
    author,
    label,
    ...(header ? { relayHeader: header } : {}),
    preview: clip(own.replace(/\s+/g, ' '), REPLY_PREVIEW_MAX_CHARS),
    quote: clip(lines.length > REPLY_QUOTE_MAX_LINES ? `${kept}\n…` : kept, REPLY_QUOTE_MAX_CHARS),
  };
}

function replyBlock(reply: ComposerReplyTarget): string {
  return [reply.relayHeader ?? REPLY_HEADERS[reply.author], ...reply.quote.split('\n')]
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

/**
 * The text to send: the reply quote, the pasted blocks in the order they were pasted, then the
 * typed text. A typed slash command stays first, where runners look for it.
 */
export function composeComposerMessage(input: {
  text: string;
  pastes?: readonly ComposerPaste[];
  reply?: ComposerReplyTarget;
}): string {
  const typed = input.text.trim();
  const context = [
    ...(input.reply ? [replyBlock(input.reply)] : []),
    ...(input.pastes ?? []).map((paste) => paste.text.replace(/^\n+/, '').trimEnd()),
  ];
  const blocks = /^\/\S/.test(typed) ? [typed, ...context] : [...context, typed];
  return blocks.filter(Boolean).join('\n\n');
}

/**
 * Finds a large paste in a text field that only reports its new value. `selection` is where the
 * caret was before the change: without it, a paste repeating the text around it is ambiguous.
 */
export function splitPastedDraft(
  previous: string,
  next: string,
  selection?: { start: number; end: number },
): { paste: string; draft: string } | undefined {
  if (!isLargePaste(next)) return undefined;
  let start: number;
  let tail: number;
  if (
    selection &&
    selection.start <= selection.end &&
    selection.end <= previous.length &&
    next.length >= selection.start + previous.length - selection.end &&
    next.startsWith(previous.slice(0, selection.start)) &&
    next.endsWith(previous.slice(selection.end))
  ) {
    start = selection.start;
    tail = previous.length - selection.end;
  } else {
    const shared = Math.min(previous.length, next.length);
    start = 0;
    while (start < shared && previous[start] === next[start]) start += 1;
    tail = 0;
    while (tail < shared - start && previous.at(-1 - tail) === next.at(-1 - tail)) tail += 1;
  }
  const paste = next.slice(start, next.length - tail);
  if (!isLargePaste(paste)) return undefined;
  return { paste, draft: next.slice(0, start) + next.slice(next.length - tail) };
}
