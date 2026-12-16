import { realpath } from 'node:fs/promises';
import { join } from 'node:path';

import {
  decodeNativeSubagentCursor,
  encodeNativeSubagentCursor,
  isSubagentToolCall,
  NATIVE_SUBAGENT_ID_MAX_LENGTH,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';
import { nativeEventSubagentId } from '@farmslot/protocol/client-cache';

import { listNativeProfilesAsync, nativeProfileEnvironment } from './account-profiles.js';
import {
  resolveVerifiedTranscriptTarget,
  type VerifiedTranscriptTarget,
} from './acp-transcript-file.js';
import type { NativeSessionClient } from './client.js';
import { nativeParamString, NativeSessionMethodError } from './method-error.js';
import { nativeRunnerDefinitions } from './registry.js';
import { projectAntigravityStep, projectClaudeLine } from './subagent-projection.js';
import { type LineProjector, readSubagentTranscriptPage } from './subagent-transcript-page.js';

const JOURNAL_PAGE_EVENTS = 200;
/** Journal pages one call scans to find a subagent; a longer journal continues on the next call. */
const MAX_SCAN_PAGES = 20;
/** Sessions whose subagent index stays warm, so a live view rescans only new journal events. */
const MAX_INDEXED_SESSIONS = 32;
/** Ids that are safe as one path segment of a runner-owned file name. */
const SAFE_FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

interface SubagentRecord {
  id: string;
  childSessionId?: string;
  spawnToolCallId?: string;
  transcriptPath?: string;
}

interface SubagentIndex {
  after?: number;
  /** The scan has reached the end of the journal at least once. */
  complete: boolean;
  records: Map<string, SubagentRecord>;
}

type JournalRead = (after: number | undefined, limit: number) => Promise<NativeSessionReadResult>;

const indexes = new Map<string, SubagentIndex>();

function indexFor(key: string): SubagentIndex {
  const existing = indexes.get(key);
  if (existing) {
    indexes.delete(key);
    indexes.set(key, existing);
    return existing;
  }
  const created: SubagentIndex = { complete: false, records: new Map() };
  indexes.set(key, created);
  if (indexes.size > MAX_INDEXED_SESSIONS) indexes.delete(indexes.keys().next().value!);
  return created;
}

/** Session analytics name a subagent `<generation>:<id>`; either form finds it. */
function remember(
  records: Map<string, SubagentRecord>,
  event: NativeSessionEvent,
  id: string,
  record: SubagentRecord,
): void {
  records.set(id, record);
  if (event.generation) records.set(`${event.generation}:${id}`, record);
}

function foldSubagentEvent(records: Map<string, SubagentRecord>, event: NativeSessionEvent): void {
  const subagent = event.subagent;
  if (subagent?.id && event.type.startsWith('subagent.')) {
    const record: SubagentRecord = records.get(subagent.id) ?? { id: subagent.id };
    if (subagent.childSessionId) record.childSessionId = subagent.childSessionId;
    if (subagent.spawnToolCallId) record.spawnToolCallId = subagent.spawnToolCallId;
    if (subagent.transcriptPath) record.transcriptPath = subagent.transcriptPath;
    remember(records, event, subagent.id, record);
    return;
  }
  // A spawn that reports no `subagent.*` lifecycle is known by its tool call alone.
  const id = event.nativeId;
  if (!id || (event.type !== 'tool.started' && event.type !== 'tool.completed')) return;
  const known = records.get(id);
  if (!known && !isSubagentToolCall(event.tool)) return;
  const record: SubagentRecord = known ?? { id, spawnToolCallId: id };
  const childSessionId = event.data?.childSessionId;
  if (typeof childSessionId === 'string' && childSessionId) record.childSessionId = childSessionId;
  remember(records, event, id, record);
}

/** Advance the index by a bounded number of pages; `undefined` while it has not caught up. */
async function locateSubagent(
  read: JournalRead,
  index: SubagentIndex,
  subagentId: string,
): Promise<SubagentRecord | null | undefined> {
  let caughtUp = false;
  for (let page = 0; page < MAX_SCAN_PAGES && !caughtUp; page += 1) {
    const result = await read(index.after, JOURNAL_PAGE_EVENTS);
    for (const event of result.events) foldSubagentEvent(index.records, event);
    index.after = Math.max(index.after ?? 0, result.cursor);
    caughtUp = !result.hasMore;
  }
  if (caughtUp) index.complete = true;
  const direct = index.records.get(subagentId);
  if (direct) return direct;
  for (const record of index.records.values())
    if (record.childSessionId === subagentId) return record;
  return index.complete ? null : undefined;
}

/** The config directory the session's runner wrote to: its named profile's, or the node's own. */
async function sessionConfigDirectory(session: NativeSessionInfo): Promise<string | undefined> {
  const account = nativeRunnerDefinitions[session.runner]?.account;
  if (!account) return undefined;
  if (!session.profileId) return account.standardDirectory(process.env);
  const profile = (await listNativeProfilesAsync()).find((item) => item.id === session.profileId);
  // A replaced profile no longer names the directory this conversation used.
  if (
    !profile ||
    profile.runner !== session.runner ||
    profile.accountContextId !== session.accountContextId
  )
    return undefined;
  return account.standardDirectory(nativeProfileEnvironment(profile));
}

/** Claude Code names a project directory after its working directory, one dash per separator. */
function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

async function claudeChildTarget(
  session: NativeSessionInfo,
  childId: string,
): Promise<VerifiedTranscriptTarget | undefined> {
  if (!SAFE_FILE_ID.test(childId) || !SAFE_FILE_ID.test(session.nativeSessionId)) return;
  const configDirectory = await sessionConfigDirectory(session);
  if (!configDirectory) return;
  // Claude names the directory after the resolved cwd; a removed workspace keeps its recorded one.
  const resolved = await realpath(session.cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return session.cwd;
    throw error;
  });
  for (const cwd of new Set([session.cwd, resolved])) {
    const root = join(
      configDirectory,
      'projects',
      claudeProjectDirName(cwd),
      session.nativeSessionId,
      'subagents',
    );
    const target = await resolveVerifiedTranscriptTarget(
      join(root, `agent-${childId}.jsonl`),
      [root],
      `agent-${childId}`,
    );
    if (target) return target;
  }
  return undefined;
}

