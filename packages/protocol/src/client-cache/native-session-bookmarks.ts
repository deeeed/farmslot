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

export const NATIVE_BOOKMARK_KINDS = ['prompt', 'plan', 'link', 'error', 'burst'] as const;
export type NativeBookmarkKind = (typeof NATIVE_BOOKMARK_KINDS)[number];

export const NATIVE_BOOKMARK_LABELS: Readonly<Record<NativeBookmarkKind, string>> = {
  prompt: 'Prompts',
  plan: 'Plans',
  link: 'Links',
  error: 'Errors',
  burst: 'Tool bursts',
};

/** A place in a session worth jumping to, found by rules alone. */
export interface NativeBookmark {
  /** Journal sequence of the row to show. */
  sequence: number;
  kind: NativeBookmarkKind;
  label: string;
  /** Sequence of the message that started the turn, or 0 before the first loaded one. */
  turn: number;
}

const LABEL_CHARS = 60;
/** Tool calls in one turn that make it a burst. */
const BURST_TOOLS = 8;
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
  const turnTools = new Map<number, NativeTimelineEntry[]>();
  let lastPlan = '';
  entries.forEach((entry, index) => {
    const turn = turns[index]!;
    const add = (kind: NativeBookmarkKind, label: string) =>
      bookmarks.push({ sequence: entry.key, kind, label: nativeOneLine(label), turn });
    if (entry.kind === 'user') add('prompt', entry.text || 'Attachment');
    else if (entry.kind === 'plan' && entry.event.plan) {
      const plan = JSON.stringify(entry.event.plan);
      if (plan !== lastPlan) add('plan', nativePlanText(entry.event.plan) || 'Plan');
      lastPlan = plan;
    } else if (entry.kind === 'assistant') {
      for (const link of sessionLinks(entry)) {
        if (seenLinks.has(link.href)) continue;
        seenLinks.add(link.href);
        add('link', link.label);
      }
    } else if (entry.kind === 'tool') {
      const tools = turnTools.get(turn);
      if (tools) tools.push(entry);
      else turnTools.set(turn, [entry]);
    }
    if (isNativeErrorEntry(entry)) add('error', entry.text || 'Error');
  });
  for (const [turn, tools] of turnTools) {
    if (tools.length < BURST_TOOLS) continue;
    bookmarks.push({
      sequence: tools[0]!.key,
      kind: 'burst',
      label: `${tools.length} tool calls`,
      turn,
    });
  }
  return bookmarks.sort((a, b) => a.sequence - b.sequence);
}

/** A strip of `height` pixels that stands for the whole session. */
export interface NativeRail {
  scopeStart: number;
  totalEvents: number;
  height: number;
}

/** Bookmarks drawn as one mark on the rail, `top` pixels from its start. */
export interface NativeRailMark {
  top: number;
  bookmarks: NativeBookmark[];
}

/** Marks closer than `minGap` pixels merge, so each stays a target a pointer can hit. */
export function nativeRailMarks(
  bookmarks: readonly NativeBookmark[],
  rail: NativeRail,
  minGap = 4,
): NativeRailMark[] {
  const marks: NativeRailMark[] = [];
  for (const bookmark of bookmarks) {
    const top = nativeRailOffset(bookmark.sequence, rail);
    const last = marks.at(-1);
    if (last && top - last.top < minGap) last.bookmarks.push(bookmark);
    else marks.push({ top, bookmarks: [bookmark] });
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

/** The bookmark a pointer at `top` means: the closest one, if it is within `reach`. */
export function nativeRailBookmarkAt(
  bookmarks: readonly NativeBookmark[],
  top: number,
  rail: NativeRail,
  reach = 10,
): NativeBookmark | undefined {
  let best: NativeBookmark | undefined;
  let distance = reach;
  for (const bookmark of bookmarks) {
    const away = Math.abs(nativeRailOffset(bookmark.sequence, rail) - top);
    if (away > distance) continue;
    best = bookmark;
    distance = away;
  }
  return best;
}

/** Where a jump from a point of the rail goes, and what to say about it while scrubbing. */
export function nativeRailTarget(
  top: number,
  rail: NativeRail,
  bookmarks: readonly NativeBookmark[],
  window: NativeHistoryWindowSummary,
): { sequence: number; label?: string; missing?: 'earlier' } {
  const sequence = nativeRailSequence(top, rail);
  const missing = nativeHistoryMissing(window, sequence);
  if (missing === 'earlier') return { sequence, missing };
  if (missing === 'gap') return { sequence, label: 'Not loaded. Goes to the nearest message' };
  const bookmark = nativeRailBookmarkAt(bookmarks, top, rail);
  return bookmark ? { sequence: bookmark.sequence, label: bookmark.label } : { sequence };
}
