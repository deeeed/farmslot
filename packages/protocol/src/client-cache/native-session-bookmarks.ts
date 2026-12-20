import { extractDropKeyFromUrl } from '../rpc/clip.js';

import {
  nativeHistoryMissing,
  type NativeHistoryWindowSummary,
} from './native-conversation-window.js';
import {
  isSettledNonDeniedApprovalResolution,
  nativePlanText,
  type NativeTimelineEntry,
} from './native-history.js';
import { textLinkParts } from './text-links.js';

export const NATIVE_BOOKMARK_KINDS = ['prompt', 'plan', 'link', 'error'] as const;
export type NativeBookmarkKind = (typeof NATIVE_BOOKMARK_KINDS)[number];

export const NATIVE_BOOKMARK_LABELS: Readonly<Record<NativeBookmarkKind, string>> = {
  prompt: 'Prompts',
  plan: 'Plans',
  link: 'Links',
  error: 'Errors',
};

/**
 * How much a bookmark says about the session, best first: what the operator asked, a short reply
 * such as "go on", a proposed plan, a pull request or drop, a failure, and last the routine ones:
 * messages from other agents and watches, and checklist progress.
 */
const NATIVE_BOOKMARK_SIGNALS = [
  'operator',
  'reply',
  'proposal',
  'link',
  'error',
  'routine',
] as const;
export type NativeBookmarkSignal = (typeof NATIVE_BOOKMARK_SIGNALS)[number];

/** A place in a session worth jumping to, found by rules alone. */
export interface NativeBookmark {
  /** Journal sequence of the row to show. */
  sequence: number;
  kind: NativeBookmarkKind;
  signal: NativeBookmarkSignal;
  label: string;
  /** When it happened, as the journal has it. */
  at: string;
  /** Sequence of the message that started the turn, or 0 before the first loaded one. */
  turn: number;
}