async function transcriptSource(
  session: NativeSessionInfo,
  record: SubagentRecord,
): Promise<{ target: VerifiedTranscriptTarget; project: LineProjector } | undefined> {
  if (record.transcriptPath && record.childSessionId) {
    // Default roots only: a journal path never widens what the host will open.
    const target = await resolveVerifiedTranscriptTarget(
      record.transcriptPath,
      undefined,
      record.childSessionId,
    );
    if (target) return { target, project: projectAntigravityStep };
  }
  if (session.runner === 'claude' && record.childSessionId) {
    const target = await claudeChildTarget(session, record.childSessionId);
    if (target) return { target, project: projectClaudeLine };
  }
  return undefined;
}

function belongsToSubagent(
  event: NativeSessionEvent,
  record: SubagentRecord,
  parentNativeSessionId: string,
): boolean {
  if (event.type.startsWith('subagent.')) return event.subagent?.id === record.id;
  if (record.spawnToolCallId && event.nativeId === record.spawnToolCallId)
    return event.type.startsWith('tool.');
  const scoped = nativeEventSubagentId(event, parentNativeSessionId);
  return scoped !== undefined && (scoped === record.id || scoped === record.childSessionId);
}

/**
 * Lifecycle rows become the task given and how the subagent ended, so a runner that records only
 * lifecycle activity (Codex) still reads as a conversation. Progress updates stay out.
 */
function projectParentEvent(event: NativeSessionEvent, record: SubagentRecord) {
  if (!event.type.startsWith('subagent.')) return event;
  const commandId = `subagent:${record.id}`;
  if (event.type === 'subagent.started') {
    const text = event.subagent?.description ?? event.subagent?.label;
    return text
      ? { ...event, type: 'command.submitted' as const, commandId: `${commandId}:prompt`, text }
      : undefined;
  }
  if (event.type === 'subagent.completed' || event.type === 'subagent.failed') {
    const failed = event.type === 'subagent.failed';
    return {
      ...event,
      type: 'turn.completed' as const,
      commandId,
      status: failed ? ('failed' as const) : ('completed' as const),
      text: failed ? 'Subagent failed' : 'Subagent completed',
    };
  }
  return undefined;
}

