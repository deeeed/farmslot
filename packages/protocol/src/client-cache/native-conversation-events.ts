import {
  accumulateNativeSessionAnalytics,
  hasNativeSessionAnalyticsAccumulatorData,
} from '../native-session-models/session-analytics.js';
import { extractOpeningPromptFromEvents } from '../native-session-models/session-origin.js';
import {
  NATIVE_CONVERSATION_LIMITS,
  type NativeConversationCursor,
  type NativeConversationOmission,
  type NativeConversationReset,
  type NativeConversationUpdate,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionOpeningPrompt,
  type NativeSessionReadParams,
  type NativeSessionReadResult,
  type NativeSessionTargetParams,
} from '../rpc/native-session.js';
import type {
  WorkerSessionHistoryDeltaPayload,
  WorkerSessionHistorySnapshot,
} from '../rpc/worker-session-history.js';

import { canonicalResourceJson } from './keys.js';
import {
  applyToolOutputDelta,
  MAX_TOOL_OUTPUT_DELTA_BYTES,
  storedNativeHistoryMatches,
} from './native-history.js';

const encoder = new TextEncoder();
const MAX_PROJECTION_BYTES = NATIVE_CONVERSATION_LIMITS.projectionBytes;

export const conversationJsonBytes = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).byteLength;

function parseFiniteIso(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Return the chronologically newer of two ISO timestamps (ignoring invalid strings). */
export function newerIsoTimestamp(
  current: string | undefined,
  candidate: string | undefined,
): string | undefined {
  const candidateMs = parseFiniteIso(candidate);
  if (candidateMs === null || !candidate) return current;
  const currentMs = parseFiniteIso(current);
  if (currentMs === null || !current) return candidate;
  return candidateMs >= currentMs ? candidate : current;
}

/** Latest valid ISO `at` timestamp across a list of conversation events. */
export function latestEventTimestamp(events: readonly NativeSessionEvent[]): string | undefined {
  let latest: string | undefined;
  for (const event of events) {
    latest = newerIsoTimestamp(latest, event.at);
  }
  return latest;
}

interface ProjectionState {
  events: NativeSessionEvent[];
  omissions: NativeConversationOmission[];
  retainedBytes: number;
  historyBefore: number;
}

function evictFrontEvents(
  state: ProjectionState,
  incomingBytes = 0,
  enforceRowLimit = false,
): void {
  while (
    (state.retainedBytes + incomingBytes > MAX_PROJECTION_BYTES ||
      (enforceRowLimit && state.events.length > NATIVE_CONVERSATION_LIMITS.projectionRows)) &&
    state.events.length > 1
  ) {
    const removed = state.events.shift()!;
    state.retainedBytes -= conversationJsonBytes(removed);
    state.historyBefore = state.events[0]!.sequence - 1;
    const omission = state.omissions.findIndex((item) => item.anchorSequence === removed.sequence);
    if (omission >= 0) state.omissions.splice(omission, 1);
  }
}

function mergeStreamingTextEvent(
  state: ProjectionState,
  event: NativeSessionEvent,
  last: NativeSessionEvent,
): void {
  const nextDuration = event.durationMs ?? last.durationMs;
  const durationDelta =
    event.durationMs === undefined
      ? 0
      : last.durationMs === undefined
        ? conversationJsonBytes({ durationMs: event.durationMs }) - 1
        : String(event.durationMs).length - String(last.durationMs).length;
  const added = conversationJsonBytes(event.text ?? '') - 2 + durationDelta;
  const omitted = state.omissions.find((item) => item.anchorSequence === last.sequence);
  if (omitted) {
    omitted.through = event.sequence;
    return;
  }
  if (state.retainedBytes + added > MAX_PROJECTION_BYTES) {
    evictFrontEvents(state, added);
    if (state.retainedBytes + added > MAX_PROJECTION_BYTES) {
      state.omissions.push({
        anchorSequence: last.sequence,
        after: event.sequence - 1,
        through: event.sequence,
      });
      return;
    }
  }
  state.events[state.events.length - 1] = {
    ...last,
    text: (last.text ?? '') + (event.text ?? ''),
    ...(nextDuration !== undefined ? { durationMs: nextDuration } : {}),
  };
  state.retainedBytes += added;
}

function mergeToolOutputDelta(
  events: NativeSessionEvent[],
  event: NativeSessionEvent,
  retainedBytes: number,
): number {
  if (!event.nativeId || !event.chunk) return retainedBytes;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const candidate = events[idx];
    if (
      !candidate ||
      candidate.nativeId !== event.nativeId ||
      candidate.commandId !== event.commandId ||
      candidate.generation !== event.generation
    ) {
      continue;
    }
    if (candidate.type === 'tool.completed') break;
    if (candidate.type !== 'tool.started') continue;
    const updatedTool = applyToolOutputDelta(
      candidate.tool,
      event.chunk,
      MAX_TOOL_OUTPUT_DELTA_BYTES,
    );
    if (updatedTool) {
      const updated = { ...candidate, tool: updatedTool };
      const delta = conversationJsonBytes(updated) - conversationJsonBytes(candidate);
      events[idx] = updated;
      return retainedBytes + delta;
    }
    break;
  }
  return retainedBytes;
}

