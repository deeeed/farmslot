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
  type NativeEarlierLoadMode,
  type NativeEarlierLoadProgress,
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

export interface ConversationEarlierLoadContext {
  target: NativeSessionTargetParams;
  source: Pick<NativeConversationReset, 'session' | 'scope' | 'events' | 'historyBefore'>;
  readPage: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isCurrent: () => boolean;
}

/** The load that owns a conversation's inline history; a cancelled or newer load replaces it. */
export interface EarlierLoadSlot {
  owner?: { mode: NativeEarlierLoadMode };
}

/** What the reader asked for goes before what scrolling started, and all of it before a part. */
const LOAD_RANK: Readonly<Record<NativeEarlierLoadMode, number>> = {
  earlier: 0,
  window: 1,
  start: 2,
};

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

/** Journal events after `startAfter`, and the sequence up to which every one of them was read. */
export async function fetchJournalRange(
  ctx: Pick<ConversationEarlierLoadContext, 'target' | 'source' | 'readPage' | 'isCurrent'>,
  startAfter: number,
  targetThrough: number,
  maxPages = Infinity,
): Promise<{ events: NativeSessionEvent[]; through: number } | undefined> {
  const events: NativeSessionEvent[] = [];
  let through = startAfter;
  // The host cuts pages by size too, so a page can hold far fewer events than asked for.
  for (
    let page = 0;
    page < maxPages && through < targetThrough && events.length < MAX_PREPENDED_EVENTS;
    page += 1
  ) {
    const limit = Math.min(MAX_READ_PAGE_LIMIT, targetThrough - through);
    const result = await ctx.readPage({ ...ctx.target, after: through, limit });
    if (!ctx.isCurrent()) return undefined;
    assertMatchingHistoricalPage(ctx.target, ctx.source, result);
    for (const event of result.events)
      if (event.sequence > startAfter && event.sequence <= targetThrough) events.push(event);
    if (!result.hasMore) through = targetThrough;
    else if (result.cursor > through) through = Math.min(result.cursor, targetThrough);
    else break;
  }
  return { events, through };
}

type InlineState = NativeInlineHistory & { status: string; data?: NativeConversationReset };

export interface EarlierHistoryRunnerOptions<TState extends InlineState> {
  mode: NativeEarlierLoadMode;
  limit?: number;
  target: NativeSessionTargetParams;
  hasSubscription: boolean;
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  getState: () => TState;
  setState: (next: TState) => void;
  notify: () => void;
  isCurrent: () => boolean;
  onAuthFailure: (error: unknown) => void;
  load: EarlierLoadSlot;
}

const pageLimit = (limit = DEFAULT_LOAD_EARLIER_LIMIT) =>
  Math.max(1, Math.min(MAX_READ_PAGE_LIMIT, Math.floor(limit)));

const stoppedShort = () => new Error('The session history stopped short');

/** What a load that ended leaves: its rows, and no trace of it running. */
const IDLE = {
  loadingEarlier: false,
  loadingEarlierProgress: undefined,
  earlierError: undefined,
  failedEarlierLoad: undefined,
} satisfies NativeInlineHistory;

/** Adds rows to what is inline now, which the live tail may have changed since the read began. */
function withOlderRows<TState extends InlineState>(
  latest: TState,
  rows: readonly NativeSessionEvent[],
  historyGap: NativeHistoryGap | undefined,
): TState {
  const merged = dedupeConversationEventsBySequence(rows, latest.prependedEvents);
  const liveFirst = latest.data?.events[0]?.sequence ?? Infinity;
  const older = merged.filter((event) => event.sequence < liveFirst);
  return {
    ...latest,
    prependedEvents: older.length ? older : undefined,
    earliestLoadedSequence: computeEarliestLoadedSequence(latest.data, older),
    historyGap,
  };
}