const LABEL_CHARS = 60;
/** A prompt shorter than this is a reply, not a new request. */
const REPLY_CHARS = 12;
/** Bookmarks shown before the reader asks for all of them. */
const LANDMARKS = 10;
/** The sender tag on messages from other sessions, and the one on watch wake-ups. */
const AUTOMATED_PROMPT = /^\s*\[(?:from|watch):/i;
const FAILED_STATUSES = new Set(['failed', 'failure', 'error', 'errored']);
const PR_PATH = /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/;

/** One line of at most `max` characters. */
export function nativeOneLine(text: string, max = LABEL_CHARS): string {
  // Only the start can show; a pasted log must not be normalized in full.
  const line = text
    .slice(0, max * 8)
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Whether the operator asked something, replied, or another agent or a watch sent the message. */
export function nativePromptSignal(text: string): 'operator' | 'reply' | 'routine' {
  if (AUTOMATED_PROMPT.test(text)) return 'routine';
  return text.trim().length < REPLY_CHARS ? 'reply' : 'operator';
}

/** Whether the entry records a failure: a failed tool, a runner error or a failed turn. */
export function isNativeErrorEntry(entry: NativeTimelineEntry): boolean {
  if (entry.kind === 'tool') {
    const status = entry.event.tool?.status?.toLowerCase();
    return (status !== undefined && FAILED_STATUSES.has(status)) || entry.event.status === 'failed';
  }
  if (entry.kind === 'status')
    return entry.event.type === 'error' || entry.event.status === 'failed';
  if (entry.kind !== 'resolution' || isSettledNonDeniedApprovalResolution(entry)) return false;
  return (entry.event.response?.decision ?? entry.event.data?.decision) === 'deny';
}

interface SessionLink {
  href: string;
  label: string;
}

const linksByEntry = new WeakMap<NativeTimelineEntry, SessionLink[]>();

/** Pull requests and shared drops an agent message links to. */
function sessionLinks(entry: NativeTimelineEntry): SessionLink[] {
  const held = linksByEntry.get(entry);
  if (held) return held;
  const links = textLinkParts(entry.text).flatMap(({ href }) => {
    if (!href || !URL.canParse(href)) return [];
    const pull = PR_PATH.exec(new URL(href).pathname);
    if (pull) return [{ href, label: `${pull[1]} #${pull[2]}` }];
    const drop = extractDropKeyFromUrl(href);
    return drop ? [{ href, label: `Drop ${drop}` }] : [];
  });
  linksByEntry.set(entry, links);
  return links;
}

/** Sequence of the message that started each entry's turn, or 0 before the first one. */
export function nativeEntryTurns(entries: readonly NativeTimelineEntry[]): number[] {
  let turn = 0;
  return entries.map((entry) => {
    if (entry.kind === 'user') turn = entry.key;
    return turn;
  });
}

/** Bookmarks of the loaded timeline, in journal order. */
export function nativeSessionBookmarks(entries: readonly NativeTimelineEntry[]): NativeBookmark[] {
  const turns = nativeEntryTurns(entries);
  const bookmarks: NativeBookmark[] = [];
  const seenLinks = new Set<string>();
  let lastPlan = '';
  entries.forEach((entry, index) => {
    const turn = turns[index]!;
    const add = (kind: NativeBookmarkKind, signal: NativeBookmarkSignal, label: string) =>
      bookmarks.push({
        sequence: entry.key,
        kind,
        signal,
        label: nativeOneLine(label),
        at: entry.event.at,
        turn,
      });
    if (entry.kind === 'user')
      add('prompt', nativePromptSignal(entry.text), entry.text || 'Attachment');
    else if (entry.kind === 'plan' && entry.event.plan) {
      const plan = JSON.stringify(entry.event.plan);
      if (plan !== lastPlan)
        add(
          'plan',
          entry.event.plan.kind === 'proposal' ? 'proposal' : 'routine',
          nativePlanText(entry.event.plan) || 'Plan',
        );
      lastPlan = plan;
    } else if (entry.kind === 'assistant') {
      for (const link of sessionLinks(entry)) {
        if (seenLinks.has(link.href)) continue;
        seenLinks.add(link.href);
        add('link', 'link', link.label);
      }
    }
    if (isNativeErrorEntry(entry)) add('error', 'error', entry.text || 'Error');
  });
  return bookmarks.sort((a, b) => a.sequence - b.sequence);
}

const signalRank = ({ signal }: NativeBookmark) => NATIVE_BOOKMARK_SIGNALS.indexOf(signal);

/** The bookmark with the best signal; among equals the one `score` rates highest. */
function strongest(
  bookmarks: readonly NativeBookmark[],
  score: (bookmark: NativeBookmark) => number,
): NativeBookmark {
  return bookmarks.reduce((best, bookmark) => {
    const better = signalRank(best) - signalRank(bookmark);
    return better > 0 || (better === 0 && score(bookmark) > score(best)) ? bookmark : best;
  });
}

/** The best bookmark of every place: a message that links many pull requests is one place. */
function onePerSequence(bookmarks: readonly NativeBookmark[]): NativeBookmark[] {
  const places = new Map<number, NativeBookmark>();
  for (const bookmark of bookmarks) {
    const held = places.get(bookmark.sequence);
    if (!held || signalRank(bookmark) < signalRank(held)) places.set(bookmark.sequence, bookmark);
  }
  return [...places.values()];
}

/**
 * About ten landmarks spread over the bookmarked part of the session, in journal order, each at a
 * place of its own: the first and last with the best signal there is, and the best one of every
 * tenth of the span between. Where tenths are empty, the best bookmarks farthest from the others
 * fill up.
 */
export function nativeCuratedBookmarks(all: readonly NativeBookmark[]): readonly NativeBookmark[] {
  const bookmarks = onePerSequence(all);
  if (bookmarks.length <= LANDMARKS) return bookmarks;
  const start = bookmarks[0]!.sequence;
  const width = (bookmarks.at(-1)!.sequence - start + 1) / LANDMARKS;
  const slices = Array.from({ length: LANDMARKS }, (): NativeBookmark[] => []);
  for (const bookmark of bookmarks)
    slices[Math.floor((bookmark.sequence - start) / width)]!.push(bookmark);
  const landmarks = new Set([
    strongest(bookmarks, ({ sequence }) => -sequence),
    strongest(bookmarks, ({ sequence }) => sequence),
  ]);
  slices.forEach((slice, index) => {
    if (!slice.length || slice.some((bookmark) => landmarks.has(bookmark))) return;
    const middle = start + (index + 0.5) * width;
    landmarks.add(strongest(slice, ({ sequence }) => -Math.abs(sequence - middle)));
  });
  while (landmarks.size < LANDMARKS) {
    const places = [...landmarks].map(({ sequence }) => sequence);
    landmarks.add(
      strongest(
        bookmarks.filter((bookmark) => !landmarks.has(bookmark)),
        ({ sequence }) => Math.min(...places.map((place) => Math.abs(sequence - place))),
      ),
    );
  }
  return bookmarks.filter((bookmark) => landmarks.has(bookmark));
}

/** A strip of `height` pixels that stands for the whole session. */
export interface NativeRail {
  scopeStart: number;
  totalEvents: number;
  height: number;
}

/** A place the rail marks and a pointer snaps to: a bookmark, or without a kind a chapter start. */
export interface NativeRailStop {
  sequence: number;
  label: string;
  kind?: NativeBookmarkKind;
}

/** Stops drawn as one mark on the rail, `top` pixels from its start. */
export interface NativeRailMark {
  top: number;
  stops: NativeRailStop[];
}

/** Stops closer than this merge, so the marks never fill the rail. */
const MARK_GAP_PX = 20;

export function nativeRailMarks(
  stops: readonly NativeRailStop[],
  rail: NativeRail,
): NativeRailMark[] {
  const marks: NativeRailMark[] = [];
  for (const stop of stops) {
    const top = nativeRailOffset(stop.sequence, rail);
    const last = marks.at(-1);
    if (last && top - last.top < MARK_GAP_PX) last.stops.push(stop);
    else marks.push({ top, stops: [stop] });
  }
  return marks;
}

/** Where a journal sequence sits on a rail of `height` pixels. */
export function nativeRailOffset(sequence: number, rail: NativeRail): number {
  const span = Math.max(1, rail.totalEvents - rail.scopeStart);
  return Math.min(1, Math.max(0, (sequence - rail.scopeStart) / span)) * rail.height;
}

/** The journal sequence under a point of the rail. */
export function nativeRailSequence(top: number, rail: NativeRail): number {
  const share = Math.min(1, Math.max(0, top / Math.max(1, rail.height)));
  return Math.round(rail.scopeStart + share * (rail.totalEvents - rail.scopeStart));
}

/** The stop a pointer at `top` means: the closest one, if it is within `reach`. */
export function nativeRailStopAt(
  stops: readonly NativeRailStop[],
  top: number,
  rail: NativeRail,
  reach = 10,
): NativeRailStop | undefined {
  let best: NativeRailStop | undefined;
  let distance = reach;
  for (const stop of stops) {
    const away = Math.abs(nativeRailOffset(stop.sequence, rail) - top);
    if (away > distance) continue;
    best = stop;
    distance = away;
  }
  return best;
}

/** Where a jump from a point of the rail goes, and what to say about it while scrubbing. */
export function nativeRailTarget(
  top: number,
  rail: NativeRail,
  stops: readonly NativeRailStop[],
  window: NativeHistoryWindowSummary,
): { sequence: number; label?: string; missing?: 'earlier' } {
  const sequence = nativeRailSequence(top, rail);
  const missing = nativeHistoryMissing(window, sequence);
  if (missing === 'earlier') return { sequence, missing };
  if (missing === 'gap') return { sequence, label: 'Not loaded. Goes to the nearest message' };
  const stop = nativeRailStopAt(stops, top, rail);
  return stop ? { sequence: stop.sequence, label: stop.label } : { sequence };
}
