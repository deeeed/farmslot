import type { NativeSessionEvent, NativeSessionTargetParams } from './native-session.js';

/** Longest subagent identifier `native.session.subagent.read` accepts. */
export const NATIVE_SUBAGENT_ID_MAX_LENGTH = 200;
/** Most projected events one `native.session.subagent.read` page returns. */
export const NATIVE_SUBAGENT_READ_MAX_EVENTS = 400;

/**
 * Where a subagent page came from: the child's own verified transcript file on the execution
 * host, or the parent journal's events scoped to that subagent.
 */
export type NativeSubagentReadSource = 'transcript' | 'parent';

/** One bounded page of a subagent's activity, read on the session's execution host. */
export interface NativeSessionSubagentReadParams extends NativeSessionTargetParams {
  /** A subagent `id` or `childSessionId` the parent session already reported. */
  subagentId: string;
  /** Opaque cursor from the previous page; omitted reads from the start. */
  cursor?: string;
}

export interface NativeSessionSubagentReadResult {
  subagentId: string;
  source: NativeSubagentReadSource;
  /**
   * Activity projected into session events (`command.submitted`, `text.delta`, `thinking.delta`,
   * `tool.started`, `tool.completed`, `subagent.*`) so clients reuse their parent timeline.
   */
  events: NativeSessionEvent[];
  /** Pass back to read only what arrived after this page. */
  cursor: string;
  /** Another read now advances: read again at once. False while waiting on a row being written. */
  hasMore: boolean;
  /**
   * Earlier pages no longer apply: the child transcript was replaced (another file, or one shorter
   * than the cursor) or the source changed. Drop them and keep this page.
   */
  reset?: boolean;
}

export type NativeSubagentReadCursor =
  /** `file` tags the transcript's identity, so a replaced file reads again from its start. */
  | { source: 'transcript'; offset: number; sequence: number; file: number }
  | { source: 'parent'; after: number };

/** Encode a subagent page cursor. Clients treat it as opaque. */
export function encodeNativeSubagentCursor(cursor: NativeSubagentReadCursor): string {
  return cursor.source === 'transcript'
    ? `t1.${cursor.offset}.${cursor.sequence}.${cursor.file}`
    : `p1.${cursor.after}`;
}

/** Decode a cursor from a client; anything malformed reads from the start. */
export function decodeNativeSubagentCursor(value: unknown): NativeSubagentReadCursor | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split('.');
  const numbers = parts.slice(1).map(Number);
  if (!numbers.every((n) => Number.isSafeInteger(n) && n >= 0)) return undefined;
  if (parts[0] === 't1' && numbers.length === 3)
    return { source: 'transcript', offset: numbers[0]!, sequence: numbers[1]!, file: numbers[2]! };
  if (parts[0] === 'p1' && numbers.length === 1) return { source: 'parent', after: numbers[0]! };
  return undefined;
}
