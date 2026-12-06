import {
  NATIVE_CONVERSATION_LIMITS,
  type NativeConversationOmission,
  type NativeConversationUpdate,
  type NativeSessionEvent,
} from '../rpc/native-session.js';

import { applyToolOutputDelta, MAX_TOOL_OUTPUT_DELTA_BYTES } from './native-history.js';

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

function mergeStreamingTextEvent(
  events: NativeSessionEvent[],
  omissions: NativeConversationOmission[],
  event: NativeSessionEvent,
  last: NativeSessionEvent,
  retainedBytes: number,
): number {
  const nextDuration = event.durationMs ?? last.durationMs;
  const durationDelta =
    event.durationMs === undefined
      ? 0
      : last.durationMs === undefined
        ? conversationJsonBytes({ durationMs: event.durationMs }) - 1
        : String(event.durationMs).length - String(last.durationMs).length;
  const added = conversationJsonBytes(event.text ?? '') - 2 + durationDelta;
  const omitted = omissions.find((item) => item.anchorSequence === last.sequence);
  if (omitted) {
    omitted.through = event.sequence;
    return retainedBytes;
  }
  if (retainedBytes + added > MAX_PROJECTION_BYTES) {
    omissions.push({
      anchorSequence: last.sequence,
      after: event.sequence - 1,
      through: event.sequence,
    });
    return retainedBytes;
  }
  events[events.length - 1] = {
    ...last,
    text: (last.text ?? '') + (event.text ?? ''),
    ...(nextDuration !== undefined ? { durationMs: nextDuration } : {}),
  };
  return retainedBytes + added;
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
  const events = [...previous.events];
  const omissions = previous.omissions?.map((item) => ({ ...item })) ?? [];
  let retainedBytes = previous.retainedBytes;
  let historyBefore = previous.historyBefore;
  let lastEventAt = previous.lastEventAt ?? latestEventTimestamp(previous.events);

  for (const event of update.page.events) {
    if (event.sequence <= cursor) continue;
    if (event.sequence !== cursor + 1 || event.sessionId !== update.cursor.sessionId) {
      throw new Error('Conversation event gap');
    }
    cursor = event.sequence;
    lastEventAt = newerIsoTimestamp(lastEventAt, event.at);
    const last = events.at(-1);
    if (
      (event.type === 'text.delta' || event.type === 'thinking.delta') &&
      last?.type === event.type &&
      event.commandId === last.commandId &&
      event.generation === last.generation
    ) {
      retainedBytes = mergeStreamingTextEvent(events, omissions, event, last, retainedBytes);
    } else if (event.type === 'tool.output.delta') {
      retainedBytes = mergeToolOutputDelta(events, event, retainedBytes);
    } else {
      events.push(event);
      retainedBytes += conversationJsonBytes(event);
    }
    while (
      (retainedBytes > MAX_PROJECTION_BYTES ||
        events.length > NATIVE_CONVERSATION_LIMITS.projectionRows) &&
      events.length > 1
    ) {
      const removed = events.shift()!;
      retainedBytes -= conversationJsonBytes(removed);
      historyBefore = events[0]!.sequence - 1;
      const omission = omissions.findIndex((item) => item.anchorSequence === removed.sequence);
      if (omission >= 0) omissions.splice(omission, 1);
    }
  }

  return { cursor, events, omissions, retainedBytes, historyBefore, lastEventAt };
}
