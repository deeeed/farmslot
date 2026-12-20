import {
  type NativeBookmark,
  type NativeBookmarkKind,
  nativeHistoryMissing,
  type NativeHistoryWindowSummary,
  nativeOneLine,
  type NativeRail,
  nativeRailOffset,
  type NativeRailStop,
  nativeRailTarget,
  type NativeTimelineEntry,
} from '@farmslot/protocol/client-cache';

/** Space above and below the track line, so its ends are as easy to touch as its middle. */
export const SCRUB_INSET = 12;
/** A touch that moves less than this is a tap. */
const TAP_SLOP = 6;
/** Word matches closer than this draw as one. */
const MATCH_GAP = 3;
const PREVIEW_CHARS = 140;

const BOOKMARK_NAMES: Readonly<Record<NativeBookmarkKind, string>> = {
  prompt: 'Prompt',
  plan: 'Plan',
  link: 'Link',
  error: 'Error',
};
const ENTRY_NAMES: Readonly<Record<NativeTimelineEntry['kind'], string>> = {
  user: 'Prompt',
  assistant: 'Answer',
  thinking: 'Thinking',
  tool: 'Tool',
  resolution: 'Decision',
  plan: 'Plan',
  status: 'Status',
  changes: 'Changes',
  compaction: 'Compaction',
};

/** One touch on the scrubber, from where the finger landed. */
export interface Scrub {
  touchId: string;
  originY: number;
  moved: boolean;
  sequence: number;
}

/**
 * The event a finger points at; a marked stop close to it wins, except past the ends of the track,
 * which mean the first and last event.
 */
export function scrubTo(
  touch: { id: string; y: number },
  rail: NativeRail,
  stops: readonly NativeRailStop[],
  window: NativeHistoryWindowSummary,
  previous?: Scrub,
): Scrub {
  const top = touch.y - SCRUB_INSET;
  // `scopeStart` is the place before the first event.
  const first = Math.min(rail.totalEvents, rail.scopeStart + 1);
  const sequence =
    top <= 0
      ? first
      : top >= rail.height
        ? rail.totalEvents
        : Math.max(first, nativeRailTarget(top, rail, stops, window).sequence);
  const originY = previous?.originY ?? touch.y;
  return {
    touchId: touch.id,
    originY,
    moved: previous?.moved === true || Math.abs(touch.y - originY) > TAP_SLOP,
    sequence,
  };
}

/** The finger that started the scrub, if it moved or lifted. An event can name another one first. */
export function scrubTouch<T extends { identifier: string | number }>(
  scrub: Scrub,
  changed: readonly T[],
): T | undefined {
  return changed.find(({ identifier }) => String(identifier) === scrub.touchId);
}

/** Letting go of a drag jumps. A tap holds its preview, so a stray touch does not leave the page. */
export function scrubReleased(scrub: Scrub): 'jump' | 'preview' {
  return scrub.moved ? 'jump' : 'preview';
}

/** The next or previous stop from a place, for a reader who steps instead of dragging. */
export function neighbourStop(
  stops: readonly NativeRailStop[],
  here: number,
  by: 1 | -1,
): NativeRailStop | undefined {
  return by > 0
    ? stops.find(({ sequence }) => sequence > here)
    : stops.findLast(({ sequence }) => sequence < here);
}

/** "Event 120 of 540", counted inside the session's own part of the journal. */
export function eventPosition(
  sequence: number,
  { scopeStart, totalEvents }: Pick<NativeHistoryWindowSummary, 'scopeStart' | 'totalEvents'>,
): string {
  const total = Math.max(0, totalEvents - scopeStart);
  const at = Math.min(total, Math.max(Math.min(1, total), sequence - scopeStart));
  return `Event ${at.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`;
}

export type Landing = (sequence: number) => NativeTimelineEntry | undefined;

/**
 * Finds the entry a jump lands on, the same one `transcriptRowFor` does: the entry before the
 * first later one. Keys are not always in order, so the search runs on the highest key so far,
 * read once when a reader first asks.
 */
