import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';

import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';

import type { JournalEntry } from './manager/types.js';

export const DEFAULT_JOURNAL_TAIL_CHUNK_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;

export interface JournalTailLineMeta {
  /** True when the bytes followed the last `\n` in the file (no trailing newline). */
  trailingFragment: boolean;
  /** True for the last non-empty line in the file (first line seen scanning backwards). */
  isLastLine: boolean;
}

export interface JournalTailLineOptions {
  /** Byte size of each backward read chunk (defaults to 64 KiB). */
  chunkBytes?: number;
  /** When true (sync mode only), drop bytes after the final `\n` before iterating. */
  truncateIncompleteTail?: boolean;
}

export interface JournalTailReadOptions {
  /** Maximum number of trailing records/events to return. */
  limit?: number;
  /** Stop scanning backwards once an event with `sequence <= afterSeq` is reached. */
  afterSeq?: number;
  /** Byte size of each backward read chunk (defaults to 64 KiB). */
  chunkBytes?: number;
  /** Skip malformed interior JSONL lines in addition to a partial/malformed trailing line. */
  skipMalformed?: boolean;
}

export type ReverseLineVisitor = (line: string, meta: JournalTailLineMeta) => boolean | void;

interface ReverseScanState {
  carry: Buffer[];
  pendingTrailingFragment: boolean;
  sawNonEmptyLine: boolean;
}

function normalizeChunkBytes(chunkBytes?: number): number {
  if (chunkBytes === undefined) return DEFAULT_JOURNAL_TAIL_CHUNK_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    throw new RangeError('Journal tail chunkBytes must be a positive safe integer');
  }
  return chunkBytes;
}

function validateTailReadOptions(options?: JournalTailReadOptions): {
  limit: number | undefined;
  afterSeq: number | undefined;
  chunkBytes: number;
  skipMalformed: boolean;
} {
  const limit = options?.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new RangeError('Journal tail limit must be a non-negative safe integer');
  }
  const afterSeq = options?.afterSeq;
  if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
    throw new RangeError('Journal tail afterSeq must be a non-negative safe integer');
  }
  return {
    limit,
    afterSeq,
    chunkBytes: normalizeChunkBytes(options?.chunkBytes),
    skipMalformed: options?.skipMalformed === true,
  };
}

