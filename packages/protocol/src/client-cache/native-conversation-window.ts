import type { NativeConversationReset, NativeSessionEvent } from '../rpc/native-session.js';

/** Older events a client keeps inline beside the live tail; the oldest go first past it. */
export const MAX_PREPENDED_EVENTS = 20_000;

/** `earlier` is the next page above, `window` the first page of the session, `start` all of it. */
export type NativeEarlierLoadMode = 'earlier' | 'window' | 'start';

/** How much of the session is loaded while `loadFromStart` runs. */
export interface NativeEarlierLoadProgress {
  loadedEvents: number;
  totalEvents: number;
}

export interface NativeHistoryWindowSummary {
  scopeStart: number;
  earliestLoadedSequence?: number;
  totalEvents: number;
  windowed: boolean;
  loadingEarlier: boolean;
  loadingEarlierProgress?: NativeEarlierLoadProgress;
  earlierError?: string;
  /** The load `earlierError` is about, for a retry. */
  failedEarlierLoad?: NativeEarlierLoadMode;
  /** `loadFromStart` has something to load: older events, or a gap the cap leaves room for. */
  canLoadAll?: boolean;
  /** The inline cap is reached: scrolling up loads nothing more, only a jump to the start does. */
  atCapacity?: boolean;
  /** Journal events between the loaded start and the live tail that are not loaded. */
  gap?: NativeHistoryGap;
}

/** Journal sequences `after + 1` to `through` are not loaded. */
export interface NativeHistoryGap {
  after: number;
  through: number;
}

/** Inline history a conversation holds beside its bounded live tail. */
export interface NativeInlineHistory {
  /** Older journal events loaded by `loadEarlier`, `loadStartWindow` and `loadFromStart`. */
  prependedEvents?: NativeSessionEvent[];
  /** Journal text the live projection was too small to carry, loaded by `loadOmitted`. */
  omittedEvents?: NativeSessionEvent[];
  /** Lowest event sequence currently loaded inline. */
  earliestLoadedSequence?: number;
  historyGap?: NativeHistoryGap;
  /** True while an older-history load is fetching journal pages. */
  loadingEarlier?: boolean;
  /** Set while `loadFromStart` runs. */
  loadingEarlierProgress?: NativeEarlierLoadProgress;
  /** Error of the last failed older-history load. */
  earlierError?: string;
  failedEarlierLoad?: NativeEarlierLoadMode;
  loadingOmitted?: boolean;
  omittedError?: string;
}

