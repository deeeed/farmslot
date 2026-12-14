import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionArchiveReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import type { NativeConversationJournal } from '../conversation.js';
import { journalProcesses, type ProcessJournalEntry } from '../process-tree.js';
import { durableWrite, forEachJournalLineSync, privateDirectory, readJson } from '../storage.js';
import { NativeWorkerHistory } from '../worker-history.js';

import {
  attachSessionLiveUsage,
  hydrateReplayedConversation,
  updateConversation,
} from './conversation-view.js';
import { indexSessionWait } from './session-waits.js';
import { dormantWindows, type SavedWindow, savedWindow, TurnIndex } from './turn-window.js';
import {
  isEndedState,
  isSettledState,
  type JournalEntry,
  type ManagerState,
  NativeCommandReceipts,
  type SessionRecord,
} from './types.js';

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function archiveDirectory(state: Pick<ManagerState, 'root'>): string {
  return join(dirname(state.root), 'archive');
}

export function summaryPath(state: Pick<ManagerState, 'root'>, journal: string): string {
  return join(state.root, 'summaries', `${basename(journal, '.journal')}.json`);
}

function createDormantSessionRecord(
  state: ManagerState,
  journal: string,
  info: NativeSessionInfo,
  context: Record<string, string>,
): SessionRecord {
  const record: SessionRecord = {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info,
    context,
    commands: new NativeCommandReceipts(),
    events: [],
    pendingRequests: new Map(),
    sending: false,
  };
  state.dormant.set(record, journal);
  return record;
}

/**
 * A settled session (closed or failed, its process confirmed stopped, nothing pending) needs
 * only its identity until something reads it, so host startup records that summary instead of
 * replaying the whole journal on every start.
 */
export function writeSummary(state: ManagerState, record: SessionRecord, journal: string): void {
  if (!isSettledState(record.info, record.pendingRequests.size) || !existsSync(journal)) return;
  privateDirectory(join(state.root, 'summaries'));
  durableWrite(summaryPath(state, journal), {
    version: 1,
    journalBytes: statSync(journal).size,
    info: attachSessionLiveUsage(record.info, record.analytics),
    context: record.context,
    window: record.info.workerManaged
      ? undefined
      : (dormantWindows.get(record) ?? savedWindow(record)),
  });
}

