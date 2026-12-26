// Replaying a session journal into its record, with a bounded event window.
import {
  buildOpeningPromptFromEvent,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionOpeningPrompt,
} from '@farmslot/protocol';

import type { NativeConversationJournal } from '../conversation.js';
import { journalProcesses, type ProcessJournalEntry } from '../process-tree.js';
import { forEachJournalLineSync } from '../storage.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { hydrateReplayedConversation } from './conversation-view.js';
import { eventCount, retainEvent } from './event-window.js';
import { hydratedOf } from './session-hydration.js';
import { dormantWindows, keepTurnIndex, TurnIndex } from './turn-window.js';
import {
  type FileRestoreState,
  type JournalEntry,
  type ManagerState,
  NativeCommandReceipts,
  type SessionRecord,
} from './types.js';

/** Replay a dormant session's journal into its record, the first time anything reads it. */
export function hydrateRecord(
  state: ManagerState,
  record: SessionRecord,
  { pin = true }: { pin?: boolean } = {},
): SessionRecord {
  // A caller that replays a session itself holds it across its own awaits; it is evictable again
  // once read plainly. A write replays an evicted session without holding it.
  if (pin) hydratedOf(state).delete(record);
  const journal = state.dormant.get(record);
  if (!journal) return record;
  const replayed = replayJournal(state, journal);
  if (!replayed || replayed.info.id !== record.info.id)
    throw new Error('Native session journal changed since its summary');
  state.dormant.delete(record);
  dormantWindows.delete(record);
  // Viewers of a conversation opened while dormant keep following that one.
  const viewed = [...record.conversations].filter(([, journal]) => journal.listenerCount);
  Object.assign(record, replayed);
  for (const [key, journal] of viewed) record.conversations.set(key, journal);
  state.persisted.set(record, state.persisted.get(replayed)!);
  return record;
}

/**
 * An entry marked `sameAvailableCommands` leaves out the command catalog its session kept, so a
 * long session doesn't repeat it in every snapshot. Any other info is whole, as older hosts wrote
 * every one: there a missing catalog means none.
 */
export function restoreJournalInfo(
  entry: Pick<JournalEntry, 'info' | 'sameAvailableCommands'> & { info: NativeSessionInfo },
  previous: NativeSessionInfo | undefined,
): NativeSessionInfo {
  return entry.sameAvailableCommands && previous?.availableCommands
    ? { ...entry.info, availableCommands: previous.availableCommands }
    : entry.info;
}

/** What the trimmed part of the current conversation scope contributes to its journal. */
interface TrimmedScope {
  start: number;
  identity: string;
  openingPrompt?: NativeSessionOpeningPrompt;
  analytics?: NativeSessionAnalyticsAccumulator;
}

function observeScope(scope: TrimmedScope, info: NativeSessionInfo, count: number): void {
  // A standalone conversation spans the whole session; a worker's starts with its lease window.
  const identity = info.workerLeaseId ? JSON.stringify([info.workerLeaseId, info.generation]) : '';
  if (identity === scope.identity) return;
  scope.identity = identity;
  if (!identity) return;
  scope.start = count;
  scope.openingPrompt = scope.analytics = undefined;
}

function foldTrimmed(scope: TrimmedScope, dropped: NativeSessionEvent[]): void {
  for (const event of dropped) {
    if (event.sequence <= scope.start) continue;
    scope.openingPrompt ??= buildOpeningPromptFromEvent(event);
    const next = foldNativeSessionAnalyticsEvent(scope.analytics, event);
    if (hasNativeSessionAnalyticsAccumulatorData(next)) scope.analytics = next;
  }
}

/** Replay one journal into a record, recording what was persisted; undefined for an empty one. */
export function replayJournal(state: ManagerState, path: string): SessionRecord | undefined {
  let info: NativeSessionInfo | undefined;
  let context: Record<string, string> | undefined;
  let fileRestore: FileRestoreState | undefined;
  const processEntries: ProcessJournalEntry[] = [];
  let pending: NativeSessionEvent[] = [];
  const commands = new NativeCommandReceipts();
  const retained: Pick<SessionRecord, 'events' | 'eventWindow'> = { events: [] };
  let analytics: NativeSessionAnalyticsAccumulator | undefined;
  const workerHistory = new NativeWorkerHistory();
  const conversations = new Map<string, NativeConversationJournal>();
  const scope: TrimmedScope = { start: 0, identity: '' };
  let gracefulHostStop = false;
  const index = new TurnIndex();
  const lines = forEachJournalLineSync(path, (line) => {
    const entry = JSON.parse(line) as JournalEntry;
    if (entry.info) {
      entry.info = restoreJournalInfo({ ...entry, info: entry.info }, info);
      observeScope(scope, entry.info, eventCount(retained));
    }
    if (entry.info || entry.processes !== undefined || entry.processesAdded) {
      processEntries.push({
        ...(entry.info ? { info: { generation: entry.info.generation } } : {}),
        ...(entry.processes !== undefined ? { processes: entry.processes } : {}),
        ...(entry.processesAdded ? { processesAdded: entry.processesAdded } : {}),
      });
    }
    workerHistory.observe(entry);
    info = entry.info ?? info;
    context = entry.context ?? context;
    if (entry.fileRestore)
      fileRestore = Object.keys(entry.fileRestore).length ? entry.fileRestore : undefined;
    pending = entry.pending ?? pending;
    for (const command of entry.commands ?? []) commands.set(command.commandId, command);
    if (entry.event) {
      index.add(entry.event, commands);
      foldTrimmed(scope, retainEvent(retained, path, entry.event, Buffer.byteLength(line)));
      const next = foldNativeSessionAnalyticsEvent(analytics, entry.event);
      if (hasNativeSessionAnalyticsAccumulatorData(next)) analytics = next;
    }
    if (entry.gracefulHostStop === true) gracefulHostStop = true;
    else if (entry.info !== undefined || entry.event !== undefined) gracefulHostStop = false;
  });
  if (!lines) return undefined;
  if (!info || !context) throw new Error('Native journal has no durable session identity');
  if (info.executionNodeId !== state.executionNodeId)
    throw new Error('Native journal belongs to another execution node');
  keepTurnIndex(retained.events, index);
  const processes = journalProcesses(processEntries);
  const pendingRequests = new Map(pending.map((event) => [event.request!.id, event]));
  const record: SessionRecord = {
    workerHistory,
    conversations,
    info,
    context,
    ...(fileRestore ? { fileRestore } : {}),
    processes,
    commands,
    ...retained,
    ...(analytics ? { analytics } : {}),
    pendingRequests,
    sending: false,
    ...(gracefulHostStop ? { gracefulHostStop: true } : {}),
  };
  hydrateReplayedConversation(state, record, scope);
  state.persisted.set(record, {
    info: JSON.stringify(info),
    context: JSON.stringify(context),
    fileRestore: fileRestore && JSON.stringify(fileRestore),
    processes,
    pending: JSON.stringify(pending),
    commands: new Map([...commands].map(([id, command]) => [id, JSON.stringify(command)])),
    availableCommands: JSON.stringify(info.availableCommands),
  });
  return record;
}
