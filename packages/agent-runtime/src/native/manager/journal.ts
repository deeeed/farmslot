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
import { NATIVE_HOST_GRACEFUL_RETIRE_FILE } from '../host-runtime.js';
import { journalProcesses, type ProcessJournalEntry } from '../process-tree.js';
import { durableWrite, forEachJournalLineSync, privateDirectory, readJson } from '../storage.js';
import type { NativeEventInput } from '../types.js';
import { NativeWorkerHistory } from '../worker-history.js';

import {
  attachSessionLiveUsage,
  hydrateReplayedConversation,
  updateConversation,
} from './conversation-view.js';
import {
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

export function isSettledState(info: NativeSessionInfo, pendingCount: number): boolean {
  return (
    ['closed', 'failed'].includes(info.state) && info.processStopped === true && pendingCount === 0
  );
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
  });
}

/** The summary record of a settled session whose journal is unchanged since it was written. */
export function dormantRecord(state: ManagerState, journal: string): SessionRecord | undefined {
  const file = summaryPath(state, journal);
  if (!existsSync(file)) return undefined;
  let summary: {
    version?: number;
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
  return createDormantSessionRecord(state, journal, info, context);
}

export type JournalScanResult =
  | { status: 'empty' }
  | { status: 'settled'; record: SessionRecord }
  | { status: 'unsettled' };

/**
 * Lightweight startup scan when no current summary exists. Streams lines once tracking only
 * final identity, context, and pending requests so settled journals become dormant immediately
 * without retaining events or building worker/conversation projections.
 */
function isSettledSummaryAnalyticsEvent(event: NativeSessionEvent): boolean {
  return (
    event.type === 'session.started' ||
    event.type === 'turn.usage' ||
    event.type === 'turn.completed' ||
    event.type === 'subagent.started' ||
    event.type === 'subagent.updated' ||
    event.type === 'subagent.completed' ||
    event.type === 'subagent.failed'
  );
}

export function scanSettledJournalSummary(state: ManagerState, path: string): JournalScanResult {
  let info: NativeSessionInfo | undefined;
  let context: Record<string, string> | undefined;
  let pending: NativeSessionEvent[] = [];
  let analytics: NativeSessionAnalyticsAccumulator | undefined;
  const lines = forEachJournalLineSync(path, (line) => {
    const entry = JSON.parse(line) as JournalEntry;
    if (entry.info !== undefined) info = entry.info;
    if (entry.context !== undefined) context = entry.context;
    if (entry.pending !== undefined) pending = entry.pending;
    if (entry.event && isSettledSummaryAnalyticsEvent(entry.event)) {
      const next = foldNativeSessionAnalyticsEvent(analytics, entry.event);
      if (hasNativeSessionAnalyticsAccumulatorData(next)) analytics = next;
    }
  });
  if (!lines) return { status: 'empty' };
  if (!info || !context) throw new Error('Native journal has no durable session identity');
  if (info.executionNodeId !== state.executionNodeId)
    throw new Error('Native journal belongs to another execution node');
  if (!isSettledState(info, pending.length) || info.id !== basename(path, '.journal')) {
    return { status: 'unsettled' };
  }
  const summaryInfo = attachSessionLiveUsage(info, analytics);
  const record = createDormantSessionRecord(state, path, summaryInfo, context);
  writeSummary(state, record, path);
  return { status: 'settled', record };
}

/** Replay a dormant session's journal into its record, the first time anything reads it. */
export function hydrateRecord(state: ManagerState, record: SessionRecord): SessionRecord {
  const journal = state.dormant.get(record);
  if (!journal) return record;
  const replayed = replayJournal(state, journal);
  if (!replayed || replayed.info.id !== record.info.id)
    throw new Error('Native session journal changed since its summary');
  state.dormant.delete(record);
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
  for (const command of commands) previous.commands.set(command.commandId, JSON.stringify(command));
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

function readGracefulRetireHostPid(state: Pick<ManagerState, 'root'>): number | undefined {
  const marker = join(dirname(state.root), NATIVE_HOST_GRACEFUL_RETIRE_FILE);
  if (!existsSync(marker)) return undefined;
  try {
    const parsed = readJson<{ hostPid?: unknown }>(marker);
    return typeof parsed.hostPid === 'number' && Number.isSafeInteger(parsed.hostPid)
      ? parsed.hostPid
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  } finally {
    rmSync(marker, { force: true });
  }
}

function isGracefulIdleHostRetirement(
  record: SessionRecord,
  retiredHostPid: number | undefined,
): boolean {
  if (record.info.state !== 'idle' || record.info.processStopped !== true) return false;
  if (record.pendingRequests.size > 0) return false;
  for (const command of record.commands.values()) {
    if (
      command.generation === record.info.generation &&
      (command.queued || ['pending', 'unknown', 'accepted'].includes(command.state))
    ) {
      return false;
    }
  }
  return (
    record.gracefulHostStop === true ||
    (retiredHostPid !== undefined && record.info.hostPid === retiredHostPid)
  );
}

export function loadPersistedSessions(
  state: ManagerState,
  appendEvent: (record: SessionRecord, event: NativeEventInput) => void,
): void {
  const retiredHostPid = readGracefulRetireHostPid(state);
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
    if (!['closed', 'failed'].includes(record.info.state)) {
      if (isGracefulIdleHostRetirement(record, retiredHostPid)) {
        record.info.state = 'closed';
        record.info.recovery = 'Native host refreshed while idle. Resume to continue this session.';
        appendEvent(record, {
          type: 'session.closed',
          text: record.info.recovery,
        });
      } else {
        record.info.state = 'failed';
        record.info.recovery =
          'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';
        for (const command of record.commands.values())
          if (command.state === 'pending' && !command.queued) command.state = 'unknown';
        appendEvent(record, {
          type: 'session.closed',
          status: 'failed',
          text: record.info.recovery,
        });
      }
    } else writeSummary(state, record, path);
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