/** The summary record of a settled session whose journal is unchanged since it was written. */
export function dormantRecord(state: ManagerState, journal: string): SessionRecord | undefined {
  const file = summaryPath(state, journal);
  if (!existsSync(file)) return undefined;
  let summary: {
    version?: number;
    window?: SavedWindow;
    journalBytes?: number;
    info?: NativeSessionInfo;
    context?: Record<string, string>;
  };
  try {
    summary = readJson(file);
  } catch (error) {
    // An unreadable or torn summary only costs a full replay of its journal, which is the
    // authority; anything else (a foreign or unsafe file) still stops the host.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  const { info, context } = summary;
  if (
    summary.version !== 1 ||
    summary.journalBytes !== statSync(journal).size ||
    !info ||
    !context ||
    info.id !== basename(journal, '.journal') ||
    !isSettledState(info, 0)
  )
    return undefined;
  if (info.executionNodeId !== state.executionNodeId)
    throw new Error('Native journal belongs to another execution node');
  const record = createDormantSessionRecord(state, journal, info, context);
  if (summary.window?.version === 2) dormantWindows.set(record, summary.window);
  return record;
}

export type JournalScanResult =
  | { status: 'empty' }
  | { status: 'settled'; record: SessionRecord }
  | { status: 'unsettled' };

// Index turn boundaries during the existing scan without building conversation projections.
export function scanSettledJournalSummary(state: ManagerState, path: string): JournalScanResult {
  let info: NativeSessionInfo | undefined;
  let context: Record<string, string> | undefined;
  let pending: NativeSessionEvent[] = [];
  let index = new TurnIndex();
  const commands = new NativeCommandReceipts();
  let first: NativeSessionEvent | undefined;
  let analytics: NativeSessionAnalyticsAccumulator | undefined;
  const lines = forEachJournalLineSync(path, (line) => {
    const entry = JSON.parse(line) as JournalEntry;
    if (entry.info !== undefined) info = entry.info;
    if (entry.context !== undefined) context = entry.context;
    if (entry.pending !== undefined) pending = entry.pending;
    if (!info?.workerManaged)
      for (const command of entry.commands ?? []) commands.set(command.commandId, command);
    if (entry.event) {
      first ??= entry.event;
      index.add(entry.event, commands);
      analytics = foldNativeSessionAnalyticsEvent(analytics, entry.event);
    }
  });
  if (!lines) return { status: 'empty' };
  if (!info || !context) throw new Error('Native journal has no durable session identity');
  if (info.executionNodeId !== state.executionNodeId)
    throw new Error('Native journal belongs to another execution node');
  if (!isSettledState(info, pending.length) || info.id !== basename(path, '.journal')) {
    return { status: 'unsettled' };
  }
  // Reindex only if a later receipt changed a potential boundary. Never retain earlier tool payloads.
  if (index.needsReplay(commands)) {
    index = new TurnIndex();
    forEachJournalLineSync(path, (line) => {
      const { event } = JSON.parse(line) as JournalEntry;
      if (event) index.add(event, commands);
    });
  }
  const summaryInfo = attachSessionLiveUsage(info, analytics);
  const record = createDormantSessionRecord(state, path, summaryInfo, context);
  if (!info.workerManaged)
    dormantWindows.set(
      record,
      savedWindow({ info, commands, analytics, events: first ? [first] : [] }, index),
    );
  writeSummary(state, record, path);
  return { status: 'settled', record };
}

// Upgrade a pre-window summary only when its session is opened, never during inventory reads.
export function ensureWindow(state: ManagerState, record: SessionRecord, file: string) {
  if (dormantWindows.has(record)) return;
  const scan = scanSettledJournalSummary(state, file);
  const window =
    scan.status === 'settled' &&
    scan.record.info.ownerPrincipalId === record.info.ownerPrincipalId &&
    dormantWindows.get(scan.record);
  if (!window) throw new Error('Native journal changed since its summary');
  dormantWindows.set(record, window);
}

/** Replay a dormant session's journal into its record, the first time anything reads it. */
export function hydrateRecord(state: ManagerState, record: SessionRecord): SessionRecord {
  const journal = state.dormant.get(record);
  if (!journal) return record;
  const replayed = replayJournal(state, journal);
  if (!replayed || replayed.info.id !== record.info.id)
    throw new Error('Native session journal changed since its summary');
  state.dormant.delete(record);
  dormantWindows.delete(record);
  Object.assign(record, replayed);
  state.persisted.set(record, state.persisted.get(replayed)!);
  return record;
}

/** Replay one journal into a record, recording what was persisted; undefined for an empty one. */
export function replayJournal(state: ManagerState, path: string): SessionRecord | undefined {
  let info: NativeSessionInfo | undefined;
  let context: Record<string, string> | undefined;
  const processEntries: ProcessJournalEntry[] = [];
  let pending: NativeSessionEvent[] = [];
  const commands = new NativeCommandReceipts();
  const events: NativeSessionEvent[] = [];
  let analytics: NativeSessionAnalyticsAccumulator | undefined;
  const workerHistory = new NativeWorkerHistory();
  const conversations = new Map<string, NativeConversationJournal>();
  let gracefulHostStop = false;
  const lines = forEachJournalLineSync(path, (line) => {
    const entry = JSON.parse(line) as JournalEntry;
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
    pending = entry.pending ?? pending;
    for (const command of entry.commands ?? []) commands.set(command.commandId, command);
    if (entry.event) {
      events.push(entry.event);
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
  const processes = journalProcesses(processEntries);
  const pendingRequests = new Map(pending.map((event) => [event.request!.id, event]));
  const record: SessionRecord = {
    workerHistory,
    conversations,
    info,
    context,
    processes,
    commands,
    events,
    ...(analytics ? { analytics } : {}),
    pendingRequests,
    sending: false,
    ...(gracefulHostStop ? { gracefulHostStop: true } : {}),
  };
  hydrateReplayedConversation(state, record);
  state.persisted.set(record, {
    info: JSON.stringify(info),
    context: JSON.stringify(context),
    processes,
    pending: JSON.stringify(pending),
    commands: new Map([...commands].map(([id, command]) => [id, JSON.stringify(command)])),
  });
  return record;
}

export function persistRecord(
  state: ManagerState,
  record: SessionRecord,
  event?: NativeSessionEvent,
): void {
  // A late event from an archived session's stopped adapter must not recreate its journal.
  if (state.archived.has(record)) return;
  const previous = state.persisted.get(record) ?? { commands: new Map<string, string>() };
  const info = JSON.stringify(record.info);
  const context = JSON.stringify(record.context);
  const pending = JSON.stringify([...record.pendingRequests.values()]);
  const processes = record.processes;
  const commands = [...record.commands.values()].filter(
    (command) => previous.commands.get(command.commandId) !== JSON.stringify(command),
  );
  const entry: JournalEntry = {
    ...(processes !== previous.processes && processes
      ? { processesAdded: processes.slice(previous.processes?.length ?? 0) }
      : {}),
    ...(info !== previous.info ? { info: record.info } : {}),
    ...(context !== previous.context ? { context: record.context } : {}),
    ...(pending !== previous.pending ? { pending: [...record.pendingRequests.values()] } : {}),
    ...(commands.length ? { commands } : {}),
    event,
  };
  if (
    !event &&
    !entry.info &&
    !entry.context &&
    !entry.pending &&
    !entry.commands &&
    !entry.processesAdded
  )
    return;
  const journal = join(state.root, `${record.info.id}.journal`);
  const fd = openSync(journal, 'a', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDirectory(state.root);
  for (const command of commands) {
    previous.commands.set(command.commandId, JSON.stringify(command));
    record.commands.updateQueue(command);
  }
  indexSessionWait(state, record);
  state.persisted.set(record, { info, context, pending, processes, commands: previous.commands });
  record.workerHistory.observe(entry);
  if (entry.info || entry.commands || entry.pending)
    durableWrite(join(state.root, 'metadata.json'), { revision: randomUUID() });
  updateConversation(state, record, event, Boolean(entry.info || entry.commands || entry.pending));
  if (isSettledState(record.info, record.pendingRequests.size)) {
    writeSummary(state, record, journal);
  } else if (entry.info || entry.pending) {
    rmSync(summaryPath(state, journal), { force: true });
  }
}

export function sessionRecord(state: ManagerState, owner: string, id: string): SessionRecord {
  const record = state.sessions.get(id);
  if (!record || record.info.ownerPrincipalId !== owner)
    throw Object.assign(new Error('Native session not found for this principal'), {
      code: 'NOT_FOUND',
    });
  return hydrateRecord(state, record);
}

export function loadPersistedSessions(
  state: ManagerState,
  /** Takes in each session its previous host was still running. */
  hostStopped: (record: SessionRecord) => void,
): void {
  for (const name of readdirSync(state.root).filter((entry) => entry.endsWith('.journal'))) {
    const path = join(state.root, name);
    // A settled session's summary stands in for its journal until something reads it.
    const dormant = dormantRecord(state, path);
    if (dormant) {
      state.sessions.set(dormant.info.id, dormant);
      continue;
    }
    const scanned = scanSettledJournalSummary(state, path);
    if (scanned.status === 'empty') continue;
    if (scanned.status === 'settled') {
      state.sessions.set(scanned.record.info.id, scanned.record);
      continue;
    }
    const record = replayJournal(state, path);
    // The first durable record precedes process launch; a torn first write owned no input.
    if (!record) continue;
    state.sessions.set(record.info.id, record);
    if (isEndedState(record.info.state)) writeSummary(state, record, path);
    else hostStopped(record);
  }
  // A summary whose journal is gone (archived, or removed by hand) is not kept.
  const summaries = join(state.root, 'summaries');
  if (existsSync(summaries))
    for (const name of readdirSync(summaries))
      if (
        name.endsWith('.json') &&
        !existsSync(join(state.root, `${basename(name, '.json')}.journal`))
      )
        rmSync(join(summaries, name), { force: true });
  // Sweep orphaned or stale staged attachments from crashed/closed sessions on startup.
  const activeAttachmentSessions = new Set<string>();
  for (const [id, record] of state.sessions) {
    if (!['closed', 'failed'].includes(record.info.state)) activeAttachmentSessions.add(id);
  }
  state.attachments.sweepStaleSessions(activeAttachmentSessions);
  durableWrite(join(state.root, 'metadata.json'), { revision: randomUUID() });
}

function archiveBlockerReason(record: SessionRecord): string | undefined {
  if (!['closed', 'failed'].includes(record.info.state)) return `state ${record.info.state}`;
  if (!record.info.processStopped && (record.adapter || record.startup)) return 'live process';
  if (record.info.processPid && !record.info.processStopped) return 'process stop unconfirmed';
  if (
    record.pendingRequests.size ||
    record.sending ||
    record.configuring ||
    record.compacting ||
    record.turnEnd
  )
    return 'input in progress';
  if ([...record.conversations.values()].some((journal) => journal.listenerCount))
    return 'conversation open';
  return undefined;
}

/**
 * Move settled sessions' journals out of startup replay into `archive/` beside this root, for
 * run retention. Only a closed or failed session whose process is confirmed stopped, with no
 * pending request, open input or conversation listener, is archived; any other is kept with
 * its reason. Idempotent: an archived session reports so again.
 */
export function archiveSessions(
  state: ManagerState,
  owner: string,
  ids: readonly string[],
): NativeSessionArchiveReceipt[] {
  const archive = archiveDirectory(state);
  return ids.map((sessionId): NativeSessionArchiveReceipt => {
    const record = state.sessions.get(sessionId);
    if (!record) {
      return existsSync(join(archive, `${sessionId}.journal`))
        ? { sessionId, outcome: 'already-archived' }
        : { sessionId, outcome: 'missing' };
    }
    if (record.info.ownerPrincipalId !== owner)
      return { sessionId, outcome: 'kept', reason: 'owned by another principal' };
    const reason = archiveBlockerReason(record);
    if (reason) return { sessionId, outcome: 'kept', reason };
    const destination = join(archive, `${sessionId}.journal`);
    // An archived journal is never replaced, even by a later session under the same id.
    if (existsSync(destination)) return { sessionId, outcome: 'kept', reason: 'archive exists' };
    privateDirectory(archive);
    const journal = join(state.root, `${sessionId}.journal`);
    renameSync(journal, destination);
    for (const directory of [state.root, archive]) fsyncDirectory(directory);
    state.archived.add(record);
    state.sessions.delete(sessionId);
    state.waitingSessions.delete(record);
    state.dormant.delete(record);
    state.persisted.delete(record);
    rmSync(summaryPath(state, journal), { force: true });
    state.attachments.cleanupSession(sessionId);
    return { sessionId, outcome: 'archived' };
  });
}

export {
  DEFAULT_JOURNAL_TAIL_CHUNK_BYTES,
  forEachJournalLineReverse,
  forEachJournalLineReverseSync,
  type JournalTailLineMeta,
  type JournalTailLineOptions,
  type JournalTailReadOptions,
  readJournalTailEntries,
  readJournalTailEvents,
  readLastJournalInfoSync,
  type ReverseLineVisitor,
} from '../journal-tail.js';