function readExactSync(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const bytesRead = readSync(fd, buffer, filled, length - filled, position + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

async function readExactAsync(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

function assembleLineBuffer(prefix: Buffer, carry: Buffer[]): Buffer {
  if (carry.length === 0) return prefix;
  const reversed = carry.splice(0).reverse();
  const parts = prefix.length > 0 ? [prefix, ...reversed] : reversed;
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
}

function emitLineBuffer(
  raw: Buffer,
  state: ReverseScanState,
  visitor: ReverseLineVisitor,
): boolean {
  const trailingFragment = state.pendingTrailingFragment;
  state.pendingTrailingFragment = false;
  if (raw.length === 0) return true;
  const isLastLine = !state.sawNonEmptyLine;
  state.sawNonEmptyLine = true;
  return visitor(raw.toString('utf8'), { trailingFragment, isLastLine }) !== false;
}

function scanChunkReverse(
  chunk: Buffer,
  state: ReverseScanState,
  visitor: ReverseLineVisitor,
): boolean {
  let end = chunk.length;
  while (end > 0) {
    const newline = chunk.lastIndexOf(NEWLINE_BYTE, end - 1);
    if (newline === -1) {
      state.carry.push(chunk.subarray(0, end));
      return true;
    }
    const segment = chunk.subarray(newline + 1, end);
    if (segment.length > 0 || state.carry.length > 0) {
      const raw = assembleLineBuffer(segment, state.carry);
      if (!emitLineBuffer(raw, state, visitor)) return false;
    }
    end = newline;
  }
  return true;
}

function flushRemainingCarry(state: ReverseScanState, visitor: ReverseLineVisitor): void {
  if (state.carry.length === 0) return;
  const raw = assembleLineBuffer(Buffer.alloc(0), state.carry);
  emitLineBuffer(raw, state, visitor);
}

/**
 * Truncate any trailing bytes after the final `\n` by scanning backwards from EOF.
 * Returns the trimmed chunk containing the last `\n` (if already read) and the next
 * unread offset so callers never re-read the final chunk.
 */
function truncateTrailingPartialLineSync(
  fd: number,
  fileSize: number,
  chunkBytes: number,
): { offset: number; initialChunk?: Buffer } {
  let offset = fileSize;
  while (offset > 0) {
    const start = Math.max(0, offset - chunkBytes);
    const chunk = readExactSync(fd, offset - start, start);
    if (chunk.length === 0) return { offset: 0 };
    const newline = chunk.lastIndexOf(NEWLINE_BYTE);
    if (newline !== -1) {
      const validEnd = start + newline + 1;
      if (validEnd < fileSize) {
        ftruncateSync(fd, validEnd);
        fsyncSync(fd);
      }
      return { offset: start, initialChunk: chunk.subarray(0, newline + 1) };
    }
    offset = start;
  }
  if (fileSize > 0) {
    ftruncateSync(fd, 0);
    fsyncSync(fd);
  }
  return { offset: 0 };
}

/**
 * Iterate non-empty journal lines from EOF towards byte 0 in fixed byte chunks.
 * Newlines (`0x0a`) are located on raw `Buffer`s before UTF-8 decoding so multi-byte
 * characters split across chunk boundaries remain intact.
 */
export function forEachJournalLineReverseSync(
  path: string,
  visitor: ReverseLineVisitor,
  options?: JournalTailLineOptions,
): void {
  const chunkBytes = normalizeChunkBytes(options?.chunkBytes);
  const truncate = options?.truncateIncompleteTail === true;
  const fd = openSync(path, truncate ? 'r+' : 'r');
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize === 0) return;
    const state: ReverseScanState = {
      carry: [],
      pendingTrailingFragment: false,
      sawNonEmptyLine: false,
    };
    let offset = fileSize;
    let firstChunk = true;
    if (truncate) {
      const trimmed = truncateTrailingPartialLineSync(fd, fileSize, chunkBytes);
      offset = trimmed.offset;
      firstChunk = false;
      if (trimmed.initialChunk && !scanChunkReverse(trimmed.initialChunk, state, visitor)) return;
    }
    while (offset > 0) {
      const start = Math.max(0, offset - chunkBytes);
      const chunk = readExactSync(fd, offset - start, start);
      offset = start;
      if (chunk.length === 0) break;
      if (firstChunk) {
        state.pendingTrailingFragment = chunk[chunk.length - 1] !== NEWLINE_BYTE;
        firstChunk = false;
      }
      if (!scanChunkReverse(chunk, state, visitor)) return;
    }
    flushRemainingCarry(state, visitor);
  } finally {
    closeSync(fd);
  }
}

/**
 * Async reverse byte-chunk line reader using `fs/promises` `open` + `fileHandle.read`.
 * Never mutates the file; UTF-8 safe across arbitrary chunk boundaries.
 */
export async function forEachJournalLineReverse(
  path: string,
  visitor: ReverseLineVisitor,
  options?: Pick<JournalTailLineOptions, 'chunkBytes'>,
): Promise<void> {
  const chunkBytes = normalizeChunkBytes(options?.chunkBytes);
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return;
    const state: ReverseScanState = {
      carry: [],
      pendingTrailingFragment: false,
      sawNonEmptyLine: false,
    };
    let offset = size;
    let firstChunk = true;
    while (offset > 0) {
      const start = Math.max(0, offset - chunkBytes);
      const chunk = await readExactAsync(handle, offset - start, start);
      offset = start;
      if (chunk.length === 0) break;
      if (firstChunk) {
        state.pendingTrailingFragment = chunk[chunk.length - 1] !== NEWLINE_BYTE;
        firstChunk = false;
      }
      if (!scanChunkReverse(chunk, state, visitor)) return;
    }
    flushRemainingCarry(state, visitor);
  } finally {
    await handle.close();
  }
}

function parseJournalLine(
  line: string,
  meta: JournalTailLineMeta,
  skipMalformed: boolean,
): JournalEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JournalEntry;
    }
    if (meta.trailingFragment || meta.isLastLine || skipMalformed) return undefined;
    throw new SyntaxError('Journal entry must be a JSON object');
  } catch (error) {
    if (
      error instanceof SyntaxError &&
      (meta.trailingFragment || meta.isLastLine || skipMalformed)
    ) {
      return undefined;
    }
    throw error;
  }
}