/** Deduplicate and sort events ascending by sequence (later entries win on duplicate sequence). */
export function dedupeConversationEventsBySequence(
  ...groups: ReadonlyArray<readonly NativeSessionEvent[] | undefined>
): NativeSessionEvent[] {
  const bySeq = new Map<number, NativeSessionEvent>();
  for (const group of groups) {
    if (!group) continue;
    for (const event of group) {
      bySeq.set(event.sequence, event);
    }
  }
  return [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * Merge inline backward-loaded `prepended` events with the bounded live `live` projection tail.
 * Returns `live` unchanged (same reference) when no older events have been prepended.
 */
export function mergePrependedConversationEvents(
  prepended: readonly NativeSessionEvent[] | undefined,
  live: readonly NativeSessionEvent[],
): NativeSessionEvent[] {
  if (!prepended?.length) return live as NativeSessionEvent[];
  if (!live.length) return [...prepended];
  const firstLiveSeq = live[0]!.sequence;
  const lastPrependedSeq = prepended[prepended.length - 1]!.sequence;
  if (lastPrependedSeq < firstLiveSeq) {
    return [...prepended, ...live];
  }
  const liveSeqs = new Set(live.map((event) => event.sequence));
  const uniqueOlder = prepended.filter((event) => !liveSeqs.has(event.sequence));
  if (!uniqueOlder.length) return live as NativeSessionEvent[];
  return dedupeConversationEventsBySequence(uniqueOlder, live);
}

/** Every event a conversation view shows: loaded older pages, filled omissions, then the live tail. */
export function inlineConversationEvents(
  state: Pick<NativeInlineHistory, 'prependedEvents' | 'omittedEvents'> | undefined,
  live: readonly NativeSessionEvent[],
): NativeSessionEvent[] {
  const merged = mergePrependedConversationEvents(state?.prependedEvents, live);
  return state?.omittedEvents?.length
    ? dedupeConversationEventsBySequence(state.omittedEvents, merged)
    : merged;
}

/**
 * Preserve any rows evicted from `previousLive` when `nextLive` advances while `prepended` is
 * active or its first page is loading, so inline loaded history never opens a seam gap as new streaming events arrive.
 */
export function bridgeEvictedEventsIntoPrepended(
  prepended: readonly NativeSessionEvent[] | undefined,
  previousLive: readonly NativeSessionEvent[] | undefined,
  nextLive: readonly NativeSessionEvent[],
  loadingEarlier = false,
): NativeSessionEvent[] | undefined {
  // The first older page ends where the tail began, so rows that leave meanwhile are kept for it.
  if (!prepended?.length && !loadingEarlier) return undefined;
  const nextFirst = nextLive[0]?.sequence;
  if (!previousLive?.length || nextFirst === undefined) return [...(prepended ?? [])];
  const evicted = previousLive.filter((event) => event.sequence < nextFirst);
  if (!evicted.length) return [...(prepended ?? [])];
  const merged = dedupeConversationEventsBySequence(prepended, evicted);
  return merged.length > MAX_PREPENDED_EVENTS ? merged.slice(-MAX_PREPENDED_EVENTS) : merged;
}

/** Lowest event sequence currently loaded inline across `prepended` and live `data.events`. */
export function computeEarliestLoadedSequence(
  data: Pick<NativeConversationReset, 'events' | 'historyBefore' | 'scope'> | undefined,
  prepended?: readonly NativeSessionEvent[],
): number | undefined {
  const prependedFirst = prepended?.[0]?.sequence;
  const liveFirst = data?.events[0]?.sequence;
  if (prependedFirst !== undefined && liveFirst !== undefined) {
    return Math.min(prependedFirst, liveFirst);
  }
  if (prependedFirst !== undefined) return prependedFirst;
  if (liveFirst !== undefined) return liveFirst;
  const scopeStart = data?.scope?.startAfter ?? 0;
  if (data && data.historyBefore > scopeStart) {
    return data.historyBefore + 1;
  }
  return undefined;
}

/** Build a compact summary of the currently loaded history window for banners and the inspector. */
export function buildNativeHistoryWindowSummary(input: {
  data?: Pick<NativeConversationReset, 'events' | 'historyBefore' | 'scope' | 'cursor'>;
  prependedEvents?: readonly NativeSessionEvent[];
  earliestLoadedSequence?: number;
  historyGap?: NativeHistoryGap;
  loadingEarlier?: boolean;
  loadingEarlierProgress?: NativeEarlierLoadProgress;
  earlierError?: string;
  failedEarlierLoad?: NativeEarlierLoadMode;
}): NativeHistoryWindowSummary | undefined {
  const { data, prependedEvents, loadingEarlier = false, earlierError } = input;
  if (!data) return undefined;
  const scopeStart = data.scope?.startAfter ?? 0;
  const earliestLoadedSequence =
    input.earliestLoadedSequence ?? computeEarliestLoadedSequence(data, prependedEvents);
  const totalEvents = Math.max(data.cursor, data.events.at(-1)?.sequence ?? 0);
  const windowed = earliestLoadedSequence !== undefined && earliestLoadedSequence > scopeStart + 1;
  const full = (prependedEvents?.length ?? 0) >= MAX_PREPENDED_EVENTS;
  return {
    scopeStart,
    ...(earliestLoadedSequence !== undefined ? { earliestLoadedSequence } : {}),
    totalEvents,
    windowed,
    loadingEarlier,
    ...(loadingEarlier && input.loadingEarlierProgress
      ? { loadingEarlierProgress: input.loadingEarlierProgress }
      : {}),
    ...(earlierError ? { earlierError } : {}),
    ...(earlierError && input.failedEarlierLoad
      ? { failedEarlierLoad: input.failedEarlierLoad }
      : {}),
    ...(windowed && full ? { atCapacity: true } : {}),
    ...(windowed || (input.historyGap && !full) ? { canLoadAll: true } : {}),
    ...(input.historyGap ? { gap: input.historyGap } : {}),
  };
}

/** How far above the reader older history starts loading, in screens. */
export const LOAD_EARLIER_SCREENS = 1.5;

/** Whether getting near the top loads another page. A failed page waits for the reader's retry. */
export function nativeCanLoadEarlier(
  status: string,
  window: NativeHistoryWindowSummary | null | undefined,
): boolean {
  return Boolean(
    status === 'ready' &&
    window?.windowed &&
    !window.atCapacity &&
    !window.loadingEarlier &&
    !window.earlierError,
  );
}

/** Whether a sequence comes before everything this client has loaded; 0 asks for the start. */
export function isNativeHistoryAbove(
  window: NativeHistoryWindowSummary | undefined,
  sequence: number,
): boolean {
  const { earliestLoadedSequence, windowed } = window ?? {};
  return (
    Boolean(windowed) && earliestLoadedSequence !== undefined && sequence < earliestLoadedSequence
  );
}

/** Why a sequence is not on this client: a jump loads `earlier` history, but not a full view's `gap`. */
export function nativeHistoryMissing(
  window: NativeHistoryWindowSummary,
  sequence: number,
): 'earlier' | 'gap' | undefined {
  const { gap } = window;
  if (gap && sequence > gap.after && sequence <= gap.through)
    return window.canLoadAll ? 'earlier' : 'gap';
  return isNativeHistoryAbove(window, sequence) ? 'earlier' : undefined;
}

/**
 * The load a jump to `sequence` waits for: one page for the start of the session, up to its opening
 * prompt, and everything for a place further in. Nothing when the place is loaded, or never will be.
 */
export function nativeHistoryJumpLoad(
  window: NativeHistoryWindowSummary | undefined,
  sequence: number,
  openingSequence = 0,
): 'window' | 'start' | undefined {
  if (!window || nativeHistoryMissing(window, sequence) !== 'earlier') return undefined;
  const start = Math.max(openingSequence, window.scopeStart + 1);
  return sequence <= start && isNativeHistoryAbove(window, sequence) ? 'window' : 'start';
}

/**
 * A load the reader asked for failed. They can be anywhere in the conversation, so it is said in
 * sight; a page that failed on scrolling up is said where it would have appeared.
 */
export function nativeHistoryRequestFailed(
  window: NativeHistoryWindowSummary | null | undefined,
): boolean {
  return Boolean(
    window?.earlierError && window.failedEarlierLoad && window.failedEarlierLoad !== 'earlier',
  );
}

/** The label of a running load, with how far a load of the whole session is. */
export function nativeHistoryProgressText(window: NativeHistoryWindowSummary): string {
  const progress = window.loadingEarlierProgress;
  if (!progress) return 'Loading…';
  const count = (value: number) => value.toLocaleString('en-US');
  return `Loading ${count(progress.loadedEvents)} / ${count(progress.totalEvents)}…`;
}

/** What to tell the reader where loading stops: the inline cap, or a gap it left. */
export function nativeHistoryLimitText(
  window: NativeHistoryWindowSummary | null | undefined,
): string {
  const { gap, atCapacity, totalEvents = 0, earliestLoadedSequence = 1 } = window ?? {};
  const events = (count: number) => `${count.toLocaleString('en-US')} events`;
  if (gap)
    return `${events(gap.through - gap.after)} in the middle of this session are not loaded.`;
  if (!atCapacity) return '';
  return `The last ${events(totalEvents - earliestLoadedSequence + 1)} are loaded, the most this view keeps.`;
}

type HeldHistory = NativeInlineHistory & { data?: NativeConversationReset };

/**
 * What stays when the live tail moved past events this client never got, as after a long
 * disconnect. Those become the one gap behind a loaded start; pages that do not reach the start go,
 * because nothing would tell the reader about the hole after them. A running load ends: its range
 * is out of date.
 */
function heldPastMissedEvents(previous: HeldHistory, data: NativeConversationReset): HeldHistory {
  const { prependedEvents, historyGap } = previous;
  const scopeStart = data.scope?.startAfter ?? 0;
  if (!prependedEvents?.length || prependedEvents[0]!.sequence > scopeStart + 1) return {};
  const after = historyGap?.after ?? previous.data!.cursor;
  const rows = dedupeConversationEventsBySequence(prependedEvents, previous.data!.events).filter(
    ({ sequence }) => sequence <= after,
  );
  const kept = rows.slice(0, MAX_PREPENDED_EVENTS);
  const lastKept = kept.length < rows.length ? kept.at(-1)!.sequence : after;
  return {
    prependedEvents: kept,
    omittedEvents: previous.omittedEvents?.filter(({ sequence }) => sequence <= lastKept),
    historyGap: { after: lastKept, through: data.historyBefore },
  };
}

/** The inline history that stays valid when the live projection moves to `data`. */
export function carryInlineHistoryState(
  shown: HeldHistory,
  data: NativeConversationReset,
  sameSource: boolean,
  reset = false,
): NativeInlineHistory {
  const missed = sameSource && shown.data && data.historyBefore > shown.data.cursor;
  const previous = missed ? heldPastMissedEvents(shown, data) : shown;
  const prependedEvents = sameSource
    ? bridgeEvictedEventsIntoPrepended(
        previous.prependedEvents,
        previous.data?.events,
        data.events,
        // A reset sends only the newest rows; the older ones this client already holds stay loaded.
        previous.loadingEarlier || (reset && !missed && !previous.data?.omissions?.length),
      )
    : undefined;
  const earliest = computeEarliestLoadedSequence(data, prependedEvents);
  // Text filled into a row that left both lists would show without its start.
  const omittedEvents = sameSource
    ? previous.omittedEvents?.filter((event) => event.sequence >= (earliest ?? 0))
    : undefined;
  const gap = sameSource ? previous.historyGap : undefined;
  return {
    ...(prependedEvents?.length ? { prependedEvents } : {}),
    ...(omittedEvents?.length ? { omittedEvents } : {}),
    earliestLoadedSequence: earliest,
    ...(gap && earliest !== undefined && gap.after >= earliest ? { historyGap: gap } : {}),
    ...(sameSource && previous.loadingEarlier ? { loadingEarlier: true } : {}),
    ...(sameSource && previous.loadingEarlierProgress
      ? { loadingEarlierProgress: previous.loadingEarlierProgress }
      : {}),
    ...(sameSource && previous.earlierError
      ? { earlierError: previous.earlierError, failedEarlierLoad: previous.failedEarlierLoad }
      : {}),
    ...(sameSource && previous.loadingOmitted ? { loadingOmitted: true } : {}),
    ...(sameSource && previous.omittedError ? { omittedError: previous.omittedError } : {}),
  };
}