export interface AppliedConversationDelta {
  cursor: number;
  events: NativeSessionEvent[];
  omissions: NativeConversationOmission[];
  retainedBytes: number;
  historyBefore: number;
  lastEventAt?: string;
}

/**
 * Fold incoming delta/replay events into the bounded conversation projection while tracking
 * `lastEventAt` across merged text/thinking deltas, folded tool output deltas, and omissions.
 */
export function applyConversationDeltaEvents(
  previous: {
    cursor: number;
    events: readonly NativeSessionEvent[];
    omissions?: readonly NativeConversationOmission[];
    retainedBytes: number;
    historyBefore: number;
    lastEventAt?: string;
  },
  update: Extract<NativeConversationUpdate, { kind: 'delta' | 'replay' }>,
): AppliedConversationDelta {
  let cursor = previous.cursor;
  const state: ProjectionState = {
    events: [...previous.events],
    omissions: previous.omissions?.map((item) => ({ ...item })) ?? [],
    retainedBytes: previous.retainedBytes,
    historyBefore: previous.historyBefore,
  };
  let lastEventAt = previous.lastEventAt ?? latestEventTimestamp(previous.events);

  for (const event of update.page.events) {
    if (event.sequence <= cursor) continue;
    if (event.sequence !== cursor + 1 || event.sessionId !== update.cursor.sessionId) {
      throw new Error('Conversation event gap');
    }
    cursor = event.sequence;
    lastEventAt = newerIsoTimestamp(lastEventAt, event.at);
    const last = state.events.at(-1);
    if (
      (event.type === 'text.delta' || event.type === 'thinking.delta') &&
      last?.type === event.type &&
      event.commandId === last.commandId &&
      event.generation === last.generation
    ) {
      mergeStreamingTextEvent(state, event, last);
    } else if (event.type === 'tool.output.delta') {
      state.retainedBytes = mergeToolOutputDelta(state.events, event, state.retainedBytes);
    } else {
      state.events.push(event);
      state.retainedBytes += conversationJsonBytes(event);
    }
    evictFrontEvents(state, 0, true);
  }

  return {
    cursor,
    events: state.events,
    omissions: state.omissions,
    retainedBytes: state.retainedBytes,
    historyBefore: state.historyBefore,
    lastEventAt,
  };
}

/**
 * Determine the pinned opening prompt on a conversation reset/initial replay:
 * prefer server-provided `openingPrompt`, else extract lazily when `historyBefore` starts at
 * the scope origin, else preserve a previously captured prompt from the same source.
 */
export function resolveResetOpeningPrompt(
  snapshot: Pick<NativeConversationReset, 'openingPrompt' | 'events' | 'historyBefore' | 'scope'>,
  previousOpeningPrompt: NativeSessionOpeningPrompt | undefined,
  sameSource: boolean,
): NativeSessionOpeningPrompt | undefined {
  if (snapshot.openingPrompt) return snapshot.openingPrompt;
  const scopeStart = snapshot.scope?.startAfter ?? 0;
  if (snapshot.historyBefore <= scopeStart) {
    return extractOpeningPromptFromEvents(snapshot.events);
  }
  return sameSource ? previousOpeningPrompt : undefined;
}

/**
 * Preserve an already-captured opening prompt across delta/replay updates, or lazily capture
 * the earliest command while the conversation projection still starts at the scope origin.
 */
export function resolveDeltaOpeningPrompt(
  previous: Pick<NativeConversationReset, 'openingPrompt' | 'historyBefore' | 'scope'>,
  incomingEvents: readonly NativeSessionEvent[],
): NativeSessionOpeningPrompt | undefined {
  if (previous.openingPrompt) return previous.openingPrompt;
  const scopeStart = previous.scope?.startAfter ?? 0;
  if (previous.historyBefore > scopeStart) return undefined;
  return extractOpeningPromptFromEvents(incomingEvents);
}

