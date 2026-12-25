import type { NativeSessionSummary } from './native-session-summary.js';

export interface NativeSessionListParams {
  /** One node's sessions; every node's without it. */
  executionNodeId?: string;
  /**
   * The revision the reader holds, or `null` for a reader that holds none but accepts a delta next
   * time. Without it the reply is the plain list, with no revision.
   */
  since?: string | null;
}

export interface NativeSessionListResult {
  sessions: NativeSessionSummary[];
  unavailableExecutionNodes?: Array<{ executionNodeId: string; message: string }>;
  /**
   * Names this list for the reader's next `since`. It means nothing to another reader. It ends in
   * the `sessionListCheck` of the rows, so a reader can tell whether its own rows still fit it.
   */
  revision?: string;
}

/** How to build the current list from the one the reader holds. */
export interface NativeSessionListDelta {
  /** The revision this delta applies to: the reader's `since`. */
  from: string;
  /** Rows the held list has no equal of, whole, in list order. */
  rows: NativeSessionSummary[];
  /** The list in order: a number takes that many of `rows`, a pair copies held rows `[start, count]`. */
  order: Array<number | [start: number, count: number]>;
}

/** What answers a `since`: everything about the list but its rows, which `delta` describes. */
export interface NativeSessionListDeltaResult extends Omit<NativeSessionListResult, 'sessions'> {
  sessions?: undefined;
  revision: string;
  delta: NativeSessionListDelta;
}

export type NativeSessionListReply =
  | (NativeSessionListResult & { delta?: undefined })
  | NativeSessionListDeltaResult;

/** What `sessionListCheck` compares of a row: whose it is, and how long its JSON is. */
export function sessionRowMark(
  row: Pick<NativeSessionSummary, 'executionNodeId' | 'id'>,
  json = JSON.stringify(row),
): string {
  return `${row.executionNodeId} ${row.id} ${json.length}\n`;
}

/** A short check (FNV-1a) of a list's rows in order, cheap enough for a phone to run on each reply. */
export function sessionListCheck(marks: readonly string[]): string {
  let sum = 0x811c9dc5;
  for (const mark of marks)
    for (let index = 0; index < mark.length; index++)
      sum = Math.imul(sum ^ mark.charCodeAt(index), 0x01000193);
  return `${marks.length}-${(sum >>> 0).toString(36)}`;
}
