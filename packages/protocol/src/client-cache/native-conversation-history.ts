import { formatCompactionDividerText } from '../native-session-models/session-analytics-compaction-display.js';
import type {
  NativeConversationReset,
  NativeSessionEvent,
  NativeSessionReadParams,
  NativeSessionReadResult,
  NativeSessionTargetParams,
} from '../rpc/native-session.js';
import type {
  WorkerSessionHistoryDeltaPayload,
  WorkerSessionHistorySnapshot,
} from '../rpc/worker-session-history.js';

import {
  type NativeTimelineEntry,
  nativeTurnChangesText,
  storedNativeHistoryMatches,
} from './native-history.js';

export const DEFAULT_LOAD_EARLIER_LIMIT = 200;
const MAX_READ_PAGE_LIMIT = 500;
const MAX_LOAD_EARLIER_BRIDGE_PAGES = 5;
const MAX_LOAD_FROM_START_PAGES = 40;
const MAX_PREPENDED_EVENTS = 20_000;

export interface NativeHistoryWindowSummary {
  scopeStart: number;
  earliestLoadedSequence?: number;
  totalEvents: number;
  windowed: boolean;
  loadingEarlier: boolean;
  earlierError?: string;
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
 * A reconnect's reset replays events the reader already has (`shown`, from the same source). Each
 * one unchanged stays the object already shown, so timelines reusing rows by event identity
 * re-render none of them.
 */
export function keepShownEvents(
  events: NativeSessionEvent[],
  shown: readonly NativeSessionEvent[] | undefined,
): NativeSessionEvent[] {
  if (!shown?.length) return events;
  const bySequence = new Map(shown.map((event) => [event.sequence, event]));
  return events.map((event) => {
    const old = bySequence.get(event.sequence);
    return old && old.type === event.type && JSON.stringify(old) === JSON.stringify(event)
      ? old
      : event;
  });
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

/**
 * Preserve any rows evicted from `previousLive` when `nextLive` advances while `prepended` is
 * active, so inline loaded history never opens a seam gap as new streaming events arrive.
 */
export function bridgeEvictedEventsIntoPrepended(
  prepended: readonly NativeSessionEvent[] | undefined,
  previousLive: readonly NativeSessionEvent[] | undefined,
  nextLive: readonly NativeSessionEvent[],
): NativeSessionEvent[] | undefined {
  if (!prepended?.length) return undefined;
  const nextFirst = nextLive[0]?.sequence;
  if (!previousLive?.length || nextFirst === undefined) return [...prepended];
  const evicted = previousLive.filter((event) => event.sequence < nextFirst);
  if (!evicted.length) return [...prepended];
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
  loadingEarlier?: boolean;
  earlierError?: string;
}): NativeHistoryWindowSummary | undefined {
  const { data, prependedEvents, loadingEarlier = false, earlierError } = input;
  if (!data) return undefined;
  const scopeStart = data.scope?.startAfter ?? 0;
  const earliestLoadedSequence =
    input.earliestLoadedSequence ?? computeEarliestLoadedSequence(data, prependedEvents);
  const totalEvents = Math.max(data.cursor, data.events.at(-1)?.sequence ?? 0);
  const windowed = earliestLoadedSequence !== undefined && earliestLoadedSequence > scopeStart + 1;
  return {
    scopeStart,
    ...(earliestLoadedSequence !== undefined ? { earliestLoadedSequence } : {}),
    totalEvents,
    windowed,
    loadingEarlier,
    ...(earlierError ? { earlierError } : {}),
  };
}

export interface ConversationEarlierLoadContext {
  target: NativeSessionTargetParams;
  source: Pick<NativeConversationReset, 'session' | 'scope' | 'events' | 'historyBefore'>;
  existingPrepended?: readonly NativeSessionEvent[];
  earliestLoadedSequence?: number;
  readPage: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isCurrent: () => boolean;
}

function assertMatchingHistoricalPage(
  target: NativeSessionTargetParams,
  source: Pick<NativeConversationReset, 'session'>,
  page: NativeSessionReadResult,
): void {
  if (
    !storedNativeHistoryMatches(target, page) ||
    page.session.ownerPrincipalId !== source.session.ownerPrincipalId ||
    page.session.generation !== source.session.generation
  ) {
    throw new Error('Historical page source changed');
  }
}

async function fetchJournalRange(
  ctx: ConversationEarlierLoadContext,
  startAfter: number,
  targetThrough: number,
  maxPages: number,
): Promise<NativeSessionEvent[] | undefined> {
  const collected: NativeSessionEvent[] = [];
  let cursor = startAfter;
  for (let pageCount = 0; pageCount < maxPages && cursor < targetThrough; pageCount++) {
    const remaining = targetThrough - cursor;
    const pageLimit = Math.max(1, Math.min(MAX_READ_PAGE_LIMIT, remaining));
    const page = await ctx.readPage({ ...ctx.target, after: cursor, limit: pageLimit });
    if (!ctx.isCurrent()) return undefined;
    assertMatchingHistoricalPage(ctx.target, ctx.source, page);
    if (!page.events.length) break;
    for (const event of page.events) {
      if (event.sequence > startAfter && event.sequence <= targetThrough) {
        collected.push(event);
      }
    }
    if (page.cursor <= cursor || !page.hasMore) break;
    cursor = page.cursor;
  }
  return collected;
}

/**
 * Load one backward slice (`limit` events, default 200) immediately preceding the earliest loaded
 * event using `native.session.read`. Returns merged prepended events & updated earliest sequence,
 * or `undefined` if cancelled/superseded.
 */
export async function loadEarlierConversationSlice(
  ctx: ConversationEarlierLoadContext,
  rawLimit = DEFAULT_LOAD_EARLIER_LIMIT,
): Promise<{ prependedEvents: NativeSessionEvent[]; earliestLoadedSequence?: number } | undefined> {
  const scopeStart = ctx.source.scope?.startAfter ?? 0;
  const earliest =
    ctx.earliestLoadedSequence ?? computeEarliestLoadedSequence(ctx.source, ctx.existingPrepended);
  if (earliest === undefined || earliest <= scopeStart + 1) {
    return {
      prependedEvents: [...(ctx.existingPrepended ?? [])],
      earliestLoadedSequence: earliest,
    };
  }
  const limit = Math.max(1, Math.min(MAX_READ_PAGE_LIMIT, Math.floor(rawLimit)));
  const targetThrough = earliest - 1;
  const startAfter = Math.max(scopeStart, targetThrough - limit);
  const fetched = await fetchJournalRange(
    ctx,
    startAfter,
    targetThrough,
    MAX_LOAD_EARLIER_BRIDGE_PAGES,
  );
  if (!fetched) return undefined;
  const liveFirst = ctx.source.events[0]?.sequence;
  const olderOnly =
    liveFirst !== undefined ? fetched.filter((event) => event.sequence < liveFirst) : fetched;
  const merged = dedupeConversationEventsBySequence(olderOnly, ctx.existingPrepended);
  const bounded =
    merged.length > MAX_PREPENDED_EVENTS ? merged.slice(-MAX_PREPENDED_EVENTS) : merged;
  return {
    prependedEvents: bounded,
    earliestLoadedSequence: computeEarliestLoadedSequence(ctx.source, bounded),
  };
}

/**
 * Load all journal pages from `scopeStart` up to the earliest currently loaded sequence.
 * Returns merged prepended events & updated earliest sequence, or `undefined` if superseded.
 */
export async function loadConversationFromStart(
  ctx: ConversationEarlierLoadContext,
): Promise<{ prependedEvents: NativeSessionEvent[]; earliestLoadedSequence?: number } | undefined> {
  const scopeStart = ctx.source.scope?.startAfter ?? 0;
  const earliest =
    ctx.earliestLoadedSequence ?? computeEarliestLoadedSequence(ctx.source, ctx.existingPrepended);
  if (earliest === undefined || earliest <= scopeStart + 1) {
    return {
      prependedEvents: [...(ctx.existingPrepended ?? [])],
      earliestLoadedSequence: earliest,
    };
  }
  const fetched = await fetchJournalRange(ctx, scopeStart, earliest - 1, MAX_LOAD_FROM_START_PAGES);
  if (!fetched) return undefined;
  const liveFirst = ctx.source.events[0]?.sequence;
  const olderOnly =
    liveFirst !== undefined ? fetched.filter((event) => event.sequence < liveFirst) : fetched;
  const merged = dedupeConversationEventsBySequence(olderOnly, ctx.existingPrepended);
  const bounded =
    merged.length > MAX_PREPENDED_EVENTS ? merged.slice(0, MAX_PREPENDED_EVENTS) : merged;
  return {
    prependedEvents: bounded,
    earliestLoadedSequence: computeEarliestLoadedSequence(ctx.source, bounded),
  };
}

export interface EarlierHistoryRunnerOptions<
  TState extends {
    status: string;
    data?: NativeConversationReset;
    prependedEvents?: NativeSessionEvent[];
    earliestLoadedSequence?: number;
    loadingEarlier?: boolean;
    earlierError?: string;
  },
> {
  mode: 'earlier' | 'start';
  limit?: number;
  target: NativeSessionTargetParams;
  hasSubscription: boolean;
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  getState: () => TState;
  setState: (next: TState) => void;
  notify: () => void;
  isCurrent: () => boolean;
  onAuthFailure: (error: unknown) => void;
}

function applyLoadedEarlierEvents<
  TState extends {
    data?: NativeConversationReset;
    prependedEvents?: NativeSessionEvent[];
    earliestLoadedSequence?: number;
    loadingEarlier?: boolean;
    earlierError?: string;
  },
>(
  latest: TState,
  fallbackSource: NativeConversationReset,
  loadedEvents: readonly NativeSessionEvent[],
): TState {
  const liveData = latest.data ?? fallbackSource;
  const merged = loadedEvents.length
    ? dedupeConversationEventsBySequence(loadedEvents, latest.prependedEvents)
    : latest.prependedEvents;
  const liveFirst = liveData.events[0]?.sequence;
  const olderOnly =
    merged && liveFirst !== undefined
      ? merged.filter((event) => event.sequence < liveFirst)
      : merged;
  return {
    ...latest,
    prependedEvents: olderOnly?.length ? olderOnly : undefined,
    earliestLoadedSequence: computeEarliestLoadedSequence(liveData, olderOnly),
    loadingEarlier: false,
    earlierError: undefined,
  };
}

function isAuthDenialError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'AUTH_FORBIDDEN' || code === 'AUTH_REQUIRED' || code === 'NOT_FOUND';
}

