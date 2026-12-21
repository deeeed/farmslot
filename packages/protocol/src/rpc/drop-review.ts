// Drop review: notes on a drop, the DOM and text targets they point at, and the strict messages a
// static review frame may exchange with its host. Layout findings are in drop-review-layout.ts.
import type { NativeSessionSendResult } from './native-session.js';

export const DROP_REVIEW_VERSION = 1;
/** The one window message a review frame sends; it carries the frame's MessagePort. */
export const DROP_REVIEW_READY = 'farmslot.drop-review.ready';
/** A review frame runs the inspector only: no popups, forms, navigation of the host or origin. */
export const DROP_REVIEW_SANDBOX = 'allow-scripts';

/** Bounds on everything a review frame may report. The host rejects what exceeds them. */
export const DROP_REVIEW_LIMITS = {
  quote: 280,
  context: 80,
  id: 128,
  tag: 64,
  depth: 64,
  index: 100_000,
  offset: 10_000_000,
  pixels: 10_000_000,
  findings: 60,
} as const;

/** Whitespace, control, zero-width and bidi characters; joiners stay, so emoji survive. */
export const DROP_REVIEW_BLANKS =
  '[\\s\\u0000-\\u001f\\u007f-\\u009f\\u200b\\u200e\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]+';
const BLANKS = new RegExp(DROP_REVIEW_BLANKS, 'gu');

/** `text` on one line without control characters, cut to `max` with an ellipsis. */
export function dropPlainText(text: string, max: number): string {
  const flat = text.replace(BLANKS, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ── Targets ────────────────────────────────────────────────────────────────────────────────────

/** A text position: an element, by child-element indexes from the root, and an offset in its text. */
export interface DropTextPoint {
  path: number[];
  offset: number;
}

/** An element, or text inside one, in a drop's static HTML. */
export interface DropDomTarget {
  tag: string;
  /** The element's own id, when no other element has it. */
  id?: string;
  /** Nearest enclosing unique id, for telling a reader where the element is. */
  section?: string;
  /** Child-element indexes from the document element. */
  path: number[];
  /** The selected text, else the element's text or label. Never what a reader typed in a field. */
  quote?: string;
  before?: string;
  after?: string;
  range?: { start: DropTextPoint; end: DropTextPoint };
  /** The frame's size when the target was captured, in CSS px. */
  viewport: { width: number; height: number };
}

type Fields = Record<string, unknown>;

/** `value` as a plain object holding every `required` key and nothing outside `optional`. */
export function strictFields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Fields | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const fields: Fields = { ...value };
  const keys = Object.keys(fields);
  if (!required.every((key) => keys.includes(key))) return undefined;
  return keys.every((key) => required.includes(key) || optional.includes(key)) ? fields : undefined;
}

export function boundedNumber(value: unknown, max: number, min = 0): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

const boundedInteger = (value: unknown, max: number): value is number =>
  Number.isInteger(value) && boundedNumber(value, max);

/** A non-empty single-line string of at most `max` characters. */
export function boundedText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    dropPlainText(value, max) === value
  );
}

const optionalText = (value: unknown, max: number): value is string | undefined =>
  value === undefined || boundedText(value, max);

function isPath(value: unknown): value is number[] {
  const { depth, index } = DROP_REVIEW_LIMITS;
  return (
    Array.isArray(value) &&
    value.length <= depth &&
    value.every((step) => boundedInteger(step, index))
  );
}

function parsePoint(value: unknown): DropTextPoint | undefined {
  const fields = strictFields(value, ['path', 'offset']);
  if (!fields || !isPath(fields.path)) return undefined;
  if (!boundedInteger(fields.offset, DROP_REVIEW_LIMITS.offset)) return undefined;
  return { path: fields.path, offset: fields.offset };
}

function parseRange(value: unknown): DropDomTarget['range'] {
  const fields = strictFields(value, ['start', 'end']);
  const start = fields && parsePoint(fields.start);
  const end = fields && parsePoint(fields.end);
  return start && end && { start, end };
}

