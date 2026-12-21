import {
  clampDropNotePct,
  type DropItem,
  type DropNote,
  type DropNoteRegion,
  type NativeSessionSendParams,
  type NativeSessionSummary,
  parseDropNotes,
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
  /** HTML also has a static copy to inspect, with layout checks. */
  reviewable: boolean;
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
  const reviewable = surface === 'overlay' && artifact.contentType === 'text/html';
  return surface && { drop: { ...drop, artifact }, surface, title, url, reviewable };
}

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
  const pct = (value: number, total: number) =>
    clampDropNotePct(total > 0 ? (value / total) * 100 : 0);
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
    wPct: clampDropNotePct(pct(Math.max(start.x, end.x), size.width) - left),
    hPct: clampDropNotePct(pct(Math.max(start.y, end.y), size.height) - top),
  };
}

/**
 * Notes saved for a drop, across versions; each keeps the version it was written on, so a
 * republished drop never silently shows old highlights at new positions (see `isStaleDropNote`).
 */
export function loadDropNotes(
  storage: Pick<BrowserStorageLike, 'getItem'> | null,
  key: string,
): DropNote[] {
  return parseDropNotes(storage?.getItem(key));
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