/** Shared executor for `NativeConversationCache.loadEarlier` and `loadFromStart`. */
export async function runEarlierHistoryLoad<
  TState extends {
    status: string;
    data?: NativeConversationReset;
    prependedEvents?: NativeSessionEvent[];
    earliestLoadedSequence?: number;
    loadingEarlier?: boolean;
    earlierError?: string;
  },
>(options: EarlierHistoryRunnerOptions<TState>): Promise<void> {
  const initial = options.getState();
  if (
    initial.status !== 'ready' ||
    !options.hasSubscription ||
    !options.readPage ||
    !initial.data
  ) {
    throw new Error('Wait for the current conversation before loading earlier history');
  }
  if (initial.loadingEarlier) return;
  const source = initial.data;
  const scopeStart = source.scope?.startAfter ?? 0;
  const earliest =
    initial.earliestLoadedSequence ??
    computeEarliestLoadedSequence(source, initial.prependedEvents);
  if (earliest === undefined || earliest <= scopeStart + 1) return;

  options.setState({ ...initial, loadingEarlier: true, earlierError: undefined });
  options.notify();

  const ctx: ConversationEarlierLoadContext = {
    target: options.target,
    source,
    existingPrepended: initial.prependedEvents,
    earliestLoadedSequence: earliest,
    readPage: options.readPage,
    isCurrent: () => options.isCurrent() && options.getState().loadingEarlier === true,
  };
  try {
    const loaded =
      options.mode === 'start'
        ? await loadConversationFromStart(ctx)
        : await loadEarlierConversationSlice(ctx, options.limit);
    if (!loaded || !ctx.isCurrent()) return;
    options.setState(applyLoadedEarlierEvents(options.getState(), source, loaded.prependedEvents));
    options.notify();
  } catch (error) {
    if (!ctx.isCurrent()) return;
    if (isAuthDenialError(error)) {
      options.onAuthFailure(error);
      return;
    }
    options.setState({
      ...options.getState(),
      loadingEarlier: false,
      earlierError: error instanceof Error ? error.message : String(error),
    });
    options.notify();
  }
}

