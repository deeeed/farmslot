import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionTool,
} from '../rpc/native-session.js';

export type NativeSessionLivenessTone = 'live' | 'tool' | 'quiet' | 'stale' | 'idle';

export interface NativeSessionLiveness {
  tone: NativeSessionLivenessTone;
  /** Short badge text, e.g. "Live · 12s ago", "Running bash · 4m ago", "Quiet · 4m ago", "Stale? · 12m ago". */
  label: string;
  /** Tooltip / accessibility description, e.g. "Last event: tool.completed (bash) 12s ago". */
  detail: string;
  /** ISO timestamp of the most recent event used to compute liveness. */
  lastEventAt?: string;
  /** Non-negative elapsed milliseconds since `lastEventAt` (clock skew clamped to 0). */
  ageMs?: number;
  /** Name of the active in-flight tool when one is currently running. */
  activeToolName?: string;
}

/**
 * Compact, memoizable summary of event-derived liveness inputs so UI headers can isolate
 * per-tick re-renders without passing full transcript event arrays through memo boundaries.
 */
export interface NativeSessionLivenessSummary {
  lastEventAt: string;
  lastEventAtMs: number;
  lastEventSummary?: string;
  hasActiveTool: boolean;
  activeToolName?: string;
}

export interface DeriveNativeSessionLivenessInput {
  state?: NativeSessionInfo['state'];
  events?: readonly NativeSessionEvent[];
  lastEventAt?: string;
  nowMs?: number;
}

export const NATIVE_LIVENESS_JUST_NOW_MAX_MS = 10_000;
export const NATIVE_LIVENESS_LIVE_MAX_MS = 2 * 60_000;
export const NATIVE_LIVENESS_QUIET_MAX_MS = 8 * 60_000;
export const NATIVE_LIVENESS_TOOL_MAX_MS = 15 * 60_000;

const MAX_TOOL_LABEL_CHARS = 24;

interface LatestEventTimestamp {
  at: string;
  atMs: number;
  event?: NativeSessionEvent;
}

interface InFlightToolInfo {
  hasActiveTool: boolean;
  activeToolName?: string;
}

function parseIsoMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeToolName(tool: NativeSessionTool | undefined): string | undefined {
  const raw = tool?.name?.trim();
  if (!raw) return undefined;
  return raw.length > MAX_TOOL_LABEL_CHARS ? `${raw.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…` : raw;
}

function explicitToolCallId(event: NativeSessionEvent): string | undefined {
  const nativeId = event.nativeId?.trim();
  if (nativeId) return nativeId;
  if (event.data && typeof event.data.toolCallId === 'string') {
    const dataId = event.data.toolCallId.trim();
    if (dataId) return dataId;
  }
  return undefined;
}

function isToolStartEvent(event: NativeSessionEvent): boolean {
  if (event.type === 'tool.completed') return false;
  return event.type === 'tool.started' || event.tool?.status === 'in_progress';
}

function resolveLatestTimestamp(
  events: readonly NativeSessionEvent[] | undefined,
  lastEventAt: string | undefined,
): LatestEventTimestamp | null {
  let latestFromEvents: LatestEventTimestamp | null = null;
  if (events?.length) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!event) continue;
      const atMs = parseIsoMs(event.at);
      if (atMs !== null) {
        latestFromEvents = { at: event.at, atMs, event };
        break;
      }
    }
  }
  const explicitMs = parseIsoMs(lastEventAt);
  if (explicitMs !== null && lastEventAt) {
    if (!latestFromEvents || explicitMs > latestFromEvents.atMs) {
      return {
        at: lastEventAt,
        atMs: explicitMs,
        ...(latestFromEvents?.event ? { event: latestFromEvents.event } : {}),
      };
    }
  }
  return latestFromEvents;
}

function deleteMatchingAnonymousTool(
  inFlight: Map<string, string | undefined>,
  toolName: string | undefined,
): void {
  if (!toolName) return;
  const normalized = toolName.toLowerCase();
  const keys = [...inFlight.keys()];
  for (let index = keys.length - 1; index >= 0; index -= 1) {
    const key = keys[index]!;
    if (!key.startsWith('anon:')) continue;
    const value = inFlight.get(key);
    if (value?.toLowerCase() === normalized) {
      inFlight.delete(key);
      return;
    }
  }
}

function detectInFlightTool(events: readonly NativeSessionEvent[] | undefined): InFlightToolInfo {
  if (!events?.length) return { hasActiveTool: false };
  const inFlight = new Map<string, string | undefined>();
  let anonymousSeq = 0;

  for (const event of events) {
    if (
      event.type === 'turn.completed' ||
      event.type === 'session.closed' ||
      event.type === 'session.started' ||
      event.type === 'error'
    ) {
      inFlight.clear();
      continue;
    }
    if (isToolStartEvent(event)) {
      const id = explicitToolCallId(event);
      const name = normalizeToolName(event.tool);
      const key = id ? `id:${id}` : `anon:${anonymousSeq++}`;
      inFlight.set(key, name);
      continue;
    }
    if (event.type === 'tool.completed') {
      const id = explicitToolCallId(event);
      if (id) {
        inFlight.delete(`id:${id}`);
      } else {
        deleteMatchingAnonymousTool(inFlight, normalizeToolName(event.tool));
      }
    }
  }

  if (inFlight.size === 0) return { hasActiveTool: false };
  const activeToolName = [...inFlight.values()].at(-1);
  return { hasActiveTool: true, activeToolName };
}

/**
 * Format a non-negative elapsed age in milliseconds as a concise relative phrase:
 * `"just now"` (< 10s), `"12s ago"`, `"4m ago"`, `"2h ago"`, `"1d ago"`.
 */
