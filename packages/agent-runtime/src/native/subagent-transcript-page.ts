import {
  encodeNativeSubagentCursor,
  NATIVE_SUBAGENT_READ_MAX_EVENTS,
  type NativeSessionInfo,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';

import {
  MAX_ANTIGRAVITY_READ_CHUNK_BYTES,
  readRangeFromVerifiedFile,
  type VerifiedFileChunk,
  type VerifiedTranscriptTarget,
} from './acp-transcript-file.js';
import { NativeSessionMethodError } from './method-error.js';
import { SubagentEventSink } from './subagent-projection.js';

/** Child transcript bytes read per page; a view asks again at once while `hasMore`. */
export const SUBAGENT_TRANSCRIPT_PAGE_BYTES = 64 * 1024;
/** File identity tags stay exact integers in a cursor. */
const FILE_TAG_MODULUS = 2 ** 48;

export type LineProjector = (rec: Record<string, unknown>, sink: SubagentEventSink) => void;

export interface TranscriptPageStart {
  offset: number;
  sequence: number;
  file?: number;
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

function fileTag(chunk: VerifiedFileChunk): number {
  return (chunk.dev * 31 + chunk.ino) % FILE_TAG_MODULUS;
}

async function readChunk(target: VerifiedTranscriptTarget, offset: number) {
  const chunk = await readRangeFromVerifiedFile(target, offset, SUBAGENT_TRANSCRIPT_PAGE_BYTES);
  if (!chunk) throw new NativeSessionMethodError('NOT_FOUND', 'Subagent transcript unavailable');
  // A row longer than a page is read whole, up to the transcript reader's own bound.
  if (chunk.hasMore && !chunk.text.includes('\n')) {
    const wide = await readRangeFromVerifiedFile(target, offset, MAX_ANTIGRAVITY_READ_CHUNK_BYTES);
    if (wide) return wide;
  }
  return chunk;
}

/**
 * One bounded page of a verified child transcript from `start`. Only complete rows are consumed,
 * so a row still being written is read once, when its newline lands.
 */
export async function readSubagentTranscriptPage(
  session: NativeSessionInfo,
  subagentId: string,
  recordId: string,
  source: { target: VerifiedTranscriptTarget; project: LineProjector },
  start: TranscriptPageStart,
): Promise<NativeSessionSubagentReadResult> {
  let { offset, sequence } = start;
  let chunk = await readChunk(source.target, offset);
  const reset =
    offset > 0 &&
    (chunk.size < offset || (start.file !== undefined && start.file !== fileTag(chunk)));
  if (reset) {
    offset = 0;
    sequence = 0;
    chunk = await readChunk(source.target, 0);
  }
  const sink = new SubagentEventSink(session.id, session.generation, recordId, sequence);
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
  // A row beyond even the widest read cannot be shown; skip it rather than stall the view.
  if (consumed === 0 && chunk.hasMore) consumed = chunk.bytesRead;
  return {
    subagentId,
    source: 'transcript',
    events: sink.events,
    cursor: encodeNativeSubagentCursor({
      source: 'transcript',
      offset: offset + consumed,
      sequence: sink.sequence,
      file: fileTag(chunk),
    }),
    // Bytes past this chunk can complete a row; a partial last row alone cannot advance yet.
    hasMore: full || chunk.hasMore,
    ...(reset ? { reset: true } : {}),
  };
}
