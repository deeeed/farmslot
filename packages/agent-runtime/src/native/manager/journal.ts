import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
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
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionArchiveReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { forEachJournalLineReverseSync } from '../journal-tail.js';
import type { ProcessIdentity } from '../process-tree.js';
import { durableWrite, forEachJournalLineSync, privateDirectory, readJson } from '../storage.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { attachSessionLiveUsage, updateConversation } from './conversation-view.js';
import { flushDeltas } from './delta-batch.js';
import { hydrateRecord, replayJournal, restoreJournalInfo } from './journal-replay.js';
import { recordInterruptedRestore } from './restore-record.js';
import { evictRecord, hydratedOf, keepHydrated } from './session-hydration.js';
import { indexSessionWait } from './session-waits.js';
import {
  dormantWindows,
  SAVED_WINDOW_VERSION,
  type SavedWindow,
  savedWindow,
  TurnIndex,
} from './turn-window.js';
import {
  isEndedState,
  isSettledState,
  type JournalEntry,
  type ManagerState,
  NativeCommandReceipts,
  type PersistedSessionState,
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
  // The next host must replay an unfinished restore, to say how to undo it.
  if (record.fileRestore?.writing) return;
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
  if (summary.window?.version === SAVED_WINDOW_VERSION) dormantWindows.set(record, summary.window);
  return record;
}

/** How far back `endsSettled` looks: a session's end is among its journal's last entries. */
const SETTLED_TAIL_BYTES = 1024 * 1024;

/**
 * Whether a journal's last recorded info says its session settled, from its tail alone. Only then
 * is a summary scan worth it; any other journal, or an unclear one, is replayed in one pass.
 */
