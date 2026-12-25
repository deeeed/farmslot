import {
  activeSubagentSummary,
  buildOpeningPromptFromEvent,
  extractOpeningPromptFromEvents,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  liveSessionUsageFromAnalytics,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionOpeningPrompt,
  type NativeSessionReadResult,
} from '@farmslot/protocol';

import { NativeConversationJournal } from '../conversation.js';
import { nativeRunnerDefinitions as adapters } from '../registry.js';
import { noWorkerEvents } from '../worker-history.js';

import { toPublicCommandReceipt } from './command-receipts.js';
import { eventCount, eventPage, eventsBetween, forEachEvent } from './event-window.js';
import { sessionGrowth } from './session-growth.js';
import type { ManagerState, SessionRecord } from './types.js';

export function attachSessionLiveUsage(
  info: NativeSessionInfo,
  analytics: NativeSessionAnalyticsAccumulator | undefined,
): NativeSessionInfo {
  const liveUsage =
    analytics !== undefined
      ? (liveSessionUsageFromAnalytics(analytics, {
          runner: info.runner,
          runnerSessionId: info.nativeSessionId || undefined,
          nativeSessionId: info.id,
          model: info.observedModel ?? info.model ?? null,
        }) ?? undefined)
      : info.liveUsage;
  return liveUsage ? { ...info, liveUsage } : info;
}

export function snapshotSession(
  record: Pick<SessionRecord, 'info'> &
    Partial<
      Pick<
        SessionRecord,
        'context' | 'workerLeaseError' | 'reservationError' | 'analytics' | 'eventWindow'
      >
    >,
): NativeSessionInfo {
  const transport = adapters[record.info.runner];
  const unavailable = transport
    ? transport.adapter.resumeUnavailableReason?.(record.info.version)
    : `This Farmslot version cannot run ${record.info.runner}. The conversation stays readable.`;
  const baseInfo = attachSessionLiveUsage(record.info, record.analytics);
  return {
    ...baseInfo,
    ...sessionGrowth(record),
    ...activeSubagentSummary(record.analytics, record.info.state),
    ...(record.context?.sessionEnvDigest ? { customEnvironment: true } : {}),
    ...(!record.workerLeaseError &&
    !record.reservationError &&
    record.context?.workerLaunchDigest?.startsWith('reviewer-v1:')
      ? { workerLaunchDigest: record.context.workerLaunchDigest }
      : {}),
    capabilities: {
      ...record.info.capabilities,
      // A host property, not the runner's: this host manages any session's queued input.
      cancelQueued: true,
      editQueued: true,
      steerAllQueued: true,
      ...(record.info.workerManaged ? { approvalModes: undefined } : {}),
      ...(unavailable ? { resume: false, resumeUnavailableReason: unavailable } : {}),
    },
  };
}

export type ConversationRecordSlice = Pick<
  SessionRecord,
  'info' | 'events' | 'commands' | 'pendingRequests' | 'workerHistory' | 'conversations'
> &
  Partial<Pick<SessionRecord, 'analytics' | 'eventWindow'>>;

function createSeededConversationJournal(
  state: Pick<ManagerState, 'conversationGeneration'>,
  record: ConversationRecordSlice,
  lease: string,
): NativeConversationJournal {
  const window = lease
    ? record.workerHistory.read(lease, noWorkerEvents, [], undefined, 1)
    : undefined;
  const seeded = scopeSeeds(
    record,
    window?.scope?.startAfter ?? 0,
    eventCount(record),
    window ? window.analytics : record.analytics,
  );
  return new NativeConversationJournal(
    state.conversationGeneration,
    seeded.openingPrompt,
    seeded.analytics,
  );
}

/**
 * The opening prompt and analytics of the events at `(start, end]`. `held` is the accumulator the
 * record already keeps for that scope: when it reaches `end`, only the events up to the first
 * prompt are read. Without it, or when it is behind, every event is streamed.
 */