export function createLanding(entries: readonly NativeTimelineEntry[]): Landing {
  let reach: number[] | undefined;
  const readReach = () => {
    let highest = Number.NEGATIVE_INFINITY;
    // The first entry is where a jump before it lands, so its own key never counts.
    return entries.map(({ key }, index) => (index ? (highest = Math.max(highest, key)) : highest));
  };
  return (sequence) => {
    reach ??= readReach();
    let low = 0;
    let high = reach.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (reach[middle]! > sequence) high = middle;
      else low = middle + 1;
    }
    return entries[low - 1];
  };
}

export interface ScrubPreview {
  position: string;
  /** What is there: a prompt, an answer, a tool call, or that it is not loaded. */
  kind: string;
  label: string;
  /** When it happened, as the journal has it. */
  at?: string;
}

/** What the preview card says about an event before the reader jumps to it. */
export function scrubPreview(
  sequence: number,
  window: NativeHistoryWindowSummary,
  stops: readonly NativeRailStop[],
  landing: Landing,
): ScrubPreview {
  const position = eventPosition(sequence, window);
  const missing = nativeHistoryMissing(window, sequence);
  if (missing === 'earlier')
    return { position, kind: 'Not loaded yet', label: 'Jumping here loads the earlier messages.' };
  const entry = landing(sequence);
  const at = entry?.event.at;
  if (missing === 'gap')
    return { position, kind: 'Not loaded', label: 'Goes to the nearest message before it.', at };
  const stop = stops.find((item) => item.sequence === sequence);
  if (stop)
    return {
      position,
      kind: stop.kind ? BOOKMARK_NAMES[stop.kind] : 'Chapter',
      label: stop.label,
      at,
    };
  if (!entry) return { position, kind: 'Event', label: 'Nothing to show here.' };
  const kind = ENTRY_NAMES[entry.kind];
  return { position, kind, label: nativeOneLine(entry.text, PREVIEW_CHARS) || kind, at };
}

/** Day and time on this device, or nothing for a journal time that does not parse. */
export function eventTime(at: string | undefined): string | undefined {
  const ms = at ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** The small print under a bookmark: what it is and when it happened. */
export function bookmarkDetail({ kind, signal, at }: NativeBookmark): string {
  const name =
    kind === 'prompt' && signal === 'routine' ? 'Automated message' : BOOKMARK_NAMES[kind];
  return [name, eventTime(at)].filter(Boolean).join(' · ');
}

/** Parts of the session this client has not loaded, in pixels from the top of the track. */
export function unloadedBands(
  window: NativeHistoryWindowSummary,
  rail: NativeRail,
): { key: string; top: number; height: number }[] {
  const { windowed, earliestLoadedSequence, gap, scopeStart } = window;
  const band = (key: string, from: number, through: number) => {
    const top = nativeRailOffset(from, rail);
    return { key, top, height: Math.max(0, nativeRailOffset(through, rail) - top) };
  };
  return [
    ...(windowed && earliestLoadedSequence !== undefined
      ? [band('earlier', scopeStart, earliestLoadedSequence)]
      : []),
    ...(gap ? [band('gap', gap.after, gap.through)] : []),
  ];
}

/** Where a word's matches draw; a word used all the time still needs few views. */
export function matchOffsets(matches: readonly number[], rail: NativeRail): number[] {
  const tops: number[] = [];
  for (const sequence of matches) {
    const top = nativeRailOffset(sequence, rail);
    if (!tops.length || top - tops.at(-1)! >= MATCH_GAP) tops.push(top);
  }
  return tops;
}

/** Where the preview card sits: centered on the finger, inside the track's own height. */
export function previewCardTop(markTop: number, cardHeight: number, trackHeight: number): number {
  return Math.max(0, Math.min(markTop - cardHeight / 2, trackHeight - cardHeight));
}
