import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionReadResult,
} from '@farmslot/protocol';
import {
  canActOn,
  NATIVE_FOLLOW_LATEST,
  nativeFollowScrolled,
  nativeHistoryCanAct,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';
import type { ComposerPaste } from '@farmslot/protocol/native-session-models/composer-extras';

import {
  buildQuietTimelineRows,
  type NativeDisplayMode,
  type NativeQuietTurnItem,
} from './native-display-mode';

/**
 * Input is open for an open conversation this account may drive, while its history and run follow
 * the shared held-data rule: current, or only waiting for the reread a change called for.
 */
export function nativeConversationWritable(input: {
  allowed: boolean;
  ready: boolean;
  connected: boolean;
  history: ResourceQueryState<NativeSessionReadResult>;
  snapshot: NativeSessionReadResult | undefined;
  /** The worker's run, for a run-linked view. */
  run?: ResourceQueryState<unknown>;
  workerControl: boolean;
  /** The snapshot was live when the connection dropped, and nothing replaced it since. */
  liveUntilDrop?: boolean;
  now?: number;
}): boolean {
  const session = input.snapshot?.session;
  const now = input.now ?? Date.now();
  // Typing goes on through a short reconnect. Sending still waits: it checks the live connection.
  const reconnecting =
    !!input.liveUntilDrop &&
    input.connected &&
    input.history.status === 'stale' &&
    !input.history.error;
  return (
    !!session &&
    input.allowed &&
    input.ready &&
    !input.snapshot?.scope?.released &&
    (!input.run || canActOn(input.run, input.connected, now)) &&
    (reconnecting || nativeHistoryCanAct(input.history, input.snapshot, input.connected, now)) &&
    !['closed', 'failed', 'closing', 'starting'].includes(session.state) &&
    (session.workerManaged ? input.workerControl : !input.run)
  );
}

/**
 * One cell of the conversation list. Timeline rows are the items themselves, so a row
 * `nativeTimelineRows` kept is the same item and its cell can skip rendering.
 */
export type NativeTranscriptItem =
  | NativeTimelineRow
  | NativeQuietTurnItem
  | { kind: 'pending'; commandId: string }
  | { kind: 'request'; event: NativeSessionEvent }
  /** A recording made here that is not delivered yet. */
  | { kind: 'voice'; clipId: string };

export interface NativeTranscriptList {
  items: NativeTranscriptItem[];
  /** The work rows shown open. */
  openFolds: ReadonlySet<number>;
}

/**
 * The conversation's cells: its rows without the tools of closed folds, then the pending message
 * and the open requests. `foldIsOpen` takes a work row's key.
 */
export function nativeTranscriptList(
  rows: readonly NativeTimelineRow[],
  foldIsOpen: (key: number) => boolean,
  pendingCommandId: string | undefined,
  requests: readonly NativeSessionEvent[],
): NativeTranscriptList {
  const openFolds = new Set(
    rows.flatMap((row) => (row.kind === 'work' && foldIsOpen(row.key) ? [row.key] : [])),
  );
  const items: NativeTranscriptItem[] = rows.filter(
    (row) => row.kind === 'work' || row.fold === undefined || foldIsOpen(row.fold),
  );
  if (pendingCommandId !== undefined) items.push({ kind: 'pending', commandId: pendingCommandId });
  for (const event of requests) items.push({ kind: 'request', event });
  return { items, openFolds };
}

/**
 * Mode-aware conversation cells:
 * - `standard` / `verbose`: delegates to `nativeTranscriptList` with caller's `foldIsOpen`.
 * - `quiet`: collapses thinking, tool, and work rows into one expandable `quiet-turn` pill per turn.
 */
export function nativeTranscriptListForMode(
  rows: readonly NativeTimelineRow[],
  options: {
    mode: NativeDisplayMode;
    foldIsOpen: (key: number) => boolean;
    expandedQuietTurns: ReadonlySet<string>;
    sessionState?: NativeSessionInfo['state'];
    pendingCommandId: string | undefined;
    requests: readonly NativeSessionEvent[];
  },
): NativeTranscriptList {
  if (options.mode !== 'quiet') {
    return nativeTranscriptList(
      rows,
      options.foldIsOpen,
      options.pendingCommandId,
      options.requests,
    );
  }
  const items: NativeTranscriptItem[] = buildQuietTimelineRows(
    rows,
    options.expandedQuietTurns,
    options.sessionState,
  );
  if (options.pendingCommandId !== undefined) {
    items.push({ kind: 'pending', commandId: options.pendingCommandId });
  }
  for (const event of options.requests) items.push({ kind: 'request', event });
  return { items, openFolds: new Set() };
}

/** A cell's key: the key each of these always had in the conversation. */
export function nativeTranscriptItemKey(item: NativeTranscriptItem): string {
  switch (item.kind) {
    case 'work':
      return `work:${item.key}`;
    case 'quiet-turn':
      return item.turnKey;
    case 'entry':
      return String(item.key);
    case 'pending':
      return item.commandId;
    case 'request':
      return `${item.event.generation}:${item.event.request?.id}`;
    case 'voice':
      return `voice:${item.clipId}`;
  }
}

/** Cells recycle within a type: a tool reuses a tool's cell, a message a message's. */
export function nativeTranscriptItemType(item: NativeTranscriptItem): string {
  return item.kind === 'entry' ? item.entry.kind : item.kind;
}

/** Entries newer than `key`. Older history loaded above the reader is not news. */
export function entriesAfter(
  entries: readonly NativeTimelineEntry[],
  key: number | undefined,
): number {
  if (key === undefined) return entries.length;
  let added = 0;
  while (added < entries.length && entries[entries.length - 1 - added]!.key > key) added += 1;
  return added;
}

/**
 * The reader is farther from the conversation's end than the follow slack. A jump to the end from
 * here moves, so it sends scroll events; from nearer, it may send none.
 */
export function nativeAwayFromEnd(distanceFromEnd: number): boolean {
  return !nativeFollowScrolled(NATIVE_FOLLOW_LATEST, distanceFromEnd).following;
}

/** How long a fling holds the reader's place after its last scroll event: Android can drop its end. */
export const NATIVE_FLING_HOLD_MS = 400;

/**
 * How long a drag holds the reader's place after its last scroll event. Android can cancel a drag
 * (a rejected palm touch) with no drag end and no focus loss; this expiry ends it.
 */
export const NATIVE_DRAG_HOLD_MS = 60_000;

/**
 * What a change in the list's content or height does to the reader's place: keep the end in view
 * (`pin`), re-read whether the reader is still at the end after opening a cell (`recheck`), or
 * leave it (`hold`). A finger on the list or its fling owns the position, so it always holds:
 * otherwise the next streamed token pulls a reader who just began scrolling up back to the end.
 */
export function nativeFollowAction(input: {
  following: boolean;
  userScrolling: boolean;
  disclosed: boolean;
}): 'pin' | 'recheck' | 'hold' {
  if (input.disclosed) return 'recheck';
  return input.following && !input.userScrolling ? 'pin' : 'hold';
}

export interface SavedConversationControls<TPending = unknown> {
  draft?: string;
  /** The one message an older version kept; read into `outbox`, never written. */
  pending?: TPending;
  /** Sent messages the host has not queued or shown yet, oldest first. */
  outbox?: TPending[];
  queued?: TPending[];
  responses?: string[];
  /** Large pasted texts held beside the draft. */
  pastes?: ComposerPaste[];
}

export interface ConversationDraftRequest {
  text: string;
  seq: number;
  /** When true, preserve any existing non-empty unsent text rather than overwriting it. */
  preserveExisting?: boolean;
}

export function mergeIncomingConversationDraft(
  existingDraft: string | undefined,
  incomingText: string,
  preserveExisting = false,
): string {
  if (!preserveExisting) return incomingText;
  const incomingTrimmed = incomingText.trim();
  const rawExisting = existingDraft ?? '';
  const existingTrimmed = rawExisting.trim();
  if (!existingTrimmed) return incomingTrimmed;
  if (
    !incomingTrimmed ||
    existingTrimmed === incomingTrimmed ||
    existingTrimmed.includes(incomingTrimmed)
  ) {
    return rawExisting;
  }
  return `${rawExisting.trimEnd()}\n\n${incomingTrimmed}`;
}

export interface RestoredConversationControls<TPending = unknown> {
  draft: string;
  pending: TPending[];
  queued: TPending[];
  responses: string[];
  appliedSeq?: number;
  shouldPersist: boolean;
}

/**
 * Decides whether an incoming Ask draft request can persist immediately or must wait
 * for AsyncStorage restoration to finish so pending/responses delivery journals are never wiped.
 */
export function planIncomingDraftRequest(input: {
  request?: ConversationDraftRequest;
  lastAppliedSeq?: number;
  restored: boolean;
}):
  | { action: 'ignore' }
  | { action: 'defer'; request: ConversationDraftRequest }
  | { action: 'apply'; request: ConversationDraftRequest } {
  const { request, lastAppliedSeq, restored } = input;
  if (!request || request.seq === lastAppliedSeq) return { action: 'ignore' };
  if (!restored) return { action: 'defer', request };
  return { action: 'apply', request };
}

/**
 * Resolves conversation controls after AsyncStorage restoration completes.
 * A deferred Ask request or one-shot queued handoff overrides any previously saved draft text
 * (including empty string) while preserving restored pending and responses journals.
 */
export function resolveRestoredConversationControls<TPending>(input: {
  saved?: SavedConversationControls<TPending>;
  routeDraft?: string;
  queuedDraft?: string | { text: string; preserveExisting?: boolean };
  pendingRequest?: ConversationDraftRequest;
  lastAppliedSeq?: number;
}): RestoredConversationControls<TPending> {
  const legacy = input.saved?.pending;
  const pending = [...(legacy ? [legacy] : []), ...(input.saved?.outbox ?? [])];
  const queued = input.saved?.queued ?? [];
  const responses = input.saved?.responses ?? [];
  const request = input.pendingRequest;
  if (request && request.seq !== input.lastAppliedSeq) {
    return {
      draft: mergeIncomingConversationDraft(
        input.saved?.draft,
        request.text,
        request.preserveExisting,
      ),
      pending,
      queued,
      responses,
      appliedSeq: request.seq,
      shouldPersist: true,
    };
  }
  if (input.queuedDraft !== undefined) {
    const queuedText =
      typeof input.queuedDraft === 'string' ? input.queuedDraft : input.queuedDraft.text;
    const preserveExisting =
      typeof input.queuedDraft === 'string' ? false : Boolean(input.queuedDraft.preserveExisting);
    return {
      draft: mergeIncomingConversationDraft(input.saved?.draft, queuedText, preserveExisting),
      pending,
      queued,
      responses,
      appliedSeq: input.lastAppliedSeq,
      shouldPersist: true,
    };
  }
  return {
    draft: input.saved?.draft ?? input.routeDraft ?? '',
    pending,
    queued,
    responses,
    appliedSeq: input.lastAppliedSeq,
    shouldPersist: false,
  };
}