function endsSettled(path: string): boolean {
  let settled = false;
  let bytes = 0;
  forEachJournalLineReverseSync(
    path,
    (line) => {
      const { info } = JSON.parse(line) as JournalEntry;
      if (info) settled = isSettledState(info, 0);
      bytes += Buffer.byteLength(line);
      return !info && bytes < SETTLED_TAIL_BYTES;
    },
    { truncateIncompleteTail: true },
  );
  return settled;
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
  let restoring = false;
  let index = new TurnIndex();
  const commands = new NativeCommandReceipts();
  let first: NativeSessionEvent | undefined;
  let analytics: NativeSessionAnalyticsAccumulator | undefined;
  const lines = forEachJournalLineSync(path, (line) => {
    const entry = JSON.parse(line) as JournalEntry;
    if (entry.info !== undefined) info = restoreJournalInfo({ ...entry, info: entry.info }, info);
    if (entry.context !== undefined) context = entry.context;
    if (entry.pending !== undefined) pending = entry.pending;
    if (entry.fileRestore) restoring = Boolean(entry.fileRestore.writing);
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
  if (
    restoring ||
    !isSettledState(info, pending.length) ||
    info.id !== basename(path, '.journal')
  ) {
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
  // An older summary can hold the usage of the session's last generation only.
  const info = attachSessionLiveUsage(record.info, window.analytics);
  if (JSON.stringify(info.liveUsage) === JSON.stringify(record.info.liveUsage)) return;
  record.info = info;
  commitSessionsRevision(state);
}

/** The info to journal: its command catalog only when that changed (see `restoreJournalInfo`). */
function journalInfo(
  info: NativeSessionInfo,
  availableCommands: string | undefined,
  previous: string | undefined,
): Pick<JournalEntry, 'info' | 'sameAvailableCommands'> {
  if (availableCommands !== previous || !info.availableCommands) return { info };
  const { availableCommands: _unchanged, ...rest } = info;
  return { info: rest, sameAvailableCommands: true };
}

/** New processes as a delta, or the whole list once exited ones were pruned from it. */
function journalProcessChange(
  previous: ProcessIdentity[] | undefined,
  processes: ProcessIdentity[],
): Pick<JournalEntry, 'processes' | 'processesAdded'> {
  const appended = !previous || previous.every((process, index) => processes[index] === process);
  return appended ? { processesAdded: processes.slice(previous?.length ?? 0) } : { processes };
}

/** What changed since the last persisted entry, and the encodings to remember for next time. */
function journalChange(
  record: SessionRecord,
  previous: PersistedSessionState,
  event: NativeSessionEvent | undefined,
) {
  const encoded = {
    info: JSON.stringify(record.info),
    context: JSON.stringify(record.context),
    fileRestore: record.fileRestore && JSON.stringify(record.fileRestore),
    pending: JSON.stringify([...record.pendingRequests.values()]),
    processes: record.processes,
    availableCommands: JSON.stringify(record.info.availableCommands),
  };
  const commands = [...record.commands.values()].filter(
    (command) => previous.commands.get(command.commandId) !== JSON.stringify(command),
  );
  const { processes } = encoded;
  const entry: JournalEntry = {
    ...(processes !== previous.processes && processes
      ? journalProcessChange(previous.processes, processes)
      : {}),
    ...(encoded.info !== previous.info
      ? journalInfo(record.info, encoded.availableCommands, previous.availableCommands)
      : {}),
    ...(encoded.context !== previous.context ? { context: record.context } : {}),
    ...(encoded.fileRestore !== previous.fileRestore
      ? { fileRestore: record.fileRestore ?? {} }
      : {}),
    ...(encoded.pending !== previous.pending
      ? { pending: [...record.pendingRequests.values()] }
      : {}),
    ...(commands.length ? { commands } : {}),
    event,
  };
  return { entry, encoded, commands };
}

/** Tells observers of this host that something a client shows about its sessions changed. */
export function commitSessionsRevision(state: Pick<ManagerState, 'root'>): void {
  durableWrite(join(state.root, 'metadata.json'), { revision: randomUUID() });
}

export function persistRecord(
  state: ManagerState,
  record: SessionRecord,
  event?: NativeSessionEvent,
  /** The event changed something a session row shows that is not journaled as `info`. */
  rowChanged = false,
): void {
  // A late event from an archived session's stopped adapter must not recreate its journal.
  if (state.archived.has(record)) return;
  // Streamed text still held precedes this change. An event's own write has nothing held.
  flushDeltas(record);
  // A write to an evicted session continues its journal from the replayed record.
  hydrateRecord(state, record, { pin: false });
  const previous = state.persisted.get(record) ?? { commands: new Map<string, string>() };
  const { entry, encoded, commands } = journalChange(record, previous, event);
  if (Object.keys(entry).length === 1 && !event) return;
  const { info, context, fileRestore, pending, processes, availableCommands } = encoded;
  const journal = join(state.root, `${record.info.id}.journal`);
  const fd = openSync(journal, 'a', 0o600);
  let created: boolean;
  try {
    created = fstatSync(fd).size === 0;
    writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Only a new file changes the directory; later entries need just the file's own sync.
  if (created) fsyncDirectory(state.root);
  // Release spent input only once this entry is durable: a failed append leaves a restored queued
  // message whole. The release itself is journaled by the next entry.
  for (const command of record.commands.values()) record.commands.releaseIfAged(command);
  for (const command of commands) {
    previous.commands.set(command.commandId, JSON.stringify(command));
    record.commands.updateQueue(command);
  }
  indexSessionWait(state, record);
  state.persisted.set(record, {
    info,
    context,
    fileRestore,
    pending,
    processes,
    commands: previous.commands,
    availableCommands,
  });
  record.workerHistory.observe(entry.info ? { ...entry, info: record.info } : entry);
  const listOrMetaChanged = Boolean(rowChanged || entry.info || entry.commands || entry.pending);
  if (listOrMetaChanged) commitSessionsRevision(state);
  updateConversation(state, record, event, listOrMetaChanged);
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
  // A read or control sees everything the runner has sent so far.
  flushDeltas(record);
  hydrateRecord(state, record);
  keepHydrated(state, record);
  return record;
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
    const scanned = endsSettled(path) ? scanSettledJournalSummary(state, path) : undefined;
    if (scanned?.status === 'settled') {
      state.sessions.set(scanned.record.info.id, scanned.record);
      continue;
    }
    const record = replayJournal(state, path);
    // The first durable record precedes process launch; a torn first write owned no input.
    if (!record) continue;
    state.sessions.set(record.info.id, record);
    recordInterruptedRestore(state, record);
    if (isEndedState(record.info.state)) {
      writeSummary(state, record, path);
      // Settled, though its tail did not say so: it needs only its summary until it is read.
      if (isSettledState(record.info, record.pendingRequests.size)) evictRecord(state, record);
    } else hostStopped(record);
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
  commitSessionsRevision(state);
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
    hydratedOf(state).delete(record);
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