/** Loads the `limit` events right before the earliest loaded one. */
async function loadSliceBefore<TState extends InlineState>(
  options: EarlierHistoryRunnerOptions<TState>,
  ctx: ConversationEarlierLoadContext,
  range: NativeHistoryGap,
): Promise<void> {
  const startAfter = Math.max(range.after, range.through - pageLimit(options.limit));
  const fetched = await fetchJournalRange(ctx, startAfter, range.through);
  if (!fetched) return;
  // Showing the part that came would hide the hole between it and the loaded rows.
  if (fetched.through < range.through) throw stoppedShort();
  const next = withOlderRows(options.getState(), fetched.events, undefined);
  const bounded = next.prependedEvents?.slice(-MAX_PREPENDED_EVENTS);
  options.setState({
    ...next,
    ...IDLE,
    prependedEvents: bounded,
    earliestLoadedSequence: computeEarliestLoadedSequence(next.data, bounded),
  });
  options.notify();
}

/** Past the cap the start and the live tail stay loaded, with one gap between them. */
function cappedFromStart<TState extends InlineState>(
  latest: TState,
  head: readonly NativeSessionEvent[],
  through: number,
  range: NativeHistoryGap,
): TState {
  const next = withOlderRows(latest, head, undefined);
  // Rows loaded before stay only where the read reached them, so there is never a second gap.
  const kept = through >= range.through ? (next.prependedEvents ?? []) : head;
  const bounded = kept.slice(0, MAX_PREPENDED_EVENTS);
  const after = bounded.length < kept.length ? bounded.at(-1)!.sequence : through;
  const gapThrough = (latest.data?.events[0]?.sequence ?? range.through + 1) - 1;
  return {
    ...next,
    prependedEvents: bounded,
    earliestLoadedSequence: computeEarliestLoadedSequence(latest.data, bounded),
    historyGap: after < gapThrough ? { after, through: gapThrough } : undefined,
  };
}

/** Events of the session that are here once everything up to `through` is read. */
function loadProgress(
  state: InlineState,
  through: number,
  range: NativeHistoryGap,
): NativeEarlierLoadProgress {
  const scopeStart = state.data?.scope?.startAfter ?? 0;
  const totalEvents = Math.max(0, (state.data?.cursor ?? 0) - scopeStart);
  return { loadedEvents: Math.max(0, totalEvents - (range.through - through)), totalEvents };
}

/** Reads forward through `range`, showing each page as it arrives, for at most `maxPages`. */
async function loadForward<TState extends InlineState>(
  options: EarlierHistoryRunnerOptions<TState>,
  ctx: ConversationEarlierLoadContext,
  unloaded: NativeHistoryGap,
  maxPages: number,
): Promise<void> {
  let range = unloaded;
  const head = (options.getState().prependedEvents ?? []).filter(
    (event) => event.sequence <= range.after,
  );
  let through = range.after;
  const room = range.through - range.after;
  // One page asks for a little more when that leaves no small gap behind.
  const single = room <= MAX_READ_PAGE_LIMIT && room <= 2 * pageLimit(options.limit);
  const limit = maxPages > 1 || single ? MAX_READ_PAGE_LIMIT : pageLimit(options.limit);
  for (let page = 1; ; page += 1) {
    const targetThrough = Math.min(range.through, through + limit);
    const fetched = await fetchJournalRange(ctx, through, targetThrough, 1);
    if (!fetched) return;
    if (fetched.through <= through) throw stoppedShort();
    head.push(...fetched.events);
    through = fetched.through;
    const done =
      page >= maxPages || through >= range.through || head.length >= MAX_PREPENDED_EVENTS;
    const latest = options.getState();
    const gap =
      head.length && through < range.through
        ? { after: through, through: range.through }
        : undefined;
    let shown = withOlderRows(latest, fetched.events, gap);
    if ((shown.prependedEvents?.length ?? 0) > MAX_PREPENDED_EVENTS) {
      shown = cappedFromStart(latest, head, through, range);
      // Rows it dropped from behind the gap are read again, unless the view is full before that.
      if (shown.historyGap) range = { ...range, through: shown.historyGap.through };
    }
    options.setState({
      ...shown,
      ...(done ? IDLE : { loadingEarlierProgress: loadProgress(latest, through, range) }),
    });
    options.notify();
    if (done) return;
  }
}

