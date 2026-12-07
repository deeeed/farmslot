import {
  accumulateNativeSessionAnalytics,
  extractOpeningPromptFromEvents,
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
} from '@farmslot/protocol';

import { NativeConversationJournal } from '../conversation.js';
import { nativeRunnerDefinitions as adapters } from '../registry.js';

import { toPublicCommandReceipt } from './command-receipts.js';
import type { ManagerState, SessionRecord } from './types.js';

export function snapshotSession(
  record: Pick<SessionRecord, 'info'> &
    Partial<Pick<SessionRecord, 'context' | 'workerLeaseError' | 'reservationError'>>,
): NativeSessionInfo {
  const unavailable = adapters[record.info.runner]?.adapter.resumeUnavailableReason?.(
    record.info.version,
  );
  return {
    ...record.info,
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
>;

function createSeededConversationJournal(
  state: Pick<ManagerState, 'conversationGeneration'>,
  record: ConversationRecordSlice,
  lease: string,
): NativeConversationJournal {
  const scopeStart = lease
    ? (record.workerHistory.read(lease, record.events, [], undefined, 1).scope?.startAfter ?? 0)
    : 0;
  const scopedEvents = scopeStart > 0 ? record.events.slice(scopeStart) : record.events;
  const seededOpeningPrompt = extractOpeningPromptFromEvents(scopedEvents);
  const seededAnalytics = accumulateNativeSessionAnalytics(scopedEvents);
  return new NativeConversationJournal(
    state.conversationGeneration,
    seededOpeningPrompt,
    hasNativeSessionAnalyticsAccumulatorData(seededAnalytics) ? seededAnalytics : undefined,
  );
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
          record.events,
          [...record.pendingRequests.values()],
          journal.sequence || undefined,
          1,
        )
      : {
          session: snapshotSession(record),
          events: [],
          cursor: record.events.length,
          hasMore: false,
          commands: Array.from(record.commands.recentValues(), toPublicCommandReceipt),
          pendingRequests: [...record.pendingRequests.values()],
        };
    page.session = snapshotSession({ info: page.session });
    page.events =
      event &&
      event.sequence > (page.scope?.startAfter ?? 0) &&
      event.sequence <= (page.scope?.endAt ?? page.cursor)
        ? [event]
        : [];
    page.cursor = page.scope?.endAt ?? record.events.length;
    page.hasMore = false;
    journal.commit(page);
  }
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
      record.events,
      [],
      undefined,
      1,
      generation,
    );
    const end = metadata.scope!.endAt;
    let start = end;
    let bytes = 0;
    while (start > metadata.scope!.startAfter && end - start < 128) {
      const size = Buffer.byteLength(JSON.stringify(record.events[start - 1]));
      if (bytes + size > 512 * 1024) break;
      bytes += size;
      start--;
    }
    const page = record.workerHistory.read(
      leaseId,
      record.events,
      [...record.pendingRequests.values()],
      start,
      128,
      generation,
    );
    const scopedEvents = record.events.slice(metadata.scope!.startAfter, metadata.scope!.endAt);
    const openingPrompt =
      start > metadata.scope!.startAfter ? extractOpeningPromptFromEvents(scopedEvents) : undefined;
    const accumulatedAnalytics = accumulateNativeSessionAnalytics(scopedEvents);
    const analytics = hasNativeSessionAnalyticsAccumulatorData(accumulatedAnalytics)
      ? accumulatedAnalytics
      : undefined;
    journal = new NativeConversationJournal(state.conversationGeneration);
    journal.reset({
      ...page,
      session: snapshotSession({ info: page.session }),
      historyBefore: start,
      truncated: start > metadata.scope!.startAfter,
      ...(openingPrompt ? { openingPrompt } : {}),
      ...(analytics ? { analytics } : {}),
    });
    record.conversations.set(key, journal);
  }
  if (!journal) throw new Error('Native conversation history generation is unknown');
  return journal;
}