export function isDropTag(value: unknown): value is string {
  return boundedText(value, DROP_REVIEW_LIMITS.tag) && /^[a-z][^\s<>"'`]*$/u.test(value);
}

/** The target, or undefined when any field is unknown, oversized, nonfinite or malformed. */
export function parseDropDomTarget(value: unknown): DropDomTarget | undefined {
  const { id, quote, context, pixels } = DROP_REVIEW_LIMITS;
  const fields = strictFields(
    value,
    ['tag', 'path', 'viewport'],
    ['id', 'section', 'quote', 'before', 'after', 'range'],
  );
  const size = fields && strictFields(fields.viewport, ['width', 'height']);
  if (!fields || !size || !isDropTag(fields.tag) || !isPath(fields.path)) return undefined;
  if (!boundedNumber(size.width, pixels) || !boundedNumber(size.height, pixels)) return undefined;
  if (!optionalText(fields.id, id) || !optionalText(fields.section, id)) return undefined;
  if (!optionalText(fields.quote, quote)) return undefined;
  if (!optionalText(fields.before, context) || !optionalText(fields.after, context))
    return undefined;
  const range = fields.range === undefined ? undefined : parseRange(fields.range);
  if (fields.range !== undefined && !range) return undefined;
  return {
    tag: fields.tag,
    path: fields.path,
    viewport: { width: size.width, height: size.height },
    ...(fields.id && { id: fields.id }),
    ...(fields.section && { section: fields.section }),
    ...(fields.quote && { quote: fields.quote }),
    ...(fields.before && { before: fields.before }),
    ...(fields.after && { after: fields.after }),
    ...(range && { range }),
  };
}

/** `button#renew`, `button in #annual`, or `Text in #annual` for a selection. */
export function dropTargetLabel(
  target: Pick<DropDomTarget, 'tag' | 'id' | 'section' | 'range'>,
): string {
  const own = target.id ? `${target.tag}#${target.id}` : target.tag;
  if (target.range) return `Text in ${target.id || !target.section ? own : `#${target.section}`}`;
  return target.section && !target.id ? `${own} in #${target.section}` : own;
}

/** Text taken from a page's DOM, as a code span: none of it is read as Markdown. */
export function dropLiteral(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``;
}

// ── Static review grant ────────────────────────────────────────────────────────────────────────

/** Answer to an authenticated `POST /api/drops/:id/review`: one short-lived load of one version. */
export interface DropReviewGrant {
  reviewUrl: string;
  dropId: string;
  sha256: string;
  /** Fresh per grant; the frame's `ready` must repeat it. */
  nonce: string;
  /** The only origin the frame reports to. */
  parentOrigin: string;
}

const SHA256 = /^[0-9a-f]{64}$/u;
const NONCE = /^[\w-]{22,64}$/u;

export function parseDropReviewGrant(value: unknown): DropReviewGrant | undefined {
  const fields = strictFields(value, ['reviewUrl', 'dropId', 'sha256', 'nonce', 'parentOrigin']);
  if (!fields) return undefined;
  const { reviewUrl, dropId, sha256, nonce, parentOrigin } = fields;
  if (typeof reviewUrl !== 'string' || typeof parentOrigin !== 'string') return undefined;
  if (typeof dropId !== 'string' || !dropId) return undefined;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return undefined;
  return { reviewUrl, dropId, sha256, nonce, parentOrigin };
}

/** True for the exact `ready` message of the load this grant was issued for. */
export function isDropReviewReady(
  value: unknown,
  grant: Pick<DropReviewGrant, 'nonce' | 'dropId' | 'sha256'>,
): boolean {
  const fields = strictFields(value, ['type', 'v', 'nonce', 'dropId', 'sha256']);
  return (
    fields !== undefined &&
    fields.type === DROP_REVIEW_READY &&
    fields.v === DROP_REVIEW_VERSION &&
    fields.nonce === grant.nonce &&
    fields.dropId === grant.dropId &&
    fields.sha256 === grant.sha256
  );
}

/** All a host may tell a review frame. */
export type DropReviewCommand =
  | { v: 1; kind: 'mode'; mode: 'off' | 'inspect' }
  | { v: 1; kind: 'reveal'; ref: number; target: DropDomTarget };

// ── Notes ──────────────────────────────────────────────────────────────────────────────────────

/** Where a note points: rendered markdown, a spot on a preview, or an element of static HTML. */
export type DropNoteTargetKind = 'markdown' | 'overlay' | 'html';

/**
 * What the reader wants done with a note. The farmslot-drop skill tells agents the same three:
 * answer and leave the drop alone, revise it in place, or expand the detail.
 */
export const DROP_NOTE_INTENTS = ['ask', 'change', 'explore'] as const;
export type DropNoteIntent = (typeof DROP_NOTE_INTENTS)[number];

export const DROP_NOTE_INTENT_LABELS: Record<DropNoteIntent, string> = {
  ask: 'Ask',
  change: 'Change',
  explore: 'Explore',
};

/** A spot (pin) or box on the visible preview, in percent of its width and height. */
export interface DropNoteRegion {
  xPct: number;
  yPct: number;
  wPct?: number;
  hPct?: number;
}

export interface DropNote {
  id: string;
  dropKey: string;
  targetKind: DropNoteTargetKind;
  /** Exact text the note is about (a selection, or a whole block). */
  quote?: string;
  /** Nearest heading above the quoted block. */
  heading?: string;
  /** Index of the quoted top-level block in the rendered document. */
  blockIndex?: number;
  region?: DropNoteRegion;
  /** The element or text the note is about in a static HTML review. */
  dom?: DropDomTarget;
  /** The layout finding this note was queued from (`DropLayoutEntry.key`). */
  finding?: string;
  /** Notes saved before there was a choice have none: see `dropNoteIntent`. */
  intent?: DropNoteIntent;
  text: string;
  createdAt: string;
  /** The drop version (`artifact.sha256`) the note was written on. */
  sha256: string;
}

/** Where a pending note points, before it has text. */
export type DropNoteAnchor = Pick<
  DropNote,
  'quote' | 'heading' | 'blockIndex' | 'region' | 'dom' | 'finding'
>;

/** A review note without a stated intent asks for a change, as they all did. */
export const dropNoteIntent = (note: Pick<DropNote, 'intent'>): DropNoteIntent =>
  note.intent ?? 'change';

const DRAFT_PREFIX = 'farmslot.drop-notes.v1:';

export function clampDropNotePct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

/** Whitespace-collapsed, length-capped quote. */
export function dropNoteQuote(text: string): string {
  return dropPlainText(text, DROP_REVIEW_LIMITS.quote);
}

/** Drafts are private to one workspace (gateway and principal): another sign-in never sees them. */
export function dropNotesStorageKey(scope: string, dropId: string): string {
  return `${DRAFT_PREFIX}${scope}:${dropId}`;
}

function isDropNote(value: unknown): value is DropNote {
  if (!value || typeof value !== 'object') return false;
  const note: Partial<Record<keyof DropNote, unknown>> = value;
  if (
    typeof note.id !== 'string' ||
    typeof note.text !== 'string' ||
    typeof note.sha256 !== 'string' ||
    !SHA256.test(note.sha256) ||
    (note.quote !== undefined && typeof note.quote !== 'string') ||
    (note.heading !== undefined && typeof note.heading !== 'string') ||
    (note.blockIndex !== undefined && !Number.isInteger(note.blockIndex)) ||
    (note.finding !== undefined && typeof note.finding !== 'string') ||
    (note.intent !== undefined && !DROP_NOTE_INTENTS.some((intent) => intent === note.intent))
  )
    return false;
  if (note.targetKind === 'html') return parseDropDomTarget(note.dom) !== undefined;
  if (note.dom !== undefined) return false;
  return note.targetKind === 'markdown' || note.targetKind === 'overlay';
}

/** The notes in a saved draft; whatever is not one is left out. */
export function parseDropNotes(raw: string | null | undefined): DropNote[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt draft is unreadable either way; starting empty is the only recovery.
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter(isDropNote) : [];
}

/** Written on another version of the drop: its quote or region may no longer match. */
export function isStaleDropNote(note: Pick<DropNote, 'sha256'>, version: string): boolean {
  return note.sha256 !== version;
}

const pctLabel = (value: number) => `${clampDropNotePct(value)}%`;

/** Where a note points, in words: its region, element, heading or block. */
export function dropNoteLocation(
  note: Pick<DropNote, 'region' | 'heading' | 'blockIndex' | 'dom'>,
): string {
  if (note.region) {
    const { xPct, yPct, wPct, hPct } = note.region;
    const at = `${pctLabel(xPct)} from left, ${pctLabel(yPct)} from top`;
    return wPct !== undefined && hPct !== undefined
      ? `Box at ${at}, ${pctLabel(wPct)} wide × ${pctLabel(hPct)} tall`
      : `Pin at ${at}`;
  }
  if (note.dom)
    return `${dropTargetLabel(note.dom)} (viewport ${Math.round(note.dom.viewport.width)} px)`;
  if (note.heading) return `Section "${dropNoteQuote(note.heading)}"`;
  return note.blockIndex !== undefined ? `Block ${note.blockIndex + 1}` : 'Document';
}

export interface DropNotesMessageInput {
  title: string;
  slug?: string;
  url?: string;
  notes: readonly DropNote[];
  /** The drop's current version; notes written on another one are marked. */
  version: string;
}

/** What the session is asked to do for each intent, in the words of the farmslot-drop skill. */
function intentGuide(intent: DropNoteIntent, slug: string | undefined): string {
  if (intent === 'ask') return 'answer in this chat and leave the drop unchanged.';
  if (intent === 'change')
    return `revise the drop and republish it${slug ? ` to the same slug, \`/${slug}\`` : ''}.`;
  return 'expand the selected detail, on the same slug or in a linked companion drop.';
}

/** An element without an id, as a selector that finds it in the drop's own HTML. */
const pathSelector = (path: readonly number[]) =>
  [':root', ...path.map((index) => `:nth-child(${index + 1})`)].join(' > ');

/** Finds the target in the drop's own HTML: a selection by its offsets, an element without an id. */
function exactTarget({ id, path, range }: DropDomTarget): string | undefined {
  if (!range) return id ? undefined : `Selector: \`${pathSelector(path)}\``;
  const { start, end } = range;
  const [from, to] = [pathSelector(start.path), pathSelector(end.path)];
  return from === to
    ? `Selection: text offsets ${start.offset} to ${end.offset} in \`${from}\``
    : `Selection: from text offset ${start.offset} in \`${from}\` to ${end.offset} in \`${to}\``;
}

