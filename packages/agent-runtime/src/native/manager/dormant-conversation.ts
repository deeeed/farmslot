// A settled session's conversation, opened from the end of its journal instead of a full replay.
import {
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeSessionEvent,
} from '@farmslot/protocol';

import { NativeConversationJournal } from '../conversation.js';
import { forEachJournalLineReverseSync } from '../journal-tail.js';

import { snapshotSession } from './conversation-view.js';
import { journalWindow, RETAINED_EVENT_BYTES, RETAINED_EVENTS } from './event-window.js';
import type { JournalEntry, ManagerState, SessionRecord } from './types.js';
import { ensureWindow } from './window-upgrade.js';

/** Dormant sessions whose conversation is open, per manager, least recently opened first. */
const opened = new WeakMap<ManagerState, Set<SessionRecord>>();

/** Conversations kept after their last viewer leaves; reopening one costs a tail read. */
const KEPT_CONVERSATIONS = 8;

/** The journal's last events, up to the window a replayed session keeps in memory. */
function tailEvents(journal: string): NativeSessionEvent[] {
  const reversed: NativeSessionEvent[] = [];
  let bytes = 0;
  forEachJournalLineReverseSync(journal, (line, { trailingFragment }) => {
    // A write still in progress is no event yet.
    if (trailingFragment) return true;
    const { event } = JSON.parse(line) as JournalEntry;
    if (!event) return true;
    bytes += Buffer.byteLength(line);
    if (reversed.length && bytes > RETAINED_EVENT_BYTES) return false;
    reversed.push(event);
    return reversed.length < RETAINED_EVENTS;
  });
  return reversed.reverse();
}

function keepOpened(state: ManagerState, record: SessionRecord): void {
  let records = opened.get(state);
  if (!records) opened.set(state, (records = new Set()));
  records.delete(record);
  records.add(record);
  trimOpened(state, records, record);
}

function trimOpened(state: ManagerState, records: Set<SessionRecord>, latest?: SessionRecord) {
  for (const candidate of [...records]) {
    if (records.size <= KEPT_CONVERSATIONS) break;
    if (candidate === latest) continue;
    // A session replayed meanwhile owns its conversations; `session-hydration` bounds those.
    if (state.dormant.has(candidate)) {
      if ([...candidate.conversations.values()].some((journal) => journal.listenerCount)) continue;
      candidate.conversations.clear();
    }
    records.delete(candidate);
  }
}

/**
 * The conversation of a dormant standalone session, from its journal's tail and saved summary.
 * Undefined when the session is not one, or its snapshot needs the full replay.
 */
export function openDormantConversation(
  state: ManagerState,
  owner: string,
  id: string,
): NativeConversationJournal | undefined {
  const record = state.sessions.get(id);
  const file = record && state.dormant.get(record);
  if (!record || !file || record.info.ownerPrincipalId !== owner || record.info.workerManaged)
    return undefined;
  let journal = record.conversations.get('');
  if (!journal) {
    const window = ensureWindow(state, record, file);
    const { length, commands, analytics, openingPrompt, queuedCount } = window;
    // Only a replayed session lists its queued input, which its viewer can still act on.
    if (queuedCount) return undefined;
    const events = tailEvents(file);
    if ((events.at(-1)?.sequence ?? 0) !== length)
      throw new Error('Native session journal changed since its summary');
    // A first pass merges streamed text and applies the size limits, as live commits do.
    const tail = new NativeConversationJournal(state.conversationGeneration, openingPrompt);
    tail.commit({
      session: snapshotSession({
        ...record,
        analytics,
        eventWindow: journalWindow(file, length),
      }),
      events,
      cursor: length,
      hasMore: false,
      commands: commands.slice(-100),
      pendingRequests: [],
    });
    const initial = tail.resume();
    if (initial.kind !== 'reset') return undefined;
    // The tail counted only its own events; the summary has the whole session's analytics.
    const { analytics: _tailOnly, ...snapshot } = initial.snapshot;
    journal = new NativeConversationJournal(state.conversationGeneration);
    journal.reset({
      ...snapshot,
      ...(hasNativeSessionAnalyticsAccumulatorData(analytics) ? { analytics } : {}),
    });
    journal.onUnviewed = () => {
      const records = opened.get(state);
      if (records) trimOpened(state, records);
    };
    record.conversations.set('', journal);
  }
  keepOpened(state, record);
  return journal;
}