/** The journal range a load may read, or nothing when it is here already. */
function unloadedRange(state: InlineState, mode: NativeEarlierLoadMode) {
  const scopeStart = state.data?.scope?.startAfter ?? 0;
  const earliest =
    state.earliestLoadedSequence ??
    computeEarliestLoadedSequence(state.data, state.prependedEvents);
  const full = (state.prependedEvents?.length ?? 0) >= MAX_PREPENDED_EVENTS;
  if (earliest !== undefined && earliest > scopeStart + 1) {
    // Another older page would be evicted as soon as it loaded.
    if (mode === 'earlier' && full) return undefined;
    // A full view can evict the start before a gap; reading past both keeps it at one gap.
    return { after: scopeStart, through: state.historyGap?.through ?? earliest - 1 };
  }
  return mode === 'start' && !full ? state.historyGap : undefined;
}

export function isAuthDenialError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'AUTH_FORBIDDEN' || code === 'AUTH_REQUIRED' || code === 'NOT_FOUND';
}

/** Shared executor for `loadEarlier`, `loadStartWindow` and `loadFromStart`. */
export async function runEarlierHistoryLoad<TState extends InlineState>(
  options: EarlierHistoryRunnerOptions<TState>,
): Promise<void> {
  const { mode, load } = options;
  const initial = options.getState();
  const source = initial.data;
  if (initial.status !== 'ready' || !options.hasSubscription || !options.readPage || !source) {
    throw new Error('Wait for the current conversation before loading earlier history');
  }
  if (initial.loadingEarlier && LOAD_RANK[mode] <= LOAD_RANK[load.owner?.mode ?? 'start']) return;
  const range = unloadedRange(initial, mode);
  if (!range) return;

  const owner = { mode };
  load.owner = owner;
  options.setState({
    ...initial,
    ...IDLE,
    loadingEarlier: true,
    ...(mode === 'start'
      ? { loadingEarlierProgress: loadProgress(initial, range.after, range) }
      : {}),
  });
  options.notify();

  const ctx: ConversationEarlierLoadContext = {
    target: options.target,
    source,
    readPage: options.readPage,
    isCurrent: () =>
      load.owner === owner && options.isCurrent() && options.getState().loadingEarlier === true,
  };
  try {
    if (mode === 'earlier') await loadSliceBefore(options, ctx, range);
    else await loadForward(options, ctx, range, mode === 'start' ? Infinity : 1);
  } catch (error) {
    if (!ctx.isCurrent()) return;
    if (isAuthDenialError(error)) {
      options.onAuthFailure(error);
      return;
    }
    options.setState({
      ...options.getState(),
      ...IDLE,
      earlierError: error instanceof Error ? error.message : String(error),
      failedEarlierLoad: mode,
    });
    options.notify();
  }
}

/** Stops the running load. The pages it showed stay, and the page on its way is dropped. */
export function cancelEarlierHistoryLoad<TState extends InlineState>(
  options: Pick<EarlierHistoryRunnerOptions<TState>, 'getState' | 'setState' | 'notify' | 'load'>,
): void {
  options.load.owner = undefined;
  const state = options.getState();
  if (!state.loadingEarlier) return;
  options.setState({ ...state, ...IDLE });
  options.notify();
}

/** Build timeline entries for standalone `turn.changes`, `files.restored`, `approval.resolved`, and `context.compacted` events. */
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
  if (event.type === 'files.restored' && event.changes) {
    const text = nativeTurnChangesText(
      event.changes,
      event.data?.undo ? 'Undid the restore of' : 'Restored',
    );
    return {
      key: event.sequence,
      kind: 'changes',
      event,
      text: event.data?.incomplete ? `${text} · Some files may not have been put back` : text,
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
