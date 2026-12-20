import type {
  DropItem,
  NativeSessionSendParams,
  NativeSessionSendResult,
  NativeSessionSummary,
} from '@farmslot/protocol';

import type { BrowserStorageLike } from '../../utils/storage.js';
import { isLiveNativeSessionState } from '../chat/native-session-switcher.js';

import { isFormattedMarkdownDrop, isImageArtifact } from './clipboard-panel-model.js';

/** What the preview shows: rendered markdown takes text notes, a frame or image takes pins. */
export type DropAnnotationSurface = 'markdown' | 'overlay';

export interface DropAnnotationSubject {
  drop: DropItem & { artifact: NonNullable<DropItem['artifact']> };
  surface: DropAnnotationSurface;
  title: string;
  url?: string;
}

/**
 * What a previewed drop takes notes on: formatted markdown takes text notes, an image or a shown
 * HTML frame takes pins. Text, links, and frames the host's CSP blocked take none.
 */
export function dropAnnotationSubject(
  drop: DropItem | undefined,
  view: { title: string; url?: string; frameBlocked: boolean; maxMarkdownBytes: number },
): DropAnnotationSubject | undefined {
  const artifact = drop?.artifact;
  if (!drop || !artifact) return undefined;
  const { title, url, frameBlocked } = view;
  const surface = isFormattedMarkdownDrop(drop, view.maxMarkdownBytes)
    ? 'markdown'
    : isImageArtifact(drop) || !frameBlocked
      ? 'overlay'
      : undefined;
  return surface && { drop: { ...drop, artifact }, surface, title, url };
}

/** Where a note points: rendered markdown text, or a spot on an HTML/image preview. */
export type DropNoteTargetKind = 'markdown' | 'overlay';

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
  text: string;
  createdAt: string;
  /** The drop version (`artifact.sha256`) the note was written on. */
  sha256: string;
}

/** Where a pending note points, before it has text. */
export type DropNoteAnchor = Pick<DropNote, 'quote' | 'heading' | 'blockIndex' | 'region'>;

/** The session a review goes to. */
export interface DropNoteTarget {
  sessionId: string;
  executionNodeId: string;
}

export interface DropNoteTargetOption extends DropNoteTarget {
  key: string;
  label: string;
}

/** A drag shorter than this (px) places a pin rather than a box. */
export const DROP_NOTE_MIN_BOX_PX = 6;
const QUOTE_MAX = 280;
const DRAFT_PREFIX = 'farmslot.drop-notes.v1:';

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

/**
 * A pointer gesture on a `width`×`height` layer, from (x0, y0) to (x1, y1) in layer pixels, as a
 * pin (a click or a short drag) or a box (any corner order), clamped to the layer.
 */
export function regionFromGesture(
  start: { x: number; y: number },
  end: { x: number; y: number },
  size: { width: number; height: number },
  shape: 'pin' | 'box',
): DropNoteRegion {
  const pct = (value: number, total: number) => clampPct(total > 0 ? (value / total) * 100 : 0);
  const dragged =
    Math.abs(end.x - start.x) >= DROP_NOTE_MIN_BOX_PX ||
    Math.abs(end.y - start.y) >= DROP_NOTE_MIN_BOX_PX;
  if (shape === 'pin' || !dragged)
    return { xPct: pct(start.x, size.width), yPct: pct(start.y, size.height) };
  const left = pct(Math.min(start.x, end.x), size.width);
  const top = pct(Math.min(start.y, end.y), size.height);
  return {
    xPct: left,
    yPct: top,
    wPct: clampPct(pct(Math.max(start.x, end.x), size.width) - left),
    hPct: clampPct(pct(Math.max(start.y, end.y), size.height) - top),
  };
}

/** Whitespace-collapsed, length-capped quote. */
export function noteQuote(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat;
}

/** Drafts are private to one workspace (gateway and principal): another sign-in never sees them. */
export function dropNotesStorageKey(scope: string, dropId: string): string {
  return `${DRAFT_PREFIX}${scope}:${dropId}`;
}

function isDropNote(value: unknown): value is DropNote {
  if (!value || typeof value !== 'object') return false;
  const note: Partial<Record<keyof DropNote, unknown>> = value;
  return (
    typeof note.id === 'string' &&
    typeof note.text === 'string' &&
    typeof note.sha256 === 'string' &&
    (note.targetKind === 'markdown' || note.targetKind === 'overlay')
  );
}

/** Written on another version of the drop: its quote or region may no longer match. */
export function isStaleNote(note: Pick<DropNote, 'sha256'>, version: string): boolean {
  return note.sha256 !== version;
}

/**
 * Notes saved for a drop, across versions; each keeps the version it was written on, so a
 * republished drop never silently shows old highlights at new positions (see `isStaleNote`).
 */