function scopeSeeds(
  record: ConversationRecordSlice,
  start: number,
  end: number,
  held: NativeSessionAnalyticsAccumulator | undefined,
): { openingPrompt?: NativeSessionOpeningPrompt; analytics?: NativeSessionAnalyticsAccumulator } {
  const current = held?.lastSequence === end ? held : undefined;
  let openingPrompt: NativeSessionOpeningPrompt | undefined;
  let analytics = current;
  forEachEvent(record, start, end, (event) => {
    openingPrompt ??= buildOpeningPromptFromEvent(event);
    if (current) return !openingPrompt;
    const next = foldNativeSessionAnalyticsEvent(analytics, event);
    if (hasNativeSessionAnalyticsAccumulatorData(next)) analytics = next;
    return true;
  });
  return { openingPrompt, ...(analytics ? { analytics } : {}) };
}

export function updateConversation(
  state: Pick<ManagerState, 'conversationGeneration'>,
  record: ConversationRecordSlice,
  event?: NativeSessionEvent,
  metadataChanged = true,
): void {
  if (!event && !metadataChanged) return;
  const lease = record.info.workerLeaseId ?? '';
  const key = lease ? JSON.stringify([lease, record.info.generation]) : '';
  if (!record.conversations.has(key)) {
    record.conversations.set(key, createSeededConversationJournal(state, record, lease));
  }
  for (const [identity, journal] of record.conversations) {
    const previous = journal.metadata;
    if (identity !== key) {
      if (!journal.listenerCount) {
        record.conversations.delete(identity);
        continue;
      }
      // A resumed process can keep its lease. Freeze its predecessor before publishing
      // successor events, just as a released task lease freezes its journal window.
      if (previous && !journal.released)
        journal.commit({
          ...previous,
          events: [],
          pendingRequests: [],
          ...(previous.scope ? { scope: { ...previous.scope, released: true } } : {}),
        });
      continue;
    }
    if (event && !metadataChanged && previous) {
      journal.commit({
        ...previous,
        events: [event],
        cursor: event.sequence,
        ...(previous.scope ? { scope: { ...previous.scope, endAt: event.sequence } } : {}),
      });
      continue;
    }
    const page: NativeSessionReadResult = lease
      ? record.workerHistory.read(
          lease,
          noWorkerEvents,
          [...record.pendingRequests.values()],
          journal.sequence || undefined,
          1,
        )
      : {
          session: snapshotSession(record),
          events: [],
          cursor: eventCount(record),
          hasMore: false,
          commands: Array.from(record.commands.recentValues(), toPublicCommandReceipt),
          pendingRequests: [...record.pendingRequests.values()],
        };
    page.session = snapshotSession({
      info: page.session,
      analytics: lease ? page.analytics : record.analytics,
    });
    page.events =
      event &&
      event.sequence > (page.scope?.startAfter ?? 0) &&
      event.sequence <= (page.scope?.endAt ?? page.cursor)
        ? [event]
        : [];
    page.cursor = page.scope?.endAt ?? eventCount(record);
    page.hasMore = false;
    journal.commit(page);
  }
}

/** The retained events in `(scopeStart, scopeEnd]`; earlier ones are only in the journal. */
function retainedInScope(
  events: NativeSessionEvent[],
  scopeStart: number,
  scopeEnd: number,
): NativeSessionEvent[] {
  if (!events.length || scopeEnd <= scopeStart) return [];
  return events.filter((event) => event.sequence > scopeStart && event.sequence <= scopeEnd);
}

/**
 * Populate the single active conversation journal once after a linear journal replay. Earlier
 * worker lease/generation windows had zero listeners during replay and are built on demand by
 * `openConversation()`. `trimmed` carries what the scope's events no longer retained add to it.
 */
