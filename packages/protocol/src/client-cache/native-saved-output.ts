import type {
  NativeSessionEvent,
  NativeSessionReadResult,
  NativeSessionTool,
} from '../rpc/native-session.js';

import { nativeTimeline, type NativeTimelineEntry } from './native-history.js';

/** Saved output pages are read 200 events at a time, like the gateway journal page. */
export const SAVED_OUTPUT_PAGE_SIZE = 200;

export type SavedOutputFilter = 'all' | 'messages' | 'tools' | 'errors';

export const SAVED_OUTPUT_FILTERS: readonly { id: SavedOutputFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'messages', label: 'Messages' },
  { id: 'tools', label: 'Tools' },
  { id: 'errors', label: 'Errors' },
];

/**
 * The journal range a saved output viewer has read: adjacent pages are kept together so a tool
 * call that started on one page and finished on the next shows as one card.
 */
export interface SavedOutputWindow {
  sessionId: string;
  generation: string;
  /** Exclusive lower bound of the loaded range. */
  startAfter: number;
  /** Inclusive upper bound of the loaded range (the last page cursor). */
  cursor: number;
  /** Exclusive lower bound of the whole history (a worker lease window starts later than 0). */
  scopeStartAfter: number;
  /** More journal events exist after `cursor`. */
  hasMore: boolean;
  events: NativeSessionEvent[];
}

/** Events from both lists, one per sequence, in journal order. */
export function mergeSavedOutputEvents(
  existing: readonly NativeSessionEvent[],
  incoming: readonly NativeSessionEvent[],
): NativeSessionEvent[] {
  const bySequence = new Map<number, NativeSessionEvent>();
  for (const event of existing) bySequence.set(event.sequence, event);
  for (const event of incoming) bySequence.set(event.sequence, event);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * Adds a page read with `after` to the window. A page from another session or generation, or
 * one that neither overlaps nor touches the loaded range, starts a new window.
 */
export function applySavedOutputPage(
  window: SavedOutputWindow | undefined,
  after: number,
  page: NativeSessionReadResult,
): SavedOutputWindow {
  const scopeStartAfter = page.scope?.startAfter ?? 0;
  const fresh: SavedOutputWindow = {
    sessionId: page.session.id,
    generation: page.session.generation,
    startAfter: Math.max(after, scopeStartAfter),
    cursor: page.cursor,
    scopeStartAfter,
    hasMore: page.hasMore,
    events: mergeSavedOutputEvents([], page.events),
  };
  if (
    !window ||
    window.sessionId !== fresh.sessionId ||
    window.generation !== fresh.generation ||
    fresh.startAfter > window.cursor ||
    fresh.cursor < window.startAfter
  ) {
    return fresh;
  }
  const extendsEnd = fresh.cursor >= window.cursor;
  return {
    ...window,
    startAfter: Math.min(window.startAfter, fresh.startAfter),
    cursor: Math.max(window.cursor, fresh.cursor),
    scopeStartAfter,
    hasMore: extendsEnd ? fresh.hasMore : window.hasMore,
    events: mergeSavedOutputEvents(window.events, page.events),
  };
}

/** The `after` cursor of the page before the loaded range, or undefined at the start. */
export function savedOutputPreviousAfter(
  window: SavedOutputWindow | undefined,
): number | undefined {
  if (!window || window.startAfter <= window.scopeStartAfter) return undefined;
  return Math.max(window.scopeStartAfter, window.startAfter - SAVED_OUTPUT_PAGE_SIZE);
}

/** The `after` cursor of the page after the loaded range, or undefined at the end. */
export function savedOutputNextAfter(window: SavedOutputWindow | undefined): number | undefined {
  return window?.hasMore ? window.cursor : undefined;
}

/** Timeline entries of the loaded range, with started/output/completed tool events as one card. */
export function savedOutputTimeline(
  window: SavedOutputWindow | undefined,
  options: { includeThinking: boolean },
): NativeTimelineEntry[] {
  if (!window) return [];
  return nativeTimeline(window.events, { includeThinking: options.includeThinking });
}

export type SavedOutputToolState = 'completed' | 'failed' | 'unfinished';

const FAILED_STATUSES = new Set(['failed', 'failure', 'error', 'errored']);

/** A saved tool card's outcome; a call with no completion in the journal is `unfinished`. */
export function savedOutputToolState(entry: NativeTimelineEntry): SavedOutputToolState {
  const status = entry.event.tool?.status?.toLowerCase();
  if ((status && FAILED_STATUSES.has(status)) || entry.event.status === 'failed') return 'failed';
  return entry.event.type === 'tool.started' ? 'unfinished' : 'completed';
}

/** Failed tools, runner errors, and turns or sessions that ended failed. */
export function isSavedOutputError(entry: NativeTimelineEntry): boolean {
  if (entry.kind === 'tool') return savedOutputToolState(entry) === 'failed';
  if (entry.kind !== 'status') return false;
  return entry.event.type === 'error' || entry.event.status === 'failed';
}

function matchesFilter(entry: NativeTimelineEntry, filter: SavedOutputFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'messages':
      return entry.kind === 'user' || entry.kind === 'assistant' || entry.kind === 'thinking';
    case 'tools':
      return entry.kind === 'tool' || entry.kind === 'changes';
    case 'errors':
      return isSavedOutputError(entry);
  }
}

/** Raw tool input and output as indented JSON, the same shape the live tool card shows. */
export function savedOutputRawTool(tool: NativeSessionTool | undefined): {
  input?: string;
  output?: string;
} {
  const format = (value: unknown) =>
    typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return {
    ...(tool?.input !== undefined ? { input: format(tool.input) } : {}),
    ...(tool?.output !== undefined ? { output: format(tool.output) } : {}),
  };
}

/** Upper bound on raw tool text searched per card, so one huge output cannot stall typing. */
const SEARCH_RAW_CHARS = 20_000;

function searchableText(entry: NativeTimelineEntry): string {
  const tool = entry.event.tool;
  if (!tool) return entry.text;
  const raw = savedOutputRawTool(tool);
  return [
    entry.text,
    tool.name,
    tool.title,
    tool.command,
    ...(tool.paths ?? []),
    raw.input?.slice(0, SEARCH_RAW_CHARS),
    raw.output?.slice(0, SEARCH_RAW_CHARS),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Entries of the chosen kind whose text, command, paths or raw tool data contain `query`. */
export function filterSavedOutput(
  entries: readonly NativeTimelineEntry[],
  filter: SavedOutputFilter,
  query: string,
): NativeTimelineEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      matchesFilter(entry, filter) &&
      (!needle || searchableText(entry).toLowerCase().includes(needle)),
  );
}