/**
 * The review as one Markdown message: the drop and its exact revision, what each intent used asks
 * for, then each numbered note with its intent and target.
 */
export function formatDropNotesMessage(input: DropNotesMessageInput): string {
  const { notes } = input;
  const ref = [input.slug ? `\`/${input.slug}\`` : '', input.url ?? ''].filter(Boolean);
  const lines = [
    `Review notes on drop "${input.title}"${ref.length ? ` (${ref.join(' · ')})` : ''}`,
  ];
  lines.push(`Drop revision (SHA-256): \`${input.version}\``, '');
  for (const intent of DROP_NOTE_INTENTS)
    if (notes.some((note) => dropNoteIntent(note) === intent))
      lines.push(`- **${DROP_NOTE_INTENT_LABELS[intent]}**: ${intentGuide(intent, input.slug)}`);
  if (notes.some((note) => note.region))
    lines.push('', '_Pins and boxes are relative to the visible preview._');
  lines.push('');
  notes.forEach((note, index) => {
    const stale = isStaleDropNote(note, input.version)
      ? ` (written on earlier revision \`${note.sha256}\`)`
      : '';
    const where = dropNoteLocation(note);
    const intent = DROP_NOTE_INTENT_LABELS[dropNoteIntent(note)];
    lines.push(`${index + 1}. **${intent}** · ${note.dom ? dropLiteral(where) : where}${stale}`);
    const exact = note.dom && exactTarget(note.dom);
    if (exact) lines.push(`   ${exact}`);
    const quote = note.dom?.quote ?? note.quote;
    if (quote) lines.push(`   > ${note.dom ? dropLiteral(quote) : dropNoteQuote(quote)}`);
    for (const line of note.text.trim().split('\n')) lines.push(`   ${line}`);
  });
  return lines.join('\n');
}

// ── Receipts ───────────────────────────────────────────────────────────────────────────────────

/** What a send says for a note: when either part is edited meanwhile, the note stays. */
export const dropNoteContent = (note: Pick<DropNote, 'intent' | 'text'>): string =>
  `${dropNoteIntent(note)}\n${note.text}`;

/** The notes still to send after `sent` (id to `dropNoteContent`): not in it, or edited since. */
export function notesLeftAfterSend(
  notes: readonly DropNote[],
  sent: ReadonlyMap<string, string>,
): DropNote[] {
  return notes.filter((note) => sent.get(note.id) !== dropNoteContent(note));
}

/**
 * What a send receipt means for the notes: `delivered` (queued, accepted or done) clears them,
 * `refused` keeps them for a new message, `unconfirmed` keeps them and the command id to retry.
 */
export function dropNotesDelivery(
  result: Pick<NativeSessionSendResult, 'state'>,
): 'delivered' | 'refused' | 'unconfirmed' {
  if (result.state === 'failed') return 'refused';
  return result.state === 'unknown' ? 'unconfirmed' : 'delivered';
}
