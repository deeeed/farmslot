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
  computeEarliestLoadedSequence,
  dedupeConversationEventsBySequence,
  MAX_PREPENDED_EVENTS,
  type NativeHistoryGap,
  type NativeInlineHistory,
} from './native-conversation-window.js';
import {
  type NativeTimelineEntry,
  nativeTurnChangesText,
  storedNativeHistoryMatches,
} from './native-history.js';

export const DEFAULT_LOAD_EARLIER_LIMIT = 200;
const MAX_READ_PAGE_LIMIT = 500;
const MAX_LOAD_EARLIER_BRIDGE_PAGES = 5;
const MAX_LOAD_FROM_START_PAGES = 40;
export interface ConversationEarlierLoadContext {
  target: NativeSessionTargetParams;
  source: Pick<NativeConversationReset, 'session' | 'scope' | 'events' | 'historyBefore'>;
  existingPrepended?: readonly NativeSessionEvent[];
  earliestLoadedSequence?: number;
  readPage: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isCurrent: () => boolean;
}

interface LoadedInlineHistory {
  prependedEvents: NativeSessionEvent[];
  earliestLoadedSequence?: number;
  historyGap?: NativeHistoryGap;
}

export function assertMatchingHistoricalPage(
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

export async function fetchJournalRange(
  ctx: Pick<ConversationEarlierLoadContext, 'target' | 'source' | 'readPage' | 'isCurrent'>,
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
): Promise<LoadedInlineHistory | undefined> {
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
): Promise<LoadedInlineHistory | undefined> {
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
  // Past the cap the start and the live tail are loaded, not what lies between them.
  const last = bounded.at(-1)?.sequence;
  const through = (liveFirst ?? earliest) - 1;
  return {
    prependedEvents: bounded,
    earliestLoadedSequence: computeEarliestLoadedSequence(ctx.source, bounded),
    ...(bounded.length < merged.length && last !== undefined && last < through
      ? { historyGap: { after: last, through } }
      : {}),
  };
}

export interface EarlierHistoryRunnerOptions<
  TState extends NativeInlineHistory & { status: string; data?: NativeConversationReset },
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
  TState extends NativeInlineHistory & { data?: NativeConversationReset },
>(latest: TState, source: NativeConversationReset, loaded: LoadedInlineHistory): TState {
  const liveData = latest.data ?? source;
  // `loaded` already holds what was inline when the read began; only rows the live tail evicted
  // during the read are missing from it.
  const sourceFirst = source.events[0]?.sequence ?? 0;
  const evicted = latest.prependedEvents?.filter((event) => event.sequence >= sourceFirst);
  const merged = dedupeConversationEventsBySequence(loaded.prependedEvents, evicted);
  const liveFirst = liveData.events[0]?.sequence;
  const olderOnly =
    liveFirst !== undefined ? merged.filter((event) => event.sequence < liveFirst) : merged;
  return {
    ...latest,
    prependedEvents: olderOnly.length ? olderOnly : undefined,
    earliestLoadedSequence: computeEarliestLoadedSequence(liveData, olderOnly),
    historyGap: loaded.historyGap ?? latest.historyGap,
    loadingEarlier: false,
    earlierError: undefined,
  };
}

export function isAuthDenialError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'AUTH_FORBIDDEN' || code === 'AUTH_REQUIRED' || code === 'NOT_FOUND';
}

/** Shared executor for `NativeConversationCache.loadEarlier` and `loadFromStart`. */
export async function runEarlierHistoryLoad<
  TState extends NativeInlineHistory & { status: string; data?: NativeConversationReset },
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
  // Another older page would be evicted as soon as it loaded.
  if (options.mode === 'earlier' && (initial.prependedEvents?.length ?? 0) >= MAX_PREPENDED_EVENTS)
    return;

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
    options.setState(applyLoadedEarlierEvents(options.getState(), source, loaded));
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