export function loadDropNotes(
  storage: Pick<BrowserStorageLike, 'getItem'> | null,
  key: string,
): DropNote[] {
  const raw = storage?.getItem(key);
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

/** Throws when the browser refuses the write (quota, privacy mode). */
export function saveDropNotes(
  storage: BrowserStorageLike,
  key: string,
  notes: readonly DropNote[],
): void {
  if (notes.length === 0) storage.removeItem(key);
  else storage.setItem(key, JSON.stringify(notes));
}

function pctLabel(value: number): string {
  return `${clampPct(value)}%`;
}

/** Where a note points, in words: its heading, block or region. */
export function noteLocation(note: Pick<DropNote, 'region' | 'heading' | 'blockIndex'>): string {
  if (note.region) {
    const { xPct, yPct, wPct, hPct } = note.region;
    const at = `${pctLabel(xPct)} from left, ${pctLabel(yPct)} from top`;
    return wPct !== undefined && hPct !== undefined
      ? `Box at ${at}, ${pctLabel(wPct)} wide × ${pctLabel(hPct)} tall`
      : `Pin at ${at}`;
  }
  if (note.heading) return `Section "${note.heading}"`;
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

/** The review as one Markdown message: drop identity, then each numbered note. */
export function formatDropNotesMessage(input: DropNotesMessageInput): string {
  const { notes } = input;
  const ref = [input.slug ? `\`/${input.slug}\`` : '', input.url ?? ''].filter(Boolean);
  const lines = [
    `Review notes on drop "${input.title}"${ref.length ? ` (${ref.join(' · ')})` : ''}`,
  ];
  if (notes.some((note) => note.region))
    lines.push('', '_Pins and boxes are relative to the visible preview._');
  lines.push('');
  notes.forEach((note, index) => {
    const stale = isStaleNote(note, input.version) ? ' (earlier version)' : '';
    lines.push(`${index + 1}. ${noteLocation(note)}${stale}`);
    if (note.quote) lines.push(`   > ${noteQuote(note.quote)}`);
    for (const line of note.text.trim().split('\n')) lines.push(`   ${line}`);
  });
  return lines.join('\n');
}

export function dropNoteTargetKey(target: DropNoteTarget): string {
  return `${target.executionNodeId}/${target.sessionId}`;
}

function targetLabel(session: Pick<NativeSessionSummary, 'id' | 'name' | 'runner'>): string {
  const name = session.name?.trim();
  return `${name || session.runner} · ${session.id.slice(0, 8)}`;
}

/**
 * Sessions a review can go to: live sessions, plus the chat the preview sits beside. The drop's
 * author (`drop.source` equal to a session name or id) is chosen first, then that chat.
 */
export function dropNoteTargets(
  sessions: readonly Pick<
    NativeSessionSummary,
    'id' | 'name' | 'runner' | 'executionNodeId' | 'state'
  >[],
  source: string | undefined,
  defaultTarget?: DropNoteTarget,
): { options: DropNoteTargetOption[]; preferred?: string } {
  const options: DropNoteTargetOption[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const target = { sessionId: session.id, executionNodeId: session.executionNodeId };
    const key = dropNoteTargetKey(target);
    const isDefault = defaultTarget && key === dropNoteTargetKey(defaultTarget);
    if (seen.has(key) || (!isLiveNativeSessionState(session.state) && !isDefault)) continue;
    seen.add(key);
    options.push({ ...target, key, label: targetLabel(session) });
  }
  if (defaultTarget && !seen.has(dropNoteTargetKey(defaultTarget))) {
    const key = dropNoteTargetKey(defaultTarget);
    options.unshift({
      ...defaultTarget,
      key,
      label: `This chat · ${defaultTarget.sessionId.slice(0, 8)}`,
    });
  }
  const wanted = source?.trim();
  const author = wanted
    ? sessions.find(
        (session) =>
          (session.name?.trim() === wanted || session.id === wanted) &&
          options.some((option) => option.sessionId === session.id),
      )
    : undefined;
  const preferred = author
    ? dropNoteTargetKey({ sessionId: author.id, executionNodeId: author.executionNodeId })
    : defaultTarget && dropNoteTargetKey(defaultTarget);
  return { options, preferred };
}

/**
 * The `native.session.send` request for a review. No `delivery`: the gateway queues the message
 * for the session's next turn boundary (`steer` is the only other mode).
 */
export function dropNotesSendParams(
  target: DropNoteTarget,
  commandId: string,
  text: string,
): NativeSessionSendParams {
  return {
    sessionId: target.sessionId,
    executionNodeId: target.executionNodeId,
    commandId,
    text,
  };
}

/** The notes still to send after a review went out: those not in it, or edited since. */
export function notesLeftAfterSend(
  notes: readonly DropNote[],
  sent: ReadonlyMap<string, string>,
): DropNote[] {
  return notes.filter((note) => sent.get(note.id) !== note.text);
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