/** Build timeline entries for standalone `turn.changes`, `approval.resolved`, and `context.compacted` events. */
export function buildStandaloneTimelineEntry(
  event: NativeSessionEvent,
  resolutionText: (
    request: NonNullable<NativeSessionEvent['request']>,
    response: NativeSessionEvent['response'],
  ) => string,
): NativeTimelineEntry | undefined {
  if (
    event.type === 'turn.changes' &&
    event.changes &&
    (event.changes.files.length || event.changes.unavailable)
  ) {
    return {
      key: event.sequence,
      kind: 'changes',
      event,
      text: nativeTurnChangesText(event.changes),
    };
  }
  if (event.type === 'approval.resolved' && event.request) {
    return {
      key: event.sequence,
      kind: 'resolution',
      event,
      text:
        event.data?.automatic === true && event.data?.decision === 'approve'
          ? `Automatically approved${event.data.approvalMode === 'bypass' ? ' (bypass)' : ''}: ${event.request.title}`
          : resolutionText(event.request, event.response),
    };
  }
  if (event.type === 'context.compacted') {
    return {
      key: event.sequence,
      kind: 'compaction',
      event,
      text: formatCompactionDividerText(event.compaction),
    };
  }
  return undefined;
}

export function carryInlineHistoryState<
  TSnapshot extends NativeConversationReset,
  TState extends {
    data?: TSnapshot;
    history?: { after: number; loading: boolean; page?: NativeSessionReadResult; error?: string };
    prependedEvents?: NativeSessionEvent[];
    earliestLoadedSequence?: number;
    loadingEarlier?: boolean;
    earlierError?: string;
  },