/**
 * Resolve cumulative session analytics on a conversation reset/initial replay:
 * prefer server-provided `analytics`, else fold retained events onto previous analytics from the
 * same source (when older hosts omit `analytics`) or fold from the snapshot window.
 */
export function resolveResetAnalytics(
  snapshot: Pick<NativeConversationReset, 'analytics' | 'events' | 'historyBefore' | 'scope'>,
  previousAnalytics: NativeSessionAnalyticsAccumulator | undefined,
  sameSource: boolean,
): NativeSessionAnalyticsAccumulator | undefined {
  const scopeStart = snapshot.scope?.startAfter ?? 0;
  const seed = snapshot.analytics
    ? snapshot.analytics
    : snapshot.historyBefore > scopeStart && sameSource
      ? previousAnalytics
      : undefined;
  const acc = accumulateNativeSessionAnalytics(snapshot.events, seed);
  return hasNativeSessionAnalyticsAccumulatorData(acc) ? acc : undefined;
}

/** Incrementally fold incoming delta/replay events into cumulative session analytics. */
export function resolveDeltaAnalytics(
  previous: Pick<NativeConversationReset, 'analytics'>,
  incomingEvents: readonly NativeSessionEvent[],
): NativeSessionAnalyticsAccumulator | undefined {
  const acc = accumulateNativeSessionAnalytics(incomingEvents, previous.analytics);
  return hasNativeSessionAnalyticsAccumulatorData(acc) ? acc : undefined;
}

/** Resolve pinned opening prompt and cumulative analytics together on a reset/initial replay. */
export function resolveResetPinnedState(
  snapshot: Pick<
    NativeConversationReset,
    'openingPrompt' | 'analytics' | 'events' | 'historyBefore' | 'scope'
  >,
  previous: Pick<NativeConversationReset, 'openingPrompt' | 'analytics'> | undefined,
  sameSource: boolean,
): Partial<Pick<NativeConversationReset, 'openingPrompt' | 'analytics'>> {
  const openingPrompt = resolveResetOpeningPrompt(snapshot, previous?.openingPrompt, sameSource);
  const analytics = resolveResetAnalytics(snapshot, previous?.analytics, sameSource);
  return {
    ...(openingPrompt ? { openingPrompt } : {}),
    ...(analytics ? { analytics } : {}),
  };
}

/** Resolve pinned opening prompt and cumulative analytics together on a delta/replay update. */
export function resolveDeltaPinnedState(
  previous: Pick<
    NativeConversationReset,
    'openingPrompt' | 'analytics' | 'events' | 'historyBefore' | 'scope'
  >,
  incomingEvents: readonly NativeSessionEvent[],
): Partial<Pick<NativeConversationReset, 'openingPrompt' | 'analytics'>> {
  const openingPrompt = resolveDeltaOpeningPrompt(previous, incomingEvents);
  const analytics = resolveDeltaAnalytics(previous, incomingEvents);
  return {
    ...(openingPrompt ? { openingPrompt } : {}),
    ...(analytics ? { analytics } : {}),
  };
}

/**
 * Maximum number of early journal events fetched in the single best-effort fallback probe
 * against older gateways/nodes that do not yet send `openingPrompt` on reset snapshots.
 */
export const OPENING_PROMPT_FALLBACK_PAGE_LIMIT = 20;

/**
 * Backwards-compatible fallback for older gateways/nodes that do not yet send `openingPrompt`
 * on reset snapshots when `historyBefore > scopeStart`: fetches a single bounded early page.
 */
export async function fetchOpeningPromptFallback(options: {
  target: NativeSessionTargetParams;
  snapshot: Pick<
    NativeConversationReset,
    'openingPrompt' | 'events' | 'historyBefore' | 'scope' | 'session'
  >;
  readPage: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isCurrent: () => boolean;
  onResolved: (prompt: NativeSessionOpeningPrompt) => void;
}): Promise<NativeSessionOpeningPrompt | undefined> {
  const { target, snapshot, readPage, isCurrent, onResolved } = options;
  if (snapshot.openingPrompt) return snapshot.openingPrompt;
  const scopeStart = snapshot.scope?.startAfter ?? 0;
  if (snapshot.historyBefore <= scopeStart) {
    return extractOpeningPromptFromEvents(snapshot.events);
  }
  try {
    const page = await readPage({
      ...target,
      after: scopeStart,
      limit: OPENING_PROMPT_FALLBACK_PAGE_LIMIT,
    });
    if (!isCurrent()) return undefined;
    if (
      !storedNativeHistoryMatches(target, page) ||
      page.session.ownerPrincipalId !== snapshot.session.ownerPrincipalId ||
      page.session.generation !== snapshot.session.generation
    ) {
      return undefined;
    }
    const prompt = extractOpeningPromptFromEvents(page.events);
    if (prompt) onResolved(prompt);
    return prompt;
  } catch (error) {
    // Fallback read is best-effort against older hosts; callers still have the active window.
    void error;
    return undefined;
  }
}