export function formatRelativeLivenessAge(ageMs: number): string {
  const safeMs = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
  if (safeMs < NATIVE_LIVENESS_JUST_NOW_MAX_MS) return 'just now';
  const seconds = Math.floor(safeMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatEventSummary(event: NativeSessionEvent | undefined): string | undefined {
  if (!event) return undefined;
  const toolName = normalizeToolName(event.tool);
  return toolName ? `${event.type} (${toolName})` : event.type;
}

/**
 * Extract the memoizable liveness summary (`lastEventAt`, active in-flight tool, event summary)
 * from a conversation's events and reducer-tracked `lastEventAt`.
 */
export function summarizeNativeSessionLiveness(input: {
  events?: readonly NativeSessionEvent[];
  lastEventAt?: string;
}): NativeSessionLivenessSummary | null {
  const latest = resolveLatestTimestamp(input.events, input.lastEventAt);
  if (!latest) return null;
  const tool = detectInFlightTool(input.events);
  const lastEventSummary = formatEventSummary(latest.event);
  return {
    lastEventAt: latest.at,
    lastEventAtMs: latest.atMs,
    ...(lastEventSummary ? { lastEventSummary } : {}),
    hasActiveTool: tool.hasActiveTool,
    ...(tool.activeToolName ? { activeToolName: tool.activeToolName } : {}),
  };
}

function classifyActiveSession(
  ageMs: number,
  ageText: string,
  eventSummary: string | undefined,
  tool: InFlightToolInfo,
): Pick<NativeSessionLiveness, 'tone' | 'label' | 'detail' | 'activeToolName'> {
  const toolFields = tool.activeToolName ? { activeToolName: tool.activeToolName } : {};

  if (ageMs < NATIVE_LIVENESS_LIVE_MAX_MS) {
    return {
      tone: 'live',
      label: `Live · ${ageText}`,
      detail: eventSummary ? `Last event: ${eventSummary} ${ageText}` : `Last activity ${ageText}`,
      ...toolFields,
    };
  }
  if (tool.hasActiveTool && ageMs < NATIVE_LIVENESS_TOOL_MAX_MS) {
    const toolLabel = tool.activeToolName ?? 'tool';
    return {
      tone: 'tool',
      label: `Running ${toolLabel} · ${ageText}`,
      detail: eventSummary
        ? `Running ${toolLabel} · last event: ${eventSummary} ${ageText}`
        : `Running ${toolLabel} · last activity ${ageText}`,
      ...toolFields,
    };
  }
  if (!tool.hasActiveTool && ageMs < NATIVE_LIVENESS_QUIET_MAX_MS) {
    return {
      tone: 'quiet',
      label: `Quiet · ${ageText}`,
      detail: eventSummary
        ? `Quiet · last event: ${eventSummary} ${ageText}`
        : `Quiet · last activity ${ageText}`,
    };
  }
  const stalePrefix = tool.hasActiveTool
    ? `${tool.activeToolName ? `Tool ${tool.activeToolName}` : 'Tool'} may be stalled`
    : 'Session may be stalled';
  return {
    tone: 'stale',
    label: `Stale? · ${ageText}`,
    detail: eventSummary
      ? `${stalePrefix} · last event: ${eventSummary} ${ageText}`
      : `${stalePrefix} · last activity ${ageText}`,
    ...toolFields,
  };
}

/**
 * Derive real-time session liveness in O(1) from a precomputed `NativeSessionLivenessSummary`.
 */
export function deriveNativeSessionLivenessFromSummary(input: {
  state?: NativeSessionInfo['state'];
  summary: NativeSessionLivenessSummary | null | undefined;
  nowMs?: number;
}): NativeSessionLiveness | null {
  const { state, summary } = input;
  if (!summary) return null;

  const nowMs =
    input.nowMs !== undefined && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const ageMs = Math.max(0, nowMs - summary.lastEventAtMs);
  const ageText = formatRelativeLivenessAge(ageMs);
  const eventSummary = summary.lastEventSummary;

  switch (state) {
    case 'starting':
    case 'running': {
      const classified = classifyActiveSession(ageMs, ageText, eventSummary, {
        hasActiveTool: summary.hasActiveTool,
        activeToolName: summary.activeToolName,
      });
      return {
        ...classified,
        lastEventAt: summary.lastEventAt,
        ageMs,
      };
    }
    case 'waiting':
      return {
        tone: 'quiet',
        label: `Waiting · ${ageText}`,
        detail: eventSummary
          ? `Waiting for input · last event: ${eventSummary} ${ageText}`
          : `Waiting for input · last activity ${ageText}`,
        lastEventAt: summary.lastEventAt,
        ageMs,
      };
    case 'closing':
    case 'idle':
    case 'closed':
    case 'failed':
    case undefined:
      return {
        tone: 'idle',
        label: `Last · ${ageText}`,
        detail: eventSummary
          ? `Last activity ${ageText} (${eventSummary})`
          : `Last activity ${ageText}`,
        lastEventAt: summary.lastEventAt,
        ageMs,
      };
  }
}

/**
 * Derive real-time session liveness & staleness purely on the client from
 * `(sessionState, events, lastEventAt, nowMs)`. Returns `null` when no valid timestamp exists.
 */
export function deriveNativeSessionLiveness(
  input: DeriveNativeSessionLivenessInput,
): NativeSessionLiveness | null {
  const summary = summarizeNativeSessionLiveness({
    events: input.events,
    lastEventAt: input.lastEventAt,
  });
  return deriveNativeSessionLivenessFromSummary({
    state: input.state,
    summary,
    nowMs: input.nowMs,
  });
}
