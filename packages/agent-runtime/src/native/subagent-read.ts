import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  decodeNativeSubagentCursor,
  encodeNativeSubagentCursor,
  isSubagentToolCall,
  NATIVE_SUBAGENT_ID_MAX_LENGTH,
  NATIVE_SUBAGENT_READ_MAX_EVENTS,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';
import { nativeEventSubagentId } from '@farmslot/protocol/client-cache';

import {
  readRangeFromVerifiedFile,
  resolveVerifiedTranscriptTarget,
  type VerifiedTranscriptTarget,
} from './acp-transcript-file.js';
import type { NativeSessionClient } from './client.js';
import { nativeParamString, NativeSessionMethodError } from './method-error.js';
import {
  projectAntigravityStep,
  projectClaudeLine,
  SubagentEventSink,
} from './subagent-projection.js';

/** Child transcript bytes read per page; a live view asks again for the rest. */
const TRANSCRIPT_PAGE_BYTES = 256 * 1024;
const JOURNAL_PAGE_EVENTS = 200;
/** Journal pages one call scans to find a subagent; a longer journal resumes on the next call. */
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
  records: Map<string, SubagentRecord>;
}

type JournalRead = (after: number | undefined, limit: number) => Promise<NativeSessionReadResult>;
type LineProjector = (rec: Record<string, unknown>, sink: SubagentEventSink) => void;

const indexes = new Map<string, SubagentIndex>();

function indexFor(key: string): SubagentIndex {
  const existing = indexes.get(key);
  if (existing) {
    indexes.delete(key);
    indexes.set(key, existing);
    return existing;
  }
  const created: SubagentIndex = { records: new Map() };
  indexes.set(key, created);
  if (indexes.size > MAX_INDEXED_SESSIONS) indexes.delete(indexes.keys().next().value!);
  return created;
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
  // A synchronous spawn reports no `subagent.*` lifecycle; its tool call is the subagent.
  const id = event.nativeId;
  if (!id || (event.type !== 'tool.started' && event.type !== 'tool.completed')) return;
  const known = records.get(id);
  if (!known && !isSubagentToolCall(event.tool)) return;
  const record: SubagentRecord = known ?? { id, spawnToolCallId: id };
  const childSessionId = event.data?.childSessionId;
  if (typeof childSessionId === 'string' && childSessionId) record.childSessionId = childSessionId;
  remember(records, event, id, record);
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

async function locateSubagent(
  read: JournalRead,
  index: SubagentIndex,
  subagentId: string,
): Promise<SubagentRecord | undefined> {
  for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
    const result = await read(index.after, JOURNAL_PAGE_EVENTS);
    for (const event of result.events) foldSubagentEvent(index.records, event);
    index.after = result.cursor;
    if (!result.hasMore) break;
  }
  const direct = index.records.get(subagentId);
  if (direct) return direct;
  for (const record of index.records.values())
    if (record.childSessionId === subagentId) return record;
  return undefined;
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), '.claude');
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
  // Claude names the directory after the resolved cwd; a removed workspace keeps its recorded one.
  const resolved = await realpath(session.cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return session.cwd;
    throw error;
  });
  const cwds = new Set([session.cwd, resolved]);
  for (const cwd of cwds) {
    const root = join(
      claudeConfigDir(),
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

function parseLine(line: string): Record<string, unknown> | undefined {
  if (!line.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined; // A malformed or partially rewritten row carries no activity to show.
  }
}

async function readTranscriptPage(
  session: NativeSessionInfo,
  subagentId: string,
  record: SubagentRecord,
  source: { target: VerifiedTranscriptTarget; project: LineProjector },
  start: { offset: number; sequence: number },
): Promise<NativeSessionSubagentReadResult> {
  let { offset, sequence } = start;
  let chunk = await readRangeFromVerifiedFile(source.target, offset, TRANSCRIPT_PAGE_BYTES);
  if (!chunk) throw new NativeSessionMethodError('NOT_FOUND', 'Subagent transcript unavailable');
  const reset = chunk.size < offset;
  if (reset) {
    offset = 0;
    sequence = 0;
    chunk = await readRangeFromVerifiedFile(source.target, 0, TRANSCRIPT_PAGE_BYTES);
    if (!chunk) throw new NativeSessionMethodError('NOT_FOUND', 'Subagent transcript unavailable');
  }
  const sink = new SubagentEventSink(session.id, session.generation, record.id, sequence);
  const lines = chunk.text.split('\n');
  // The last piece has no newline yet: the runner is still writing it.
  lines.pop();
  let consumed = 0;
  let full = false;
  for (const line of lines) {
    consumed += Buffer.byteLength(line, 'utf8') + 1;
    const rec = parseLine(line);
    if (rec) source.project(rec, sink);
    if (sink.events.length >= NATIVE_SUBAGENT_READ_MAX_EVENTS) {
      full = true;
      break;
    }
  }
  // One row longer than a page cannot be shown; skip it rather than stall the view.
  if (consumed === 0 && chunk.hasMore) consumed = chunk.bytesRead;
  const next = offset + consumed;
  return {
    subagentId,
    source: 'transcript',
    events: sink.events,
    cursor: encodeNativeSubagentCursor({
      source: 'transcript',
      offset: next,
      sequence: sink.sequence,
    }),
    hasMore: full || next < chunk.size,
    ...(reset ? { reset: true } : {}),
  };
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
    events: page.events.filter((event) =>
      belongsToSubagent(event, record, session.nativeSessionId),
    ),
    cursor: encodeNativeSubagentCursor({ source: 'parent', after: page.cursor }),
    hasMore: page.hasMore,
  };
}

/**
 * `native.session.subagent.read`: one bounded page of a subagent the parent session reported.
 * The child is found in the parent journal, never named by a client path. Its own transcript is
 * read only when it resolves inside the runner's transcript root for that child; otherwise the
 * parent journal's events scoped to the subagent are returned.
 */
export async function nativeSubagentRead(
  client: NativeSessionClient,
  principal: string,
  session: NativeSessionInfo,
  params: Record<string, unknown>,
): Promise<NativeSessionSubagentReadResult> {
  const subagentId = nativeParamString(params, 'subagentId');
  if (subagentId.length > NATIVE_SUBAGENT_ID_MAX_LENGTH)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'subagentId is too long');
  if (params.cursor !== undefined && typeof params.cursor !== 'string')
    throw new NativeSessionMethodError('INVALID_PARAMS', 'cursor must be a string');
  const lease = session.workerManaged ? session.workerLeaseId : undefined;
  const read: JournalRead = (after, limit) =>
    lease
      ? client.readWorker(principal, session.id, lease, after, limit)
      : client.read(principal, session.id, after, limit);
  const index = indexFor(`${principal}\0${session.id}\0${session.generation}\0${lease ?? ''}`);
  const record = await locateSubagent(read, index, subagentId);
  if (!record)
    throw new NativeSessionMethodError('NOT_FOUND', 'This session reported no such subagent');
  const cursor = decodeNativeSubagentCursor(params.cursor);
  const transcript = await transcriptSource(session, record);
  if (transcript) {
    const start = cursor?.source === 'transcript' ? cursor : { offset: 0, sequence: 0 };
    const page = await readTranscriptPage(session, subagentId, record, transcript, start);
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