export function openingPromptSourceKey(
  snapshot: Pick<NativeConversationReset, 'session'> & { streamCursor?: NativeConversationCursor },
): string {
  const cursor = snapshot.streamCursor;
  return canonicalResourceJson({
    hostGeneration: cursor?.hostGeneration ?? '',
    generation: snapshot.session.generation,
    worker: cursor?.worker ?? null,
  });
}

export function resolveEntryOpeningPrompt<
  TSnapshot extends NativeConversationReset & { streamCursor?: NativeConversationCursor },
  TState extends { status: string; data?: TSnapshot },
>(options: {
  entry: {
    state: TState;
    subscriptionId?: string;
    ticket: number;
    openingPromptAttemptedSource?: string;
  };
  target: NativeSessionTargetParams;
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isDisposed: () => boolean;
  currentEpoch: () => number;
  notify: () => void;
  save: () => Promise<void>;
}): Promise<NativeSessionOpeningPrompt | undefined> {
  const { entry, target, readPage, isDisposed, currentEpoch, notify, save } = options;
  const source = entry.state.data;
  if (entry.state.status !== 'ready' || !entry.subscriptionId || !source || !readPage)
    return Promise.resolve(source?.openingPrompt);
  if (source.openingPrompt) return Promise.resolve(source.openingPrompt);
  if (source.historyBefore <= (source.scope?.startAfter ?? 0)) return Promise.resolve(undefined);
  const sourceKey = openingPromptSourceKey(source);
  if (entry.openingPromptAttemptedSource === sourceKey) return Promise.resolve(undefined);
  entry.openingPromptAttemptedSource = sourceKey;
  const ticket = entry.ticket;
  const readingEpoch = currentEpoch();
  return fetchOpeningPromptFallback({
    target,
    snapshot: source,
    readPage,
    isCurrent: () => !isDisposed() && entry.ticket === ticket && currentEpoch() === readingEpoch,
    onResolved: (openingPrompt) => {
      const current = entry.state.data;
      if (!current || openingPromptSourceKey(current) !== sourceKey) return;
      entry.state = { ...entry.state, data: { ...current, openingPrompt } };
      notify();
      void save();
    },
  });
}

export async function readEntrySessionFromHost<
  TState extends { status: string; data?: Pick<NativeConversationReset, 'session'> },
>(
  entry: { state: TState; subscriptionId?: string },
  target: NativeSessionTargetParams,
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>,
): Promise<NativeSessionInfo> {
  const source = entry.state.data?.session;
  if (entry.state.status !== 'ready' || !entry.subscriptionId || !source || !readPage)
    throw new Error('Wait for the current conversation before checking its host policy');
  const page = await readPage({ ...target, limit: 1 });
  if (
    !storedNativeHistoryMatches(target, page) ||
    page.session.ownerPrincipalId !== source.ownerPrincipalId ||
    page.session.generation !== source.generation
  )
    throw new Error('Native session source changed while checking its host policy');
  return page.session;
}

/** Legacy completed-message rows keep their original identities. Never turn TUI output into native events. */
export function applyLegacyConversationDelta(
  previous: WorkerSessionHistorySnapshot,
  payload: WorkerSessionHistoryDeltaPayload,
  selection: { slotId?: string; runId?: string },
): WorkerSessionHistorySnapshot {
  if (
    (selection.slotId && payload.slotId !== selection.slotId) ||
    (selection.runId && payload.runId !== selection.runId)
  )
    return previous;
  const retarget = payload.reset === true && !selection.runId && payload.runId !== previous.runId;
  if (
    !retarget &&
    (payload.runId !== previous.runId ||
      payload.role !== previous.role ||
      payload.contextId !== previous.contextId)
  )
    return previous;
  const messages = payload.reset
    ? payload.messages
    : [...previous.messages, ...payload.messages].slice(-300);
  return {
    ...previous,
    runId: payload.runId,
    role: payload.role,
    contextId: payload.contextId,
    runner: payload.runner,
    model: payload.model ?? previous.model,
    runnerSessionPath: payload.runnerSessionPath ?? previous.runnerSessionPath,
    source: payload.source,
    messages,
    cursor: payload.cursor,
    degradedReason: payload.degradedReason,
    generatedAt: payload.generatedAt,
  };
}