export function hydrateReplayedConversation(
  state: Pick<ManagerState, 'conversationGeneration'>,
  record: ConversationRecordSlice,
  trimmed: {
    openingPrompt?: NativeSessionOpeningPrompt;
    analytics?: NativeSessionAnalyticsAccumulator;
  } = {},
): void {
  const lease = record.info.workerLeaseId ?? '';
  const key = lease ? JSON.stringify([lease, record.info.generation]) : '';
  const page: NativeSessionReadResult = lease
    ? record.workerHistory.read(
        lease,
        noWorkerEvents,
        [...record.pendingRequests.values()],
        undefined,
        1,
        record.info.generation,
      )
    : {
        session: snapshotSession(record),
        events: [],
        cursor: eventCount(record),
        hasMore: false,
        commands: Array.from(record.commands.recentValues(), toPublicCommandReceipt),
        pendingRequests: [...record.pendingRequests.values()],
      };
  const scopeStart = page.scope?.startAfter ?? 0;
  const scopeEnd = page.scope?.endAt ?? eventCount(record);
  const scopedEvents = retainedInScope(record.events, scopeStart, scopeEnd);
  const seedOpeningPrompt =
    trimmed.openingPrompt ??
    (scopedEvents.length > 0 && scopedEvents[0]!.sequence > scopeStart + 1
      ? extractOpeningPromptFromEvents(scopedEvents)
      : undefined);
  const journal = new NativeConversationJournal(
    state.conversationGeneration,
    seedOpeningPrompt,
    trimmed.analytics,
  );
  page.session = snapshotSession({
    info: page.session,
    analytics: lease ? page.analytics : record.analytics,
  });
  page.events = scopedEvents;
  page.cursor = page.scope?.endAt ?? eventCount(record);
  page.hasMore = false;
  journal.commit(page);
  record.conversations.set(key, journal);
}

export function openConversation(
  state: Pick<ManagerState, 'conversationGeneration'>,
  record: SessionRecord,
  leaseId?: string,
  generation?: string,
): NativeConversationJournal {
  if (
    Boolean(record.info.workerManaged) !== Boolean(leaseId) ||
    Boolean(leaseId) !== Boolean(generation)
  )
    throw new Error('Worker conversations require their pinned history lease and generation');
  if (record.workerLeaseError) throw record.workerLeaseError;
  const key = leaseId ? JSON.stringify([leaseId, generation]) : '';
  let journal = record.conversations.get(key);
  if (!journal && leaseId && generation) {
    const metadata = record.workerHistory.read(
      leaseId,
      noWorkerEvents,
      [],
      undefined,
      1,
      generation,
    );
    const { startAfter, endAt: end } = metadata.scope!;
    // The last 128 events of the window, within 512 KiB.
    const tail = eventsBetween(record, Math.max(startAfter, end - 128), end);
    let start = end;
    let bytes = 0;
    for (let index = tail.length - 1; index >= 0; index--) {
      const size = Buffer.byteLength(JSON.stringify(tail[index]));
      if (bytes + size > 512 * 1024) break;
      bytes += size;
      start--;
    }
    const page = record.workerHistory.read(
      leaseId,
      (after, last, limit) => eventPage(record, after, last, limit),
      [...record.pendingRequests.values()],
      start,
      128,
      generation,
    );
    const seeds = scopeSeeds(record, startAfter, end, metadata.analytics);
    const openingPrompt = start > startAfter ? seeds.openingPrompt : undefined;
    const analytics = seeds.analytics;
    journal = new NativeConversationJournal(state.conversationGeneration);
    journal.reset({
      ...page,
      session: snapshotSession({ info: page.session, analytics }),
      historyBefore: start,
      truncated: start > startAfter,
      ...(openingPrompt ? { openingPrompt } : {}),
      ...(analytics ? { analytics } : {}),
    });
    record.conversations.set(key, journal);
  }
  if (!journal) throw new Error('Native conversation history generation is unknown');
  return journal;
}