>(
  previous: TState,
  data: TSnapshot,
  sameSource: boolean,
): Pick<
  TState,
  'history' | 'prependedEvents' | 'earliestLoadedSequence' | 'loadingEarlier' | 'earlierError'
> {
  const prependedEvents = sameSource
    ? bridgeEvictedEventsIntoPrepended(previous.prependedEvents, previous.data?.events, data.events)
    : undefined;
  return {
    history: sameSource ? previous.history : undefined,
    ...(prependedEvents?.length ? { prependedEvents } : {}),
    earliestLoadedSequence: computeEarliestLoadedSequence(data, prependedEvents),
    ...(sameSource && previous.loadingEarlier ? { loadingEarlier: true } : {}),
    ...(sameSource && previous.earlierError ? { earlierError: previous.earlierError } : {}),
  };
}

/** Legacy completed-message rows keep their original identities. Never turn TUI output into native events. */
export function applyLegacyConversationDelta(
  previous: WorkerSessionHistorySnapshot,
  payload: WorkerSessionHistoryDeltaPayload,
  selection: { slotId?: string; runId?: string },
): WorkerSessionHistorySnapshot {
  if (
    (selection.slotId && payload.slotId !== selection.slotId) ||
    (selection.runId && payload.runId !== selection.runId)
  )
    return previous;
  const retarget = payload.reset === true && !selection.runId && payload.runId !== previous.runId;
  if (
    !retarget &&
    (payload.runId !== previous.runId ||
      payload.role !== previous.role ||
      payload.contextId !== previous.contextId)
  )
    return previous;
  const messages = payload.reset
    ? payload.messages
    : [...previous.messages, ...payload.messages].slice(-300);
  return {
    ...previous,
    runId: payload.runId,
    role: payload.role,
    contextId: payload.contextId,
    runner: payload.runner,
    model: payload.model ?? previous.model,
    runnerSessionPath: payload.runnerSessionPath ?? previous.runnerSessionPath,
    source: payload.source,
    messages,
    cursor: payload.cursor,
    degradedReason: payload.degradedReason,
    generatedAt: payload.generatedAt,
  };
}