async function readParentPage(
  read: JournalRead,
  session: NativeSessionInfo,
  record: SubagentRecord,
  subagentId: string,
  after: number | undefined,
): Promise<NativeSessionSubagentReadResult> {
  const page = await read(after, JOURNAL_PAGE_EVENTS);
  return {
    subagentId,
    source: 'parent',
    events: page.events.flatMap((event) => {
      if (!belongsToSubagent(event, record, session.nativeSessionId)) return [];
      const projected = projectParentEvent(event, record);
      return projected ? [projected] : [];
    }),
    cursor: encodeNativeSubagentCursor({ source: 'parent', after: page.cursor }),
    hasMore: page.hasMore,
  };
}

/** A standalone session reads its own journal; a worker reads within its lease only. */
async function journalFor(
  client: NativeSessionClient,
  principal: string,
  params: Record<string, unknown>,
): Promise<{ session: NativeSessionInfo; read: JournalRead; scope: string }> {
  const sessionId = nativeParamString(params, 'sessionId');
  if (params.worker !== undefined) {
    // The gateway resolves these from the run's recorded binding; the host refuses another lease.
    const leaseId = nativeParamString(params, 'leaseId');
    const generation = nativeParamString(params, 'generation');
    const read: JournalRead = (after, limit) =>
      client.readWorker(principal, sessionId, leaseId, after, limit, generation);
    // Each generation of a lease is its own history window with its own cursor range.
    return {
      session: (await read(undefined, 1)).session,
      read,
      scope: `lease:${leaseId}\0${generation}`,
    };
  }
  const { session } = await client.read(principal, sessionId, undefined, 1);
  if (session.workerManaged)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'A worker subagent is read through its pinned run context',
    );
  const read: JournalRead = (after, limit) => client.read(principal, sessionId, after, limit);
  return { session, read, scope: 'session' };
}

/**
 * `native.session.subagent.read`: one bounded page of a subagent the parent session reported.
 * The child is found in the parent journal, never named by a client path. Its own transcript is
 * read only when it resolves inside the runner's transcript root for that child; otherwise the
 * parent journal's events for it are returned. While the journal index is still catching up on
 * a long session, an empty page with `hasMore` asks the caller to read again.
 */
export async function nativeSubagentRead(
  client: NativeSessionClient,
  principal: string,
  params: Record<string, unknown>,
): Promise<NativeSessionSubagentReadResult> {
  const subagentId = nativeParamString(params, 'subagentId');
  if (subagentId.length > NATIVE_SUBAGENT_ID_MAX_LENGTH)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'subagentId is too long');
  if (params.cursor !== undefined && typeof params.cursor !== 'string')
    throw new NativeSessionMethodError('INVALID_PARAMS', 'cursor must be a string');
  const { session, read, scope } = await journalFor(client, principal, params);
  const index = indexFor(`${principal}\0${session.id}\0${scope}`);
  const record = await locateSubagent(read, index, subagentId);
  if (record === null)
    throw new NativeSessionMethodError('NOT_FOUND', 'This session reported no such subagent');
  if (record === undefined)
    return {
      subagentId,
      source: 'parent',
      events: [],
      cursor: typeof params.cursor === 'string' ? params.cursor : '',
      hasMore: true,
    };
  const cursor = decodeNativeSubagentCursor(params.cursor);
  const transcript = await transcriptSource(session, record);
  if (transcript) {
    const start = cursor?.source === 'transcript' ? cursor : { offset: 0, sequence: 0 };
    const page = await readSubagentTranscriptPage(
      session,
      subagentId,
      record.id,
      transcript,
      start,
    );
    return cursor && cursor.source !== 'transcript' ? { ...page, reset: true } : page;
  }
  const page = await readParentPage(
    read,
    session,
    record,
    subagentId,
    cursor?.source === 'parent' ? cursor.after : undefined,
  );
  return cursor && cursor.source !== 'parent' ? { ...page, reset: true } : page;
}