export interface JournalInfoReadOptions extends JournalTailLineOptions {
  /**
   * Also resolve a command catalog the latest info left out (`sameAvailableCommands`) from the
   * whole info before it, scanning further back: up to most of a long journal. Default `false`:
   * only the tail entry is read, which is all host and process metadata needs.
   */
  resolveCommands?: boolean;
}

/**
 * The most recent `entry.info` in a journal, found by scanning backwards from EOF, and whether it
 * still leaves out its catalog (`sameAvailableCommands`, unless `resolveCommands`). An entry
 * appended from such an info keeps the marker so replay still finds the catalog.
 * Truncates an incomplete trailing write by default to match `readJournal` recovery semantics.
 */
export function readLastJournalInfoEntrySync(
  path: string,
  { resolveCommands = false, ...options }: JournalInfoReadOptions = {},
): { info: NativeSessionInfo; sameAvailableCommands?: true } | undefined {
  let found: { info: NativeSessionInfo; sameAvailableCommands?: true } | undefined;
  forEachJournalLineReverseSync(
    path,
    (line, { trailingFragment }) => {
      // Only a caller that leaves the file as it is gets to see an incomplete last write.
      if (trailingFragment) return true;
      const entry = JSON.parse(line) as { info?: NativeSessionInfo; sameAvailableCommands?: true };
      if (!entry.info) return true;
      if (!found) found = { info: entry.info };
      else if (entry.info.availableCommands)
        found = { info: { ...found.info, availableCommands: entry.info.availableCommands } };
      if (!entry.sameAvailableCommands) {
        delete found.sameAvailableCommands;
        return false;
      }
      if (!resolveCommands) {
        found.sameAvailableCommands = true;
        return false;
      }
      return true;
    },
    { truncateIncompleteTail: true, ...options },
  );
  return found;
}

/** The most recent `entry.info`; see `readLastJournalInfoEntrySync`. */
export function readLastJournalInfoSync(
  path: string,
  options?: JournalInfoReadOptions,
): NativeSessionInfo | undefined {
  return readLastJournalInfoEntrySync(path, options)?.info;
}

/**
 * Read trailing journal entries in ascending chronological order using reverse byte chunks.
 * Stops early once `limit` entries are collected or an event with `sequence <= afterSeq` is hit.
 */
export async function readJournalTailEntries(
  path: string,
  options?: JournalTailReadOptions,
): Promise<JournalEntry[]> {
  const { limit, afterSeq, chunkBytes, skipMalformed } = validateTailReadOptions(options);
  if (limit === 0) return [];
  const reversed: JournalEntry[] = [];
  await forEachJournalLineReverse(
    path,
    (line, meta) => {
      const entry = parseJournalLine(line, meta, skipMalformed);
      if (!entry) return true;
      if (afterSeq !== undefined && entry.event && entry.event.sequence <= afterSeq) {
        return false;
      }
      reversed.push(entry);
      return limit === undefined || reversed.length < limit;
    },
    { chunkBytes },
  );
  return reversed.reverse();
}

/**
 * Read trailing session events in ascending chronological order using reverse byte chunks.
 * `NativeSessionEvent.sequence` is 1-based and strictly monotonic across all generations of a
 * session journal (`record.events.length + 1`), so stopping at `sequence <= afterSeq` is exact.
 * Equivalent to `allEvents.filter(e => afterSeq === undefined || e.sequence > afterSeq).slice(-limit)`
 * without scanning earlier chunks of large journals.
 */
export async function readJournalTailEvents(
  path: string,
  options?: JournalTailReadOptions,
): Promise<NativeSessionEvent[]> {
  const { limit, afterSeq, chunkBytes, skipMalformed } = validateTailReadOptions(options);
  if (limit === 0) return [];
  const reversed: NativeSessionEvent[] = [];
  await forEachJournalLineReverse(
    path,
    (line, meta) => {
      const entry = parseJournalLine(line, meta, skipMalformed);
      if (!entry?.event) return true;
      if (afterSeq !== undefined && entry.event.sequence <= afterSeq) {
        return false;
      }
      reversed.push(entry.event);
      return limit === undefined || reversed.length < limit;
    },
    { chunkBytes },
  );
  return reversed.reverse();
}
