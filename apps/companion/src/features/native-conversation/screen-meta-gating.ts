import {
  type NativeSessionEvent,
  type NativeSessionLivenessSummary,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

const MAX_TOOL_LABEL_CHARS = 24;

export function isStrictEventAppend(
  prev: readonly NativeSessionEvent[],
  next: readonly NativeSessionEvent[],
): boolean {
  if (prev === next) return true;
  if (prev.length === 0 || next.length < prev.length) return false;
  return prev[0] === next[0] && prev[prev.length - 1] === next[prev.length - 1];
}

export function hasContextFillEventInSlice(
  events: readonly NativeSessionEvent[],
  startIndex: number,
): boolean {
  for (let index = startIndex; index < events.length; index += 1) {
    if (events[index]?.usage?.context) return true;
  }
  return false;
}

export function assistantTextTurnKey(event: NativeSessionEvent): string {
  return `${event.generation ?? ''}\0${event.commandId ?? event.turnId ?? ''}`;
}

/**
 * Find the turn key of the most recent non-empty `text.delta` in the currently open turn,
 * or `null` if no assistant text has been emitted since the last turn/session boundary.
 */
export function resolveActiveAssistantTextTurnKey(
  events: readonly NativeSessionEvent[],
): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      event.type === 'turn.completed' ||
      event.type === 'session.closed' ||
      event.type === 'session.started'
    ) {
      return null;
    }
    if (event.type === 'text.delta' && event.text) {
      return assistantTextTurnKey(event);
    }
  }
  return null;
}

const ANALYTICS_NOOP_EVENT_TYPES = new Set<NativeSessionEvent['type']>([
  'thinking.delta',
  'tool.output.delta',
  'turn.started',
  'command.accepted',
  'plan.updated',
]);

/**
 * Returns true if any event in `events[startIndex..]` can change `deriveNativeSessionAnalytics`.
 * Repeated `text.delta` chunks within the same turn, `thinking.delta`, and `tool.output.delta`
 * return false so active 60ms streaming ticks skip O(E) analytics recomputation.
 */
export function tailAffectsSessionAnalytics(
  events: readonly NativeSessionEvent[],
  startIndex: number,
  activeAssistantTurnKey: string | null,
): boolean {
  for (let index = startIndex; index < events.length; index += 1) {
    const event = events[index]!;
    if (ANALYTICS_NOOP_EVENT_TYPES.has(event.type)) continue;
    if (event.type === 'text.delta') {
      if (!event.text) continue;
      if (
        activeAssistantTurnKey !== null &&
        assistantTextTurnKey(event) === activeAssistantTurnKey
      ) {
        continue;
      }
      return true;
    }
    return true;
  }
  return false;
}

function isLivenessBoundaryEvent(event: NativeSessionEvent): boolean {
  return (
    event.type === 'tool.started' ||
    event.type === 'tool.completed' ||
    event.type === 'turn.completed' ||
    event.type === 'session.closed' ||
    event.type === 'session.started' ||
    event.type === 'error' ||
    event.tool?.status === 'in_progress'
  );
}

function parseIsoMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatEventSummary(event: NativeSessionEvent | undefined): string | undefined {
  if (!event) return undefined;
  const rawName = event.tool?.name?.trim();
  const toolName = rawName
    ? rawName.length > MAX_TOOL_LABEL_CHARS
      ? `${rawName.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…`
      : rawName
    : undefined;
  return toolName ? `${event.type} (${toolName})` : event.type;
}

function sameLivenessSecond(
  a: NativeSessionLivenessSummary,
  b: NativeSessionLivenessSummary,
): boolean {
  return (
    Math.floor(a.lastEventAtMs / 1000) === Math.floor(b.lastEventAtMs / 1000) &&
    a.lastEventSummary === b.lastEventSummary &&
    a.hasActiveTool === b.hasActiveTool &&
    a.activeToolName === b.activeToolName
  );
}

/**
 * Incrementally update `NativeSessionLivenessSummary` in O(delta) when only non-boundary
 * streaming events were appended, falling back to full `summarizeNativeSessionLiveness` on
 * tool/turn/session transitions or non-append array changes.
 */
export function resolveIncrementalLivenessSummary(input: {
  prev: NativeSessionLivenessSummary | null;
  prevEvents: readonly NativeSessionEvent[];
  nextEvents: readonly NativeSessionEvent[];
  lastEventAt: string | undefined;
}): NativeSessionLivenessSummary | null {
  const { prev, prevEvents, nextEvents, lastEventAt } = input;
  if (prev && isStrictEventAppend(prevEvents, nextEvents)) {
    let sawBoundary = false;
    let tailLatest: { at: string; atMs: number; event: NativeSessionEvent } | null = null;
    for (let index = prevEvents.length; index < nextEvents.length; index += 1) {
      const event = nextEvents[index]!;
      if (isLivenessBoundaryEvent(event)) {
        sawBoundary = true;
        break;
      }
      const atMs = parseIsoMs(event.at);
      if (atMs !== null) {
        tailLatest = { at: event.at, atMs, event };
      }
    }
    if (!sawBoundary) {
      let bestAt = tailLatest ? tailLatest.at : prev.lastEventAt;
      let bestAtMs = tailLatest ? tailLatest.atMs : prev.lastEventAtMs;
      const summary = tailLatest ? formatEventSummary(tailLatest.event) : prev.lastEventSummary;
      const explicitMs = parseIsoMs(lastEventAt);
      if (explicitMs !== null && lastEventAt && explicitMs > bestAtMs) {
        bestAt = lastEventAt;
        bestAtMs = explicitMs;
      }
      const candidate: NativeSessionLivenessSummary = {
        lastEventAt: bestAt,
        lastEventAtMs: bestAtMs,
        ...(summary ? { lastEventSummary: summary } : {}),
        hasActiveTool: prev.hasActiveTool,
        ...(prev.activeToolName ? { activeToolName: prev.activeToolName } : {}),
      };
      return sameLivenessSecond(prev, candidate) ? prev : candidate;
    }
  }

  const full = summarizeNativeSessionLiveness({ events: nextEvents, lastEventAt });
  if (prev && full && sameLivenessSecond(prev, full)) {
    return prev;
  }
  return full;
}

/**
 * Classify whether a timeline `entries` update changed any assistant entry, and whether it was
 * purely an in-place streaming update to an existing assistant entry.
 */
export function classifyAssistantEntryChange(
  prevEntries: readonly NativeTimelineEntry[],
  nextEntries: readonly NativeTimelineEntry[],
): 'none' | 'in-place-assistant' | 'structural' {
  if (prevEntries === nextEntries) return 'none';
  if (prevEntries.length !== nextEntries.length) return 'structural';
  let changedAssistant = false;
  for (let index = 0; index < nextEntries.length; index += 1) {
    const prev = prevEntries[index]!;
    const next = nextEntries[index]!;
    if (prev === next) continue;
    if (prev.kind !== next.kind || prev.key !== next.key) return 'structural';
    if (next.kind === 'assistant') changedAssistant = true;
  }
  return changedAssistant ? 'in-place-assistant' : 'none';
}
