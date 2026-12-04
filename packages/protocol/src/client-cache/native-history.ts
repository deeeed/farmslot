import type {
  NativeCommandReceipt,
  NativeConversationOmission,
  NativeConversationPage,
  NativePlanStep,
  NativeSessionCreateParams,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionPlan,
  NativeSessionReadResult,
  NativeSessionResponse,
  NativeSessionTargetParams,
  NativeSessionTool,
  NativeToolKind,
  NativeTurnChanges,
  NativeTurnUsage,
  NativeWorkerControlTarget,
} from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';

import { canActOn } from './held-data.js';
import type { ResourceReadStamp } from './keys.js';
import { type ResourceQuery, resourceQuery, type ResourceReadMethod } from './registry.js';
import { terminalLinesFromText } from './terminal-text.js';
import type { ResourceQueryState, ResourceReadResult } from './types.js';

/** Maximum live output tail retained per in-progress tool from `tool.output.delta` chunks. */
export const MAX_TOOL_OUTPUT_DELTA_BYTES = 32 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** Append a streaming tool output chunk while bounding the retained tail to `maxBytes` UTF-8 bytes. */
export function appendToolOutputTail(
  current: string,
  chunk: string,
  maxBytes = MAX_TOOL_OUTPUT_DELTA_BYTES,
): string {
  if (!chunk) return current;
  const combined = current + chunk;
  const encoded = utf8Encoder.encode(combined);
  if (encoded.byteLength <= maxBytes) return combined;
  let start = encoded.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so multi-byte code points never split.
  while (start < encoded.byteLength && (encoded[start] & 0xc0) === 0x80) start++;
  return utf8Decoder.decode(encoded.subarray(start));
}

/** Extract existing text from string or structured tool output (`{ stdout, stderr }`, text blocks) without stripping trailing newlines. */
function initialToolOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const { stdout, stderr } = output as Record<string, unknown>;
    const streams = [stdout, stderr].filter(
      (stream): stream is string => typeof stream === 'string' && stream.length > 0,
    );
    if (!streams.length) return undefined;
    if (streams.length === 1) return streams[0];
    return streams[0].endsWith('\n')
      ? `${streams[0]}${streams[1]}`
      : `${streams[0]}\n${streams[1]}`;
  }
  if (!Array.isArray(output)) return undefined;
  const texts = output.flatMap((block: unknown) => {
    const value = block && typeof block === 'object' ? (block as Record<string, unknown>) : {};
    const content =
      value.content && typeof value.content === 'object'
        ? (value.content as Record<string, unknown>)
        : {};
    const text = typeof value.text === 'string' ? value.text : content.text;
    return typeof text === 'string' ? [text] : [];
  });
  return texts.length ? texts.join('\n') : undefined;
}

/**
 * Apply one `tool.output.delta` chunk onto an in-progress tool, preserving any structured initial
 * text output (`{ stdout, stderr }` or text blocks) and bounding the live tail to `maxBytes`.
 */
export function applyToolOutputDelta(
  tool: NativeSessionTool | undefined,
  chunk: string,
  maxBytes = MAX_TOOL_OUTPUT_DELTA_BYTES,
): NativeSessionTool | undefined {
  if (!chunk) return undefined;
  const base = tool?.output === undefined ? '' : (initialToolOutputText(tool.output) ?? '');
  const nextOutput = appendToolOutputTail(base, chunk, maxBytes);
  return {
    ...(tool ?? { name: 'Tool' }),
    output: nextOutput,
  };
}

function addCount(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

/** Merge two per-turn usage reports from the same turn (e.g. multi-step Pi `turn.usage` + `turn.completed`). */
export function mergeNativeTurnUsage(
  previous: NativeTurnUsage | undefined,
  next: NativeTurnUsage | undefined,
): NativeTurnUsage | undefined {
  if (!previous) return next;
  if (!next) return previous;
  const inputTokens = addCount(previous.inputTokens, next.inputTokens);
  const outputTokens = addCount(previous.outputTokens, next.outputTokens);
  const reasoningTokens = addCount(previous.reasoningTokens, next.reasoningTokens);
  const cacheReadTokens = addCount(previous.cacheReadTokens, next.cacheReadTokens);
  const costUsd = addCount(previous.costUsd, next.costUsd);
  const elapsedMs = addCount(previous.elapsedMs, next.elapsedMs);
  const local =
    previous.local === true || next.local === true ? true : (next.local ?? previous.local);
  const tokensPerSecond =
    outputTokens !== undefined && outputTokens > 0 && elapsedMs !== undefined && elapsedMs > 0
      ? Math.round((outputTokens / (elapsedMs / 1000)) * 10) / 10
      : (next.tokensPerSecond ?? previous.tokensPerSecond);
  const tokens =
    previous.tokens && next.tokens
      ? {
          inputTokens: previous.tokens.inputTokens + next.tokens.inputTokens,
          outputTokens: previous.tokens.outputTokens + next.tokens.outputTokens,
          totalTokens: previous.tokens.totalTokens + next.tokens.totalTokens,
          ...(addCount(previous.tokens.cachedReadTokens, next.tokens.cachedReadTokens) !== undefined
            ? {
                cachedReadTokens: addCount(
                  previous.tokens.cachedReadTokens,
                  next.tokens.cachedReadTokens,
                ),
              }
            : {}),
          ...(addCount(previous.tokens.cachedWriteTokens, next.tokens.cachedWriteTokens) !==
          undefined
            ? {
                cachedWriteTokens: addCount(
                  previous.tokens.cachedWriteTokens,
                  next.tokens.cachedWriteTokens,
                ),
              }
            : {}),
          ...(addCount(previous.tokens.thoughtTokens, next.tokens.thoughtTokens) !== undefined
            ? { thoughtTokens: addCount(previous.tokens.thoughtTokens, next.tokens.thoughtTokens) }
            : {}),
        }
      : (next.tokens ?? previous.tokens);
  const context = next.context ?? previous.context;
  const cost = next.cost ?? previous.cost;
  return {
    ...(tokens ? { tokens } : {}),
    ...(context ? { context } : {}),
    ...(cost ? { cost } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(local !== undefined ? { local } : {}),
  };
}

function sameTurnUsage(a: NativeTurnUsage | undefined, b: NativeTurnUsage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface NativeTimelineEntry {
  key: number;
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'resolution' | 'plan' | 'status' | 'changes';
  event: NativeSessionEvent;
  text: string;
  usage?: NativeTurnUsage;
}

const SUBAGENT_TOOL_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

/**
 * Extract the foreign subagent conversation UUID from a subagent-scoped tool call ID
 * (e.g. Antigravity ACP streams subagent calls on the parent session as `<subagent-uuid>:call_<id>`).
 * Returns `undefined` when the prefix is absent or matches `parentSessionId`.
 */
export function nativeSubagentIdFromToolCallId(
  toolCallId: string | undefined,
  parentSessionId?: string,
): string | undefined {
  if (!toolCallId) return undefined;
  const match = SUBAGENT_TOOL_CALL_ID_RE.exec(toolCallId);
  if (!match) return undefined;
  const candidate = match[1];
  if (parentSessionId && candidate.toLowerCase() === parentSessionId.toLowerCase()) {
    return undefined;
  }
  return candidate;
}

/**
 * Extract the subagent conversation UUID associated with a native session event when it originated
 * from a background subagent rather than the parent conversation.
 *
 * Three-state provenance on `event.data?.subagentId`:
 * - non-empty string: adapter-confirmed foreign subagent UUID
 * - `null`: adapter-confirmed parent-owned event (never re-parsed against Farmslot `event.sessionId`)
 * - `undefined`: legacy journal predating adapter provenance; falls back to `<uuid>:<id>` parsing
 *   excluding both `event.sessionId` and optional `parentNativeSessionId`
 */
export function nativeEventSubagentId(
  event: NativeSessionEvent,
  parentNativeSessionId?: string,
): string | undefined {
  if (event.data?.subagentId === null) {
    return undefined;
  }
  if (typeof event.data?.subagentId === 'string' && event.data.subagentId.trim()) {
    return event.data.subagentId.trim();
  }
  const extractFallback = (toolCallId: string | undefined): string | undefined => {
    const candidate = nativeSubagentIdFromToolCallId(toolCallId, event.sessionId);
    if (!candidate) return undefined;
    if (parentNativeSessionId && candidate.toLowerCase() === parentNativeSessionId.toLowerCase()) {
      return undefined;
    }
    return candidate;
  };
  if (
    event.type === 'tool.started' ||
    event.type === 'tool.completed' ||
    event.type === 'tool.output.delta'
  ) {
    return (
      extractFallback(event.nativeId) ??
      extractFallback(
        typeof event.data?.toolCallId === 'string' ? event.data.toolCallId : undefined,
      )
    );
  }
  if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
    const dataToolCall =
      event.data?.toolCall && typeof event.data.toolCall === 'object'
        ? (event.data.toolCall as Record<string, unknown>)
        : undefined;
    const dataToolCallId =
      typeof event.data?.toolCallId === 'string'
        ? event.data.toolCallId
        : typeof dataToolCall?.toolCallId === 'string'
          ? dataToolCall.toolCallId
          : undefined;
    return extractFallback(dataToolCallId);
  }
  return undefined;
}

/**
 * Whether an event can interleave asynchronously inside a parent agent's streaming `text.delta`
 * or `thinking.delta` segment without starting a new parent assistant message:
 * - Background subagent tool lifecycle and approval events (`nativeEventSubagentId(event) !== undefined`)
 * - Legacy untagged automatic bypass `approval.resolved` events (`approvalMode === 'bypass'`, no
 *   `policy` and no `toolCallId`, and `subagentId === undefined` — legacy journals predate
 *   `toolCallId` tagging on bypass approvals, while parent tool calls always emit a non-subagent
 *   `tool.started` / `tool.completed` event which still separates distinct parent assistant messages).
 */
export function isInterleavedBackgroundNativeEvent(
  event: NativeSessionEvent,
  parentNativeSessionId?: string,
): boolean {
  if (nativeEventSubagentId(event, parentNativeSessionId) !== undefined) {
    return (
      event.type === 'tool.started' ||
      event.type === 'tool.completed' ||
      event.type === 'tool.output.delta' ||
      event.type === 'approval.requested' ||
      event.type === 'approval.resolved'
    );
  }
  if (event.data?.subagentId === null) {
    return false;
  }
  if (
    event.type === 'approval.resolved' &&
    event.data?.automatic === true &&
    event.data?.decision === 'approve' &&
    event.data?.approvalMode === 'bypass' &&
    event.data?.policy === undefined
  ) {
    const explicitToolCallId =
      typeof event.data.toolCallId === 'string' && event.data.toolCallId.trim().length > 0;
    return !explicitToolCallId;
  }
  return false;
}

/**
 * Resolve the highest sequence covered by each projection event from a wire `NativeConversationReset`
 * snapshot (`events`, `cursor`, `omissions`, and sparse non-contiguous `coalescedThrough`), so host
 * mirrors and live clients enforce identical cascading eviction boundaries.
 */
export function resolveProjectionLastSequences(
  events: readonly NativeSessionEvent[],
  cursor: number,
  omissions?: readonly NativeConversationOmission[],
  coalescedThrough?: Readonly<Record<number, number>>,
): number[] {
  const omissionThroughByAnchor = new Map<number, number>();
  for (const omission of omissions ?? []) {
    omissionThroughByAnchor.set(
      omission.anchorSequence,
      Math.max(omissionThroughByAnchor.get(omission.anchorSequence) ?? 0, omission.through),
    );
  }
  return events.map((event, index) => {
    const nextSequence = events[index + 1]?.sequence ?? cursor + 1;
    return Math.max(
      event.sequence,
      nextSequence - 1,
      omissionThroughByAnchor.get(event.sequence) ?? 0,
      coalescedThrough?.[event.sequence] ?? 0,
    );
  });
}

/**
 * Find the existing `text.delta` / `thinking.delta` item index in `items` that `incoming` should
 * coalesce into, scanning past interleaved background subagent tool & approval events within the
 * same `(generation, commandId)` and stopping at any parent-owned event.
 */
export function findCoalesceSegmentIndex<T>(
  items: readonly T[],
  incoming: NativeSessionEvent,
  eventOf: (item: T) => NativeSessionEvent,
  parentNativeSessionId?: string,
): number {
  if (incoming.type !== 'text.delta' && incoming.type !== 'thinking.delta') return -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = eventOf(items[index]!);
    if (
      candidate.commandId !== incoming.commandId ||
      candidate.generation !== incoming.generation
    ) {
      return -1;
    }
    if (candidate.type === incoming.type) {
      return index;
    }
    if (isInterleavedBackgroundNativeEvent(candidate, parentNativeSessionId)) {
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * Resolve the active omitted segment's `after` continuation cursor by scanning back from the
 * tail entry across same-`(generation, commandId)` interleaved background events.
 * Returns `undefined` when no active `text.delta`/`thinking.delta` segment has an omission.
 */
export function findActivePrefixAfter<T>(
  items: readonly T[],
  eventOf: (item: T) => NativeSessionEvent,
  omissionOf: (item: T) => NativeConversationOmission | undefined,
  parentNativeSessionId?: string,
): number | undefined {
  const tailItem = items.at(-1);
  if (!tailItem) return undefined;
  const tail = eventOf(tailItem);
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const candidate = eventOf(item);
    if (candidate.commandId !== tail.commandId || candidate.generation !== tail.generation) {
      return undefined;
    }
    if (candidate.type === 'text.delta' || candidate.type === 'thinking.delta') {
      return omissionOf(item)?.after;
    }
    if (!isInterleavedBackgroundNativeEvent(candidate, parentNativeSessionId)) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether a timeline entry is an automatic approval resolution (e.g. YOLO / bypass mode).
 * Retained for auditability and verbose mode, folded away from top-level noise in standard/quiet.
 */
export function isAutomaticApprovalResolution(entry: NativeTimelineEntry): boolean {
  return (
    entry.kind === 'resolution' &&
    entry.event.type === 'approval.resolved' &&
    entry.event.data?.automatic === true &&
    entry.event.data?.decision === 'approve'
  );
}

/**
 * Whether a timeline entry is a settled, non-denied approval resolution (automatic or
 * human-approved), excluding denied/rejected approvals and answered questions.
 */
export function isSettledNonDeniedApprovalResolution(entry: NativeTimelineEntry): boolean {
  if (entry.kind !== 'resolution' || entry.event.type !== 'approval.resolved') return false;
  if (isAutomaticApprovalResolution(entry)) return true;
  if (entry.event.request?.questions?.length || entry.event.response?.answers) return false;
  const responseDecision = entry.event.response?.decision;
  const dataDecision = entry.event.data?.decision;
  if (responseDecision !== undefined && responseDecision !== 'approve') return false;
  if (dataDecision !== undefined && dataDecision !== 'approve') return false;
  return true;
}

/**
 * Whether a timeline entry is a routine `turn.completed` status banner.
 * Never matches failed/interrupted turns, runner errors, or `session.closed`.
 */
export function isRoutineTurnCompletedStatus(entry: NativeTimelineEntry): boolean {
  return (
    entry.kind === 'status' &&
    entry.event.type === 'turn.completed' &&
    (entry.event.status === undefined || entry.event.status === 'completed')
  );
}

export interface NativeTimelineOptions {
  /** Include coalesced `thinking` entries. Off by default until a surface renders collapsible thinking blocks. */
  includeThinking?: boolean;
}

/** The events each entry was built from, compared by identity to reuse an unchanged entry. */
const entrySources = new WeakMap<NativeTimelineEntry, NativeSessionEvent[]>();

/**
 * `previous` is the caller's last result. An entry whose kind, text and source events are
 * unchanged is returned as the same object, so a renderer can skip it: a streamed delta then
 * changes only the entry it extends.
 */
export function nativeTimeline(
  events: NativeSessionEvent[],
  previous?: readonly NativeTimelineEntry[],
  options?: NativeTimelineOptions,
): NativeTimelineEntry[];
export function nativeTimeline(
  events: NativeSessionEvent[],
  options?: NativeTimelineOptions,
): NativeTimelineEntry[];
export function nativeTimeline(
  events: NativeSessionEvent[],
  previousOrOptions?: readonly NativeTimelineEntry[] | NativeTimelineOptions,
  maybeOptions?: NativeTimelineOptions,
): NativeTimelineEntry[] {
  const previous: readonly NativeTimelineEntry[] | undefined = Array.isArray(previousOrOptions)
    ? previousOrOptions
    : undefined;
  const options: NativeTimelineOptions | undefined = Array.isArray(previousOrOptions)
    ? maybeOptions
    : (previousOrOptions as NativeTimelineOptions | undefined);
  const includeThinking = options?.includeThinking === true;
  const entries: NativeTimelineEntry[] = [];
  const sources = new Map<NativeTimelineEntry, NativeSessionEvent[]>();
  let activeSegment:
    | {
        entry: NativeTimelineEntry;
        kind: 'assistant' | 'thinking';
        generation: NativeSessionEvent['generation'];
        commandId: NativeSessionEvent['commandId'];
      }
    | undefined;
  const add = (entry: NativeTimelineEntry, ...from: NativeSessionEvent[]) => {
    entries.push(entry);
    sources.set(entry, from);
    activeSegment = undefined;
    return entry;
  };
  let parentNativeSessionId: string | undefined;
  const addPreservingBackground = (entry: NativeTimelineEntry, event: NativeSessionEvent) => {
    const preserve = Boolean(
      activeSegment &&
      activeSegment.commandId === event.commandId &&
      activeSegment.generation === event.generation &&
      isInterleavedBackgroundNativeEvent(event, parentNativeSessionId),
    );
    entries.push(entry);
    sources.set(entry, [event]);
    if (!preserve) activeSegment = undefined;
    return entry;
  };
  const userCommands = new Set<string>();
  const tools = new Map<string, NativeTimelineEntry>();
  const plans = new Map<string, NativeTimelineEntry>();
  const prompts = new Map<string, NativeSessionEvent>();
  const turnUsage = new Map<string, { usage: NativeTurnUsage; events: NativeSessionEvent[] }>();
  const lastAssistantByTurn = new Map<string, NativeTimelineEntry>();
  const lastStatusByTurn = new Map<string, NativeTimelineEntry>();
  const turnKeyOf = (event: NativeSessionEvent) =>
    JSON.stringify([event.generation, event.commandId]);
  for (const event of events) {
    if (event.type === 'session.started' && event.nativeId) {
      parentNativeSessionId = event.nativeId;
    }
    if (nativePrompt(event)) {
      const existing = prompts.get(event.commandId);
      if (!existing) {
        prompts.set(event.commandId, event);
      } else if (!existing.attachments?.length && event.attachments?.length) {
        prompts.set(event.commandId, { ...existing, attachments: event.attachments });
      }
    }
  }
  for (const event of events) {
    if (event.commandId && !userCommands.has(event.commandId)) {
      const prompt = prompts.get(event.commandId);
      if (prompt) {
        userCommands.add(event.commandId);
        add({ key: prompt.sequence, kind: 'user', event: prompt, text: prompt.text ?? '' }, prompt);
      }
    }
    const turnKey = turnKeyOf(event);
    if (event.type === 'text.delta') {
      if (
        activeSegment &&
        activeSegment.kind === 'assistant' &&
        activeSegment.commandId === event.commandId &&
        activeSegment.generation === event.generation
      ) {
        activeSegment.entry.text += event.text ?? '';
        sources.get(activeSegment.entry)!.push(event);
        lastAssistantByTurn.set(turnKey, activeSegment.entry);
      } else {
        const entry = add(
          { key: event.sequence, kind: 'assistant', event, text: event.text ?? '' },
          event,
        );
        lastAssistantByTurn.set(turnKey, entry);
        activeSegment = {
          entry,
          kind: 'assistant',
          generation: event.generation,
          commandId: event.commandId,
        };
      }
    } else if (event.type === 'thinking.delta') {
      if (!includeThinking) continue;
      if (
        activeSegment &&
        activeSegment.kind === 'thinking' &&
        activeSegment.commandId === event.commandId &&
        activeSegment.generation === event.generation
      ) {
        activeSegment.entry.text += event.text ?? '';
        if (event.durationMs !== undefined) {
          activeSegment.entry.event = {
            ...activeSegment.entry.event,
            durationMs: event.durationMs,
          };
        }
        sources.get(activeSegment.entry)!.push(event);
      } else {
        const entry = add(
          { key: event.sequence, kind: 'thinking', event, text: event.text ?? '' },
          event,
        );
        activeSegment = {
          entry,
          kind: 'thinking',
          generation: event.generation,
          commandId: event.commandId,
        };
      }
    } else if (event.type === 'tool.output.delta') {
      const identity =
        event.nativeId && JSON.stringify([event.generation, event.commandId, event.nativeId]);
      const running = identity ? tools.get(identity) : undefined;
      if (running && running.event.type === 'tool.started') {
        const updatedTool = applyToolOutputDelta(
          running.event.tool,
          event.chunk ?? '',
          MAX_TOOL_OUTPUT_DELTA_BYTES,
        );
        if (updatedTool) {
          running.event = { ...running.event, tool: updatedTool };
          sources.get(running)!.push(event);
        }
      }
    } else if (event.type === 'tool.started' || event.type === 'tool.completed') {
      const identity =
        event.nativeId && JSON.stringify([event.generation, event.commandId, event.nativeId]);
      const previous = identity ? tools.get(identity) : undefined;
      if (previous) {
        const completed = event.type === 'tool.completed' ? event : previous.event;
        const started = event.type === 'tool.started' ? event : previous.event;
        // Keep the entry's sequence: cached history keeps only this merged event, and the next read
        // keys the tool by it, so a card the reader opened stays the same card when it finishes.
        previous.event = {
          ...completed,
          sequence: previous.key,
          tool: {
            ...started.tool,
            ...completed.tool,
            name: started.tool?.name ?? completed.tool?.name ?? 'Tool',
            ...(completed.tool?.output !== undefined
              ? { output: completed.tool.output }
              : started.tool?.output !== undefined
                ? { output: started.tool.output }
                : {}),
          },
        };
        // A runner can name the command or files only after the call started (Cursor does).
        previous.text = nativeToolLabel(previous.event.tool);
        sources.get(previous)!.push(event);
        if (!isInterleavedBackgroundNativeEvent(event, parentNativeSessionId)) {
          activeSegment = undefined;
        }
      } else {
        const entry: NativeTimelineEntry = {
          key: event.sequence,
          kind: 'tool',
          event,
          text: nativeToolLabel(event.tool),
        };
        addPreservingBackground(entry, event);
        if (identity) tools.set(identity, entry);
      }
    } else if (event.type === 'turn.usage' && event.usage) {
      const existing = turnUsage.get(turnKey);
      const merged = mergeNativeTurnUsage(existing?.usage, event.usage)!;
      const recorded = { usage: merged, events: [...(existing?.events ?? []), event] };
      turnUsage.set(turnKey, recorded);
      const completedEntry = lastStatusByTurn.get(turnKey);
      if (completedEntry) {
        completedEntry.usage = mergeNativeTurnUsage(completedEntry.usage, event.usage);
        sources.get(completedEntry)!.push(event);
      }
    } else if (event.type === 'plan.updated' && event.plan) {
      // Each update is the whole plan of its kind in that turn: it replaces the entry in place,
      // keeping its sequence, so cached history keeps only the latest plan under the same key.
      const identity = JSON.stringify([event.generation, event.commandId, event.plan.kind]);
      const previous = plans.get(identity);
      if (previous) {
        previous.event = { ...event, sequence: previous.key };
        previous.text = nativePlanText(event.plan);
        sources.get(previous)!.push(event);
      } else {
        const entry: NativeTimelineEntry = {
          key: event.sequence,
          kind: 'plan',
          event,
          text: nativePlanText(event.plan),
        };
        add(entry, event);
        plans.set(identity, entry);
      }
    } else if (
      event.type === 'turn.changes' &&
      event.changes &&
      // A turn that changed nothing adds no row; one whose changes are unavailable says why.
      (event.changes.files.length || event.changes.unavailable)
    ) {
      add(
        { key: event.sequence, kind: 'changes', event, text: nativeTurnChangesText(event.changes) },
        event,
      );
    } else if (event.type === 'approval.resolved' && event.request) {
      addPreservingBackground(
        {
          key: event.sequence,
          kind: 'resolution',
          event,
          text:
            event.data?.automatic === true && event.data?.decision === 'approve'
              ? `Automatically approved${event.data.approvalMode === 'bypass' ? ' (bypass)' : ''}: ${event.request.title}`
              : nativeResolutionText(event.request, event.response),
        },
        event,
      );
    } else if (['turn.completed', 'session.closed', 'error'].includes(event.type)) {
      const terminal = event.type === 'turn.completed' || event.type === 'session.closed';
      const recorded = terminal ? turnUsage.get(turnKey) : undefined;
      const usage = terminal ? mergeNativeTurnUsage(recorded?.usage, event.usage) : undefined;
      const entry = add(
        {
          key: event.sequence,
          kind: 'status',
          event,
          text:
            event.text ??
            (event.type === 'session.closed'
              ? `Session ${event.status ?? 'closed'}`
              : event.type === 'error'
                ? 'Runner error'
                : `Turn ${event.status ?? 'completed'}`),
          ...(usage ? { usage } : {}),
        },
        event,
        ...(recorded?.events ?? []),
      );
      if (terminal) lastStatusByTurn.set(turnKey, entry);
    }
  }
  // Attach usage reported for a turn still in progress onto its latest assistant entry.
  for (const [turnKey, recorded] of turnUsage) {
    if (lastStatusByTurn.has(turnKey)) continue;
    const assistant = lastAssistantByTurn.get(turnKey);
    if (!assistant) continue;
    assistant.usage = recorded.usage;
    const existingSources = sources.get(assistant)!;
    for (const usageEvent of recorded.events) {
      if (!existingSources.includes(usageEvent)) existingSources.push(usageEvent);
    }
  }
  const before = new Map(previous?.map((entry) => [entry.key, entry]));
  return entries.map((entry) => {
    const from = sources.get(entry)!;
    const kept = before.get(entry.key);
    const keptFrom = kept && entrySources.get(kept);
    if (
      kept &&
      keptFrom &&
      kept.kind === entry.kind &&
      kept.text === entry.text &&
      sameTurnUsage(kept.usage, entry.usage) &&
      keptFrom.length === from.length &&
      keptFrom.every((event, index) => event === from[index])
    )
      return kept;
    entrySources.set(entry, from);
    return entry;
  });
}

/** A checklist's progress, "3 of 5 steps"; a proposal's markdown. */
export function nativePlanText(plan: NativeSessionPlan): string {
  if (plan.kind === 'proposal') return plan.text;
  const done = plan.steps.filter((step) => step.status === 'completed').length;
  return `${done} of ${plan.steps.length} ${plan.steps.length === 1 ? 'step' : 'steps'}`;
}

/** The mark before a checklist step: done, current or waiting. */
export function nativePlanStepMark(status: NativePlanStep['status']): string {
  return status === 'completed' ? '✓' : status === 'in-progress' ? '●' : '○';
}

/** A proposal's copy action, before a copy (`undefined`), after it, and when it failed. */
export function nativePlanCopyLabel(copied?: boolean): string {
  return nativeMessageCopyLabel(copied, 'Copy plan');
}

/** A message's copy action (`action`), after a copy, and when the copy failed. */
export function nativeMessageCopyLabel(copied?: boolean, action = 'Copy'): string {
  return copied === undefined ? action : copied ? 'Copied' : 'Copy failed';
}

/** The first message of the session Implement starts: the proposed plan, to carry out. */
export function nativeImplementPrompt(plan: string): string {
  return `PLEASE IMPLEMENT THIS PLAN:\n${plan}`;
}

/**
 * Whether a session's proposals can be implemented: it plans, and it is not a pinned worker's,
 * whose view cannot start sessions. Implement starts a new default-mode session with the plan,
 * because Codex keeps a thread in plan mode once it entered it.
 */
export function nativeImplementAvailable(
  session: Pick<NativeSessionInfo, 'mode' | 'workerManaged'>,
): boolean {
  return session.mode === 'plan' && !session.workerManaged;
}

/**
 * The key of the proposal a reader can implement: the latest turn of an idle plan-mode session
 * ended with it, nothing is pending, and the client's own last message has settled (`unsettled`
 * otherwise: a refinement may still change the plan).
 */
export function nativeImplementableKey(
  session: Pick<NativeSessionInfo, 'mode' | 'state' | 'workerManaged'>,
  rows: readonly NativeTimelineRow[],
  pendingRequests: readonly NativeSessionEvent[] = [],
  unsettled = false,
): number | undefined {
  if (
    !nativeImplementAvailable(session) ||
    session.state !== 'idle' ||
    pendingRequests.length ||
    unsettled
  )
    return undefined;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.kind !== 'entry') continue;
    // A message sent since the proposal starts a later turn.
    if (row.entry.kind === 'user') return undefined;
    if (row.entry.kind === 'plan' && row.entry.event.plan?.kind === 'proposal')
      return row.ended ? row.key : undefined;
  }
  return undefined;
}

/**
 * Where Implement starts its session: the planning session's node, runner, model, effort,
 * account profile and working directory, in default mode.
 */
export function nativeImplementSession(session: NativeSessionInfo): NativeSessionCreateParams {
  return {
    executionNodeId: session.executionNodeId,
    runner: session.runner,
    cwd: session.cwd,
    mode: 'default',
    ...(session.approvalMode ? { approvalMode: session.approvalMode } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.effort ? { effort: session.effort } : {}),
    ...(session.profileId
      ? { profileId: session.profileId, accountContextId: session.accountContextId }
      : {}),
  };
}

/** "Changed 3 files · +12 −4", "No file changes", or why the turn's changes are unavailable. */
export function nativeTurnChangesText(changes: NativeTurnChanges): string {
  if (changes.unavailable) return `Changes unavailable: ${changes.unavailable}`;
  if (!changes.files.length) return 'No file changes';
  const sum = (key: 'additions' | 'deletions') =>
    changes.files.reduce((total, file) => total + (file[key] ?? 0), 0);
  const count = `${changes.files.length}${changes.truncated ? '+' : ''}`;
  return `Changed ${count} ${changes.files.length === 1 && !changes.truncated ? 'file' : 'files'} · +${sum('additions')} −${sum('deletions')}`;
}

/**
 * "Approved: rm -r build", "Declined: …", "Answered: Which file? → a.ts", or "Resolved: …" when
 * the host did not deliver the response (the runner resolved it), so the decision is unknown.
 */
function nativeResolutionText(
  request: NonNullable<NativeSessionEvent['request']>,
  response: NativeSessionResponse | undefined,
): string {
  const questions = request.questions ?? [];
  const answered = questions.flatMap((question) => {
    const answer = response?.answers?.[question.id];
    return answer?.length ? [`${question.prompt} → ${answer.join(', ')}`] : [];
  });
  if (answered.length) return `Answered: ${answered.join('; ')}`;
  const subject = questions.length
    ? questions.map((question) => question.prompt).join('; ')
    : (request.detail ?? request.tool?.name ?? request.title);
  const outcome =
    response?.decision === 'approve'
      ? 'Approved'
      : response?.decision === 'deny'
        ? 'Declined'
        : 'Resolved';
  return `${outcome}: ${subject}`;
}

/** Client projection metadata. Never sent as a native RPC parameter. */
export interface NativeHistorySnapshot extends NativeSessionReadResult {
  historyRead: { pageReadCount: number; pageAfters: number[]; projection?: number };
}

/** Bumped when retention keeps more: a snapshot saved by an older reader is read again from its start, once. */
const NATIVE_HISTORY_PROJECTION = 5;

export const NATIVE_HISTORY_MESSAGES = 200;
export const NATIVE_HISTORY_SESSIONS = 10;

/** One durable observation per opened session/binding, never per cursor page. */
export function nativeHistoryQuery(
  target: NativeSessionTargetParams,
  ownerId: string,
): ResourceQuery<NativeHistorySnapshot> {
  return nativeObservationQuery<NativeHistorySnapshot>(
    Methods.NATIVE_SESSION_READ,
    nativeHistoryParams(target),
    ownerId,
  );
}

export function nativeObservationQuery<T>(
  method: string,
  params: unknown,
  ownerId: string,
): ResourceQuery<T> {
  return resourceQuery<T>(method as ResourceReadMethod, params, ownerId);
}

/** Merge fragments before bounding logical timeline entries. Never slice the raw event tail. */
export function retainNativeMessages(events: NativeSessionEvent[]): NativeSessionEvent[] {
  const timeline = nativeTimeline(events, { includeThinking: true });
  let messages = 0;
  let start = timeline.length;
  while (start > 0 && messages < NATIVE_HISTORY_MESSAGES) {
    start--;
    if (timeline[start].kind === 'user' || timeline[start].kind === 'assistant') messages++;
  }
  let statuses = 0;
  const retained = timeline
    .slice(start)
    .reverse()
    .filter((entry) => entry.kind !== 'status' || ++statuses <= NATIVE_HISTORY_MESSAGES)
    .reverse();
  const kept: NativeSessionEvent[] = retained.map((entry) => {
    const base = {
      ...entry.event,
      ...(entry.kind === 'assistant' || entry.kind === 'user' || entry.kind === 'thinking'
        ? { text: entry.text }
        : {}),
    };
    if (entry.kind === 'status' && entry.usage) {
      return { ...base, usage: entry.usage };
    }
    if (entry.kind === 'assistant' && 'usage' in base) {
      const { usage: _dropped, ...withoutUsage } = base;
      return withoutUsage;
    }
    return base;
  });
  // Keep one merged `turn.usage` event for any turn that has not yet reached `turn.completed` or
  // `session.closed`, so multi-page drains never double-count usage across page boundaries.
  const closedTurns = new Set<string>();
  const openUsage = new Map<string, NativeSessionEvent>();
  for (const event of events) {
    const turnKey = JSON.stringify([event.generation, event.commandId]);
    if (event.type === 'turn.completed' || event.type === 'session.closed') {
      closedTurns.add(turnKey);
      openUsage.delete(turnKey);
    } else if (event.type === 'turn.usage' && event.usage && !closedTurns.has(turnKey)) {
      const previous = openUsage.get(turnKey);
      openUsage.set(turnKey, {
        ...event,
        usage: mergeNativeTurnUsage(previous?.usage, event.usage),
      });
    }
  }
  for (const usageEvent of openUsage.values()) {
    if (!kept.some((item) => item.sequence === usageEvent.sequence)) kept.push(usageEvent);
  }
  // A running turn's start is not a timeline entry, but its working time is counted from it.
  // Appended: the timeline skips it and nativeWork compares sequences, so its place does not
  // matter, and sorting would move tool cards that finished out of order.
  const turn = nativeOpenTurn(events);
  if (!turn || kept.some((item) => item.sequence === turn.sequence)) return kept;
  return [...kept, turn];
}

export function sameNativeHistoryIdentity(
  a: NativeSessionReadResult,
  b: NativeSessionReadResult,
): boolean {
  const identity = (page: NativeSessionReadResult) =>
    JSON.stringify([
      page.session.id,
      page.session.executionNodeId,
      page.session.ownerPrincipalId,
      page.session.profileId,
      page.session.accountContextId,
      page.session.nativeSessionId,
      page.session.generation,
      page.session.workerLeaseId,
      page.scope?.leaseId,
    ]);
  return identity(a) === identity(b);
}

/** A paged observation can claim only the minimum revision sampled across its pages. */
function intersectStamps(
  a: ResourceReadStamp | undefined,
  b: ResourceReadStamp | undefined,
): ResourceReadStamp | undefined {
  if (!a || !b || a.epoch !== b.epoch) return undefined;
  return {
    epoch: a.epoch,
    dependencies: a.dependencies.flatMap((left) => {
      const right = b.dependencies.find(
        (item) => JSON.stringify(item.key) === JSON.stringify(left.key),
      );
      return right ? [{ key: left.key, revision: Math.min(left.revision, right.revision) }] : [];
    }),
  };
}

export interface NativeHistoryReader {
  (
    params: NativeSessionTargetParams & { after?: number; limit: number },
    signal: AbortSignal,
  ): Promise<ResourceReadResult<NativeSessionReadResult>>;
}

function assertHistoryNotAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  // Mobile signals support aborted but can lack the newer method and reason.
  if (signal.reason !== undefined) throw signal.reason;
  throw Object.assign(new Error('Native history read aborted.'), { name: 'AbortError' });
}

/** Called inside the existing cache's single in-flight read and authority/store fences.
 * Cursor drains remain read-only. Neither receipts nor pending intents are dispatched here.
 */
export async function readNativeHistory(
  target: NativeSessionTargetParams,
  previous: NativeSessionReadResult | undefined,
  request: NativeHistoryReader,
  signal: AbortSignal,
): Promise<ResourceReadResult<NativeHistorySnapshot>> {
  const previousRead = (previous as NativeHistorySnapshot | undefined)?.historyRead;
  // Saved by a reader that dropped the running turn's start: keep its identity, reread its events.
  const replay =
    previousRead !== undefined && previousRead.projection !== NATIVE_HISTORY_PROJECTION;
  let retained = previous && replay ? { ...previous, events: [] } : previous;
  let cursor = replay ? undefined : previous?.cursor;
  let stamp: ResourceReadStamp | undefined;
  let first = true;
  let pageReadCount = previousRead?.pageReadCount ?? 0;
  let pageAfters = previousRead?.pageAfters ?? [];
  for (let pages = 0; pages < 1000; pages++) {
    assertHistoryNotAborted(signal);
    const reply = await request(
      { ...target, ...(cursor === undefined ? {} : { after: cursor }), limit: 200 },
      signal,
    );
    assertHistoryNotAborted(signal);
    pageReadCount++;
    pageAfters = [...pageAfters.slice(-19), cursor ?? reply.data.scope?.startAfter ?? 0];
    const page = reply.data;
    if (
      page.session.id !== target.sessionId ||
      page.session.executionNodeId !== (target.executionNodeId ?? 'local')
    )
      throw Object.assign(new Error('Native history returned another session or node.'), {
        code: 'NOT_FOUND',
      });
    if (
      target.worker &&
      (page.scope?.leaseId !== target.worker.leaseId ||
        page.session.workerLeaseId !== target.worker.leaseId ||
        page.session.generation !== target.worker.generation)
    )
      throw Object.assign(new Error('Native worker history binding changed.'), {
        code: 'NOT_FOUND',
      });
    if (retained && !sameNativeHistoryIdentity(retained, page)) {
      throw Object.assign(new Error('Native session identity changed. Reopen it explicitly.'), {
        code: 'NOT_FOUND',
      });
    }
    if (
      retained?.scope &&
      page.scope &&
      (retained.scope.startAfter !== page.scope.startAfter ||
        page.scope.endAt < retained.scope.endAt ||
        (retained.scope.released &&
          (!page.scope.released || page.scope.endAt !== retained.scope.endAt)))
    )
      throw Object.assign(new Error('Native task history boundaries changed.'), {
        code: 'NOT_FOUND',
      });
    let next = cursor ?? page.scope?.startAfter ?? 0;
    const fresh: NativeSessionEvent[] = [];
    for (const event of page.events) {
      if (event.sessionId !== target.sessionId)
        throw new Error('Native event belongs to another session.');
      if (event.sequence <= next) continue;
      if (event.sequence !== next + 1) throw new Error('Native history has a gap.');
      next = event.sequence;
      fresh.push(event);
    }
    if (page.cursor !== next || (page.hasMore && next === (cursor ?? page.scope?.startAfter ?? 0)))
      throw new Error('Native history cursor did not advance consistently.');
    stamp = first ? reply.resourceState : intersectStamps(stamp, reply.resourceState);
    first = false;
    retained = { ...page, events: retainNativeMessages([...(retained?.events ?? []), ...fresh]) };
    cursor = page.cursor;
    if (!page.hasMore)
      return {
        data: {
          ...retained,
          historyRead: { pageReadCount, pageAfters, projection: NATIVE_HISTORY_PROJECTION },
        },
        resourceState: stamp,
      };
  }
  throw new Error('Native history exceeded the bounded page drain. Retry the read explicitly.');
}

/** Dependencies are scoped to the authenticated reader's authorized native view.
 * The gateway stamps and invalidates these aliases only after handler-level authorization.
 * Cross-node inventories use an explicit owner collection, never a wildcard node.
 */
export function nativeObservationDependencies(method: string, params: unknown, ownerId: string) {
  const target = (params ?? {}) as {
    executionNodeId?: string;
    sessionId?: string;
    worker?: { runId: string };
  };
  if (!ownerId) throw new Error('Native observations require the saved authenticated owner.');
  const profiles =
    method === Methods.NATIVE_PROFILE_LIST || method === Methods.NATIVE_PROFILE_STATUS;
  if (!target.executionNodeId && method !== Methods.NATIVE_SESSION_READ)
    return [
      {
        family: profiles ? ('profiles' as const) : ('native-session' as const),
        scope: 'owner' as const,
        ownerId,
      },
    ];
  const nodeId = target.executionNodeId ?? 'local';
  if (profiles) return [{ family: 'profiles' as const, nodeId, ownerId }];
  return [
    {
      family: 'native-session' as const,
      nodeId,
      ownerId,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.worker ? { workerId: target.worker.runId } : {}),
    },
  ];
}

/** Reject cursor/limit variants at registration. They belong only to readNativeHistory. */
export function nativeHistoryParams(value: unknown): NativeSessionTargetParams {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Native history requires a target.');
  const target = value as Record<string, unknown>;
  if (Object.keys(target).some((key) => !['sessionId', 'executionNodeId', 'worker'].includes(key)))
    throw new Error('Native history observations cannot contain cursors or page limits.');
  if (typeof target.sessionId !== 'string' || !target.sessionId)
    throw new Error('Native history requires sessionId.');
  const node = target.executionNodeId;
  if (node !== undefined && (typeof node !== 'string' || !node))
    throw new Error('Native history requires an execution node string.');
  let worker: NativeWorkerControlTarget | undefined;
  if (target.worker !== undefined) {
    if (!target.worker || typeof target.worker !== 'object' || Array.isArray(target.worker))
      throw new Error('Invalid native worker history binding.');
    const pin = target.worker as Record<string, unknown>;
    const keys = ['runId', 'contextId', 'generation', 'leaseId'];
    if (Object.keys(pin).some((key) => !keys.includes(key)))
      throw new Error('Unexpected native worker history binding field.');
    const part = (key: string): string => {
      const field = pin[key];
      if (typeof field !== 'string' || !field)
        throw new Error('Native worker history requires the complete pinned binding.');
      return field;
    };
    worker = {
      runId: part('runId'),
      contextId: part('contextId'),
      generation: part('generation'),
      leaseId: part('leaseId'),
    };
  }
  return {
    sessionId: target.sessionId,
    executionNodeId: node ?? 'local',
    ...(worker ? { worker } : {}),
  };
}

/** Durable retention counts sessions, while in-memory observation identity keeps the lease pin. */
export function nativeHistoryStorageId(
  query: Pick<ResourceQuery, 'id' | 'method' | 'params'>,
): string {
  if (query.method !== Methods.NATIVE_SESSION_READ) return query.id;
  const target = nativeHistoryParams(query.params);
  return `${Methods.NATIVE_SESSION_READ}:${JSON.stringify({ executionNodeId: target.executionNodeId, sessionId: target.sessionId })}`;
}

export function storedNativeHistoryMatches(
  target: NativeSessionTargetParams,
  value: unknown,
): value is NativeSessionReadResult {
  if (!value || typeof value !== 'object') return false;
  const page = value as NativeSessionReadResult;
  return (
    page.session?.id === target.sessionId &&
    page.session.executionNodeId === (target.executionNodeId ?? 'local') &&
    Boolean(page.session.workerManaged) === Boolean(target.worker) &&
    Array.isArray(page.events) &&
    Number.isSafeInteger(page.cursor) &&
    (!target.worker ||
      (page.scope?.leaseId === target.worker.leaseId &&
        page.session.workerLeaseId === target.worker.leaseId &&
        page.session.generation === target.worker.generation))
  );
}

/** Current, complete history under the shared held-data rule. */
function nativeHistoryCurrent(
  observation: ResourceQueryState<NativeSessionReadResult> | undefined,
  connected: boolean,
  now: number,
): observation is ResourceQueryState<NativeSessionReadResult> & { data: NativeSessionReadResult } {
  const data: NativeConversationPage | undefined = observation?.data;
  return (
    !!observation &&
    !!(observation.resourceState || observation.conversation) &&
    (!observation.conversation || observation.status === 'ready') &&
    canActOn(observation, connected, now) &&
    !!observation.data &&
    !observation.data.hasMore &&
    !data?.metadataOmitted?.pendingRequests
  );
}

/**
 * Sending a message: current, complete history of the conversation on screen. A newer read of it,
 * landing while a turn streams, does not refuse the message; a resumed generation, another worker
 * lease or a released task scope does. Native actions do not reread first, so history restored from
 * storage (no read stamp) waits for a live read.
 */
export function nativeHistoryCanSend(
  observation: ResourceQueryState<NativeSessionReadResult> | undefined,
  rendered: NativeSessionReadResult | undefined,
  connected: boolean,
  now = Date.now(),
): boolean {
  return (
    nativeHistoryCurrent(observation, connected, now) &&
    !!rendered &&
    sameNativeHistoryIdentity(observation.data, rendered) &&
    !observation.data.scope?.released
  );
}

/** An answer or stop acts on the exact history snapshot on screen. */
export function nativeHistoryCanAct(
  observation: ResourceQueryState<NativeSessionReadResult> | undefined,
  rendered: NativeSessionReadResult | undefined,
  connected: boolean,
  now = Date.now(),
): boolean {
  return nativeHistoryCurrent(observation, connected, now) && observation.data === rendered;
}

export interface NativeTranscript {
  events: NativeSessionEvent[];
  cursor: number;
}

/** Page sequence is authoritative. Ignore repeats; reject a gap rather than hide missing history. */
export function appendNativePage(
  previous: NativeTranscript,
  page: NativeSessionReadResult,
): NativeTranscript {
  const events = [...previous.events];
  let cursor = previous.cursor;
  for (const event of page.events) {
    if (event.sessionId !== page.session.id) throw new Error('Native replay changed session');
    if (event.sequence <= cursor) continue;
    if (event.sequence !== cursor + 1)
      throw new Error('Native history has a gap. Reload this session.');
    events.push(event);
    cursor = event.sequence;
  }
  return cursor === previous.cursor ? previous : { events, cursor };
}

/**
 * The composer's send action for a session in this state: "Send" when it is idle, "Queue message"
 * for the next turn while a turn runs or waits on a request. Undefined: it takes no input now.
 */
export function nativeSendLabel(
  state: NativeSessionReadResult['session']['state'] | undefined,
): 'Send' | 'Queue message' | undefined {
  if (state === 'idle') return 'Send';
  if (state === 'running' || state === 'waiting') return 'Queue message';
  return undefined;
}

/**
 * Steer is offered while a turn runs, with no request waiting for an answer, on a session whose
 * runner can take a message into it. The host would queue it otherwise.
 */
export function nativeSteerAvailable(
  session: NativeSessionInfo | undefined,
  pendingRequests: readonly unknown[] = [],
): boolean {
  return !!session?.capabilities.steer && session.state === 'running' && !pendingRequests.length;
}

export function nativeDeliveryLabel(receipt?: NativeCommandReceipt): string {
  if (!receipt) return 'Delivery unknown';
  if (receipt.queued) return 'Queued for the next turn';
  if (receipt.outcome === 'interrupted') return 'Interrupted';
  if (receipt.outcome === 'cancelled') return 'Removed';
  if (receipt.steered && receipt.state === 'accepted') return 'Added to the running turn';
  switch (receipt.state) {
    case 'pending':
      return 'Submitting';
    case 'unknown':
      return 'Awaiting runner acceptance';
    case 'accepted':
      return 'Accepted';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
  }
}

/** A sent message the timeline shows: its submission or acceptance, with text and/or attachments. */
function nativePrompt(
  event: NativeSessionEvent,
): event is NativeSessionEvent & { commandId: string } {
  return (
    (event.type === 'command.submitted' || event.type === 'command.accepted') &&
    !!event.commandId &&
    (event.text !== undefined || (event.attachments?.length ?? 0) > 0)
  );
}

/**
 * Whether the timeline shows the message sent as `commandId`. Until it does, a
 * client shows the message itself, with its delivery state.
 */
export function nativeMessageShown(events: NativeSessionEvent[], commandId: string): boolean {
  return events.some((event) => event.commandId === commandId && nativePrompt(event));
}

/**
 * Whether the host failed a sent message without submitting it, as it does with a queued
 * message when the session closes or its worker lease changes. The runner never got the
 * text and nothing else keeps it, so a client gives it back to the reader. The host's
 * receipt decides, not the client's events: those may no longer hold a delivered prompt.
 */
export function nativeMessageDropped(receipt?: NativeCommandReceipt): boolean {
  return receipt?.state === 'failed' && !receipt.submitted;
}

/**
 * Whether a sent message can still be taken back: its host removes queued messages, and this one
 * waits in the current generation's queue, unsubmitted. Removing it drops it, so
 * `nativeMessageDropped` returns its text to the composer: that is how a client edits it.
 */
export function nativeMessageCancelable(
  session: Pick<NativeSessionInfo, 'generation' | 'capabilities'> | undefined,
  receipt?: NativeCommandReceipt,
): boolean {
  return (
    !!session?.capabilities.cancelQueued &&
    !!receipt?.queued &&
    !receipt.submitted &&
    receipt.generation === session.generation
  );
}

/**
 * Whether a client may release the one message it holds. It settles when its turn ends, and
 * earlier once the runner accepted it and the conversation shows it: nothing is left to hold it
 * for, so the reader can queue or steer the next message while that turn runs. A confirmed
 * replacement generation must not inherit the old browser input lock.
 */
export function nativeCommandLockSettled(
  command: { commandId: string; generation: string },
  currentGeneration: string,
  receipt?: NativeCommandReceipt,
  events: NativeSessionEvent[] = [],
): boolean {
  const own =
    !!receipt &&
    receipt.commandId === command.commandId &&
    receipt.generation === command.generation;
  return (
    command.generation !== currentGeneration ||
    (own &&
      (['completed', 'failed'].includes(receipt.state) ||
        (receipt.accepted && nativeMessageShown(events, command.commandId)))) ||
    events.some(
      (event) =>
        event.type === 'turn.completed' &&
        event.commandId === command.commandId &&
        event.generation === command.generation,
    )
  );
}

/** A reader within this distance of the end of a conversation follows new output. */
const NATIVE_FOLLOW_SLACK_PX = 80;

export interface NativeFollow {
  /** The reader is at the end, so new output stays in view. */
  following: boolean;
  /** Timeline entries added while the reader was away from the end. */
  unseen: number;
}

/** Opening a conversation, or jumping to its latest entry, follows again. */
export const NATIVE_FOLLOW_LATEST: NativeFollow = { following: true, unseen: 0 };

/** The reader scrolled. Back at the end means caught up. */
export function nativeFollowScrolled(state: NativeFollow, distanceFromEnd: number): NativeFollow {
  if (distanceFromEnd < NATIVE_FOLLOW_SLACK_PX) return NATIVE_FOLLOW_LATEST;
  return state.following ? { following: false, unseen: 0 } : state;
}

/** Entries arrived. A reader away from the end has that many more to catch up on. */
export function nativeFollowGrew(state: NativeFollow, added: number): NativeFollow {
  return state.following || added <= 0 ? state : { ...state, unseen: state.unseen + added };
}

/** The jump control's label, or none while the reader follows. */
export function nativeFollowLabel(state: NativeFollow): string | undefined {
  if (state.following) return undefined;
  return state.unseen ? `Latest · ${state.unseen} new` : 'Latest';
}

const NATIVE_MESSAGE_PREVIEW_LINES = 8;
const NATIVE_MESSAGE_PREVIEW_CHARS = 600;
// A message collapses only when that hides a real amount, never a line or a few characters.
const NATIVE_MESSAGE_COLLAPSE_LINES = 12;
const NATIVE_MESSAGE_COLLAPSE_CHARS = 900;

export interface NativeMessagePreview {
  text: string;
  lines: number;
}

/** A long message (a worker's dispatch prompt) shows its start until the reader expands it. */
export function nativeMessagePreview(text: string): NativeMessagePreview | undefined {
  // A trailing newline is not a line the reader sees.
  const body = text.replace(/\n+$/, '');
  const lines = body.split('\n');
  if (body.length <= NATIVE_MESSAGE_COLLAPSE_CHARS && lines.length <= NATIVE_MESSAGE_COLLAPSE_LINES)
    return undefined;
  const head = lines.slice(0, NATIVE_MESSAGE_PREVIEW_LINES).join('\n');
  return { text: nativeClip(head, NATIVE_MESSAGE_PREVIEW_CHARS), lines: lines.length };
}

/** At most `max` characters, then "…" where it was cut, never splitting a surrogate pair. */
function nativeClip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text
    .slice(0, max)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd()}…`;
}

/**
 * The reader's own messages and proposed plans collapse when long; assistant, tool and status
 * entries show in full.
 */
export function nativeEntryPreview(entry: NativeTimelineEntry): NativeMessagePreview | undefined {
  return entry.kind === 'user' || entry.event.plan?.kind === 'proposal'
    ? nativeMessagePreview(entry.text)
    : undefined;
}

export function nativeMessageToggleLabel(preview: NativeMessagePreview, expanded: boolean): string {
  if (expanded) return 'Show less';
  return `Show all · ${preview.lines} ${preview.lines === 1 ? 'line' : 'lines'}`;
}

export interface NativeWork {
  /** When the open turn started, in ms. */
  since: number;
  /** The tool the turn is running now. */
  tool?: string;
}

/** The start of the turn still running, if any. A restarted host cannot continue a turn. */
function nativeOpenTurn(events: NativeSessionEvent[]): NativeSessionEvent | undefined {
  let turn: NativeSessionEvent | undefined;
  for (const event of events) {
    if (event.type === 'turn.started') turn = event;
    else if (['turn.completed', 'session.closed', 'session.started'].includes(event.type))
      turn = undefined;
  }
  return turn;
}

/** The turn in progress, if any: when it started and the tool it is running now. */
export function nativeWork(events: NativeSessionEvent[]): NativeWork | undefined {
  const turn = nativeOpenTurn(events);
  if (!turn) return undefined;
  const tools = new Map<string, string>();
  for (const event of events) {
    if (event.sequence <= turn.sequence || !event.nativeId || !event.tool) continue;
    if (event.type === 'tool.started') tools.set(event.nativeId, nativeToolLabel(event.tool));
    else if (event.type === 'tool.completed') tools.delete(event.nativeId);
  }
  return { since: Date.parse(turn.at), tool: [...tools.values()].at(-1) };
}

/**
 * "Working · 1m 12s · Bash": how long the turn has run, and its current tool.
 * `since` is the execution host's clock: a client clock ahead of it overstates the time by the skew.
 */
export function nativeWorkLabel(work: NativeWork, now: number): string {
  return `Working · ${nativeElapsed(now - work.since)}${work.tool ? ` · ${work.tool}` : ''}`;
}

/** "12s", "1m 12s", "1h 3m". */
function nativeElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

const NATIVE_TOOL_LABEL_CHARS = 120;
const NATIVE_TOOL_LABEL_FILES = 3;
// Fits a tool card's box without scrolling, so the end of the output is what the reader sees.
const NATIVE_TOOL_OUTPUT_LINES = 10;
const NATIVE_COMMAND_CHARS = 200;
// "Change", not "Edit": the kind also covers creating, deleting and moving a file.
const NATIVE_TOOL_VERBS: Partial<Record<NativeToolKind, string>> = {
  command: 'Run',
  'file-edit': 'Change',
  'file-read': 'Read',
  search: 'Search',
};

/**
 * A tool call as a reader reads it: "Run npm test", "Change a.ts, b.ts", "Read a.ts", "Search src",
 * at most 120 characters before an ellipsis. A tool whose adapter gave no kind or subject keeps the
 * runner's own name.
 */
export function nativeToolLabel(tool: NativeSessionTool | undefined): string {
  if (!tool) return 'Tool';
  const title = tool.title?.trim();
  if (tool.kind === 'search' && title) {
    return nativeClip(title, NATIVE_TOOL_LABEL_CHARS);
  }
  const names = (tool.paths ?? []).map(
    (path) => path.replace(/\/+$/, '').split('/').at(-1) || path,
  );
  const files =
    names.length > NATIVE_TOOL_LABEL_FILES
      ? `${names.slice(0, NATIVE_TOOL_LABEL_FILES).join(', ')} and ${names.length - NATIVE_TOOL_LABEL_FILES} more`
      : names.join(', ');
  const verb = tool.kind && NATIVE_TOOL_VERBS[tool.kind];
  const subject = tool.kind === 'command' ? tool.command?.trim().split(/\r?\n/)[0] : files;
  if (!verb || !subject) {
    return title ? nativeClip(title, NATIVE_TOOL_LABEL_CHARS) : tool.name;
  }
  return nativeClip(`${verb} ${subject}`, NATIVE_TOOL_LABEL_CHARS);
}

/**
 * A command card's text: "$ npm test", then the last 10 lines it printed, with "… 12 earlier lines"
 * above them; its raw input and output stay one tap away. Undefined for any other tool, whose card
 * shows its raw input and output.
 */
export function nativeCommandText(tool: NativeSessionTool | undefined): string | undefined {
  if (tool?.kind !== 'command' || !tool.command) return undefined;
  // One line of the command: a heredoc would push the output out of view. All of it is in Raw.
  const lines = tool.command.trim().split(/\r?\n/);
  const command = `$ ${nativeClip(lines.length > 1 ? `${lines[0]} …` : lines[0], NATIVE_COMMAND_CHARS)}`;
  if (tool.output === undefined) return command;
  const text = nativeOutputText(tool.output);
  // Output that is not text would look like no output here; its raw card shows it.
  if (text === undefined) return undefined;
  const output = terminalLinesFromText(text.replace(/[\r\n]+$/, ''));
  if (!output.join('')) return command;
  return [command, ...nativeTailLines(output, NATIVE_TOOL_OUTPUT_LINES)].join('\n');
}

/** The last `max` lines, after a "… 12 earlier lines" line when some were left out. */
export function nativeTailLines(lines: string[], max: number): string[] {
  const hidden = Math.max(0, lines.length - max);
  return [
    ...(hidden ? [`… ${hidden} earlier ${hidden === 1 ? 'line' : 'lines'}`] : []),
    ...lines.slice(hidden),
  ];
}

/**
 * Runners return output as a string, as text blocks (`{ text }` or `{ content: { text } }`), or as a
 * process result (`{ stdout, stderr }`).
 */
function nativeOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const { stdout, stderr } = output as Record<string, unknown>;
    const streams = [stdout, stderr].filter(
      (stream): stream is string => typeof stream === 'string',
    );
    if (!streams.length) return undefined;
    return streams
      .map((stream) => stream.replace(/[\r\n]+$/, ''))
      .filter(Boolean)
      .join('\n');
  }
  if (!Array.isArray(output)) return undefined;
  const texts = output.flatMap((block: unknown) => {
    const value = block && typeof block === 'object' ? (block as Record<string, unknown>) : {};
    const content =
      value.content && typeof value.content === 'object'
        ? (value.content as Record<string, unknown>)
        : {};
    const text = typeof value.text === 'string' ? value.text : content.text;
    return typeof text === 'string' ? [text] : [];
  });
  return texts.length ? texts.join('\n') : undefined;
}

export type NativeTimelineRow =
  /**
   * `fold`: the summary row that hides this tool while folded. `ended`: a plan or thinking block
   * whose turn has ended. `usage`: per-turn telemetry attached to the turn's terminal or active row.
   */
  | {
      kind: 'entry';
      key: number;
      entry: NativeTimelineEntry;
      fold?: number;
      ended?: true;
      usage?: NativeTurnUsage;
    }
  /** Keyed by the entry that ended its turn; `tools` are the keys it hides. */
  | { kind: 'work'; key: number; label: string; tools: number[]; usage?: NativeTurnUsage };

/**
 * The timeline with a summary row for each finished turn's tool calls, "Worked for 4m 12s ·
 * 6 tools", just before the turn's end, and those tools marked with it. Nothing moves when a
 * turn finishes: the tools keep their place and their keys, and the row is added below them.
 * A turn ends at `turn.completed`, or at `session.closed` when its host stopped mid-turn.
 * Messages and statuses stay; a running turn has no summary.
 */
export function nativeTimelineRows(
  entries: NativeTimelineEntry[],
  previous?: readonly NativeTimelineRow[],
): NativeTimelineRow[] {
  const rows = timelineRows(entries);
  if (!previous?.length) return rows;
  const before = new Map(previous.map((row) => [`${row.kind}:${row.key}`, row]));
  return rows.map((row) => {
    const kept = before.get(`${row.kind}:${row.key}`);
    return kept && sameRow(kept, row) ? kept : row;
  });
}

function sameRow(a: NativeTimelineRow, b: NativeTimelineRow): boolean {
  if (a.kind === 'work' || b.kind === 'work')
    return (
      a.kind === 'work' &&
      b.kind === 'work' &&
      a.label === b.label &&
      sameTurnUsage(a.usage, b.usage) &&
      a.tools.length === b.tools.length &&
      a.tools.every((key, index) => key === b.tools[index])
    );
  return (
    a.entry === b.entry &&
    a.fold === b.fold &&
    a.ended === b.ended &&
    sameTurnUsage(a.usage, b.usage)
  );
}

function timelineRows(entries: NativeTimelineEntry[]): NativeTimelineRow[] {
  const rows: NativeTimelineRow[] = [];
  let turn: NativeTimelineEntry[] = [];
  for (const entry of entries) {
    const ends =
      entry.kind === 'status' && ['turn.completed', 'session.closed'].includes(entry.event.type);
    if (!ends) {
      turn.push(entry);
      continue;
    }
    const tools = turn.filter((item) => item.kind === 'tool');
    const autoApprovals = turn.filter(isAutomaticApprovalResolution);
    const hasFold = tools.length > 0 || autoApprovals.length > 0;
    for (const item of turn)
      rows.push({
        kind: 'entry',
        key: item.key,
        entry: item,
        ...(hasFold && (item.kind === 'tool' || isAutomaticApprovalResolution(item))
          ? { fold: entry.key }
          : {}),
        ...(item.kind === 'plan' || item.kind === 'thinking' ? { ended: true as const } : {}),
      });
    if (hasFold) {
      const prompt =
        turn.find(
          (item) =>
            item.kind === 'user' &&
            entry.event.commandId !== undefined &&
            item.event.commandId === entry.event.commandId,
        ) ?? turn.find((item) => item.kind === 'user');
      // Without its prompt in the kept history, the turn's first kept entry is the best start.
      const opened = prompt ?? turn[0];
      const elapsed = nativeElapsed(Date.parse(entry.event.at) - Date.parse(opened.event.at));
      const outcome =
        entry.event.type === 'session.closed' || entry.event.status === 'interrupted'
          ? 'Stopped after'
          : entry.event.status === 'failed'
            ? 'Failed after'
            : 'Worked for';
      const detail = tools.length
        ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`
        : `${autoApprovals.length} ${autoApprovals.length === 1 ? 'auto-approval' : 'auto-approvals'}`;
      rows.push({
        kind: 'work',
        key: entry.key,
        label: `${outcome} ${elapsed} · ${detail}`,
        tools: tools.map((tool) => tool.key),
        ...(entry.usage ? { usage: entry.usage } : {}),
      });
    }
    rows.push({
      kind: 'entry',
      key: entry.key,
      entry,
      ...(entry.usage ? { usage: entry.usage } : {}),
    });
    turn = [];
  }
  for (const item of turn)
    rows.push({
      kind: 'entry',
      key: item.key,
      entry: item,
      ...(item.usage ? { usage: item.usage } : {}),
    });
  return rows;
}

/**
 * Tools and plans shown running in a live read here. A turn the reader watched starts open when
 * it finishes, so its tools and plan don't fold away under them. A stored snapshot is not live: a
 * turn that finished while the reader was away starts folded.
 */
export function nativeWatchTools(rows: NativeTimelineRow[], watched: Set<number>, live: boolean) {
  if (!live) return;
  for (const row of rows)
    if (
      row.kind === 'entry' &&
      ((row.entry.kind === 'tool' && row.fold === undefined) ||
        (row.entry.kind === 'plan' && !row.ended))
    )
      watched.add(row.key);
}

/** A plan shows its steps while its turn runs, or when the reader watched it run. */
export function nativePlanOpen(
  row: Extract<NativeTimelineRow, { kind: 'entry' }>,
  watched: ReadonlySet<number>,
): boolean {
  return !row.ended || watched.has(row.key);
}

export function nativeFoldWatched(
  row: Extract<NativeTimelineRow, { kind: 'work' }>,
  watched: ReadonlySet<number>,
): boolean {
  return row.tools.some((key) => watched.has(key));
}

/** Tool disclosure is a display choice shared by the web and mobile view-state owners. */
export function nativeToolDisclosureKey(sequence: number): string {
  return `tool:${sequence}`;
}

/** Thinking disclosure key shared by Command Center and Companion. */
export function nativeThinkingDisclosureKey(sequence: number): string {
  return `thinking:${sequence}`;
}

export interface NativeThinkingBlock {
  text: string;
  preview: string;
  lines: number;
  streaming: boolean;
  durationMs?: number;
  label: string;
}

const NATIVE_THINKING_PREVIEW_CHARS = 120;

/**
 * Collapsible thinking block metadata for a `thinking` timeline entry so Command Center and
 * Companion render consistent headers, previews, and expanded reasoning without duplicating logic.
 */
export function nativeThinkingBlock(
  entry: NativeTimelineEntry,
  ended = false,
): NativeThinkingBlock | undefined {
  if (entry.kind !== 'thinking') return undefined;
  const text = entry.text.replace(/\n+$/, '');
  const lines = text ? text.split('\n').length : 0;
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  const preview = nativeClip(firstLine, NATIVE_THINKING_PREVIEW_CHARS);
  const durationMs = entry.event.durationMs;
  const streaming = !ended;
  const label = streaming
    ? 'Thinking…'
    : durationMs !== undefined
      ? durationMs < 1000
        ? 'Thought for <1s'
        : `Thought for ${nativeElapsed(durationMs)}`
      : 'Thought';
  return {
    text,
    preview,
    lines,
    streaming,
    ...(durationMs !== undefined ? { durationMs } : {}),
    label,
  };
}

/**
 * Latest thinking block for the open turn (if any), usable even when `nativeTimeline` keeps
 * `includeThinking` off by default.
 */
export function nativeThinkingState(events: NativeSessionEvent[]): NativeThinkingBlock | undefined {
  const openTurn = nativeOpenTurn(events);
  if (!openTurn) return undefined;
  const thinkingEntries = nativeTimeline(
    events.filter((event) => event.sequence >= openTurn.sequence),
    { includeThinking: true },
  ).filter((entry) => entry.kind === 'thinking');
  const latest = thinkingEntries.at(-1);
  return latest ? nativeThinkingBlock(latest, false) : undefined;
}

export interface NativeToolOutputTail {
  lines: string[];
  text: string;
  hiddenLines: number;
  streaming: boolean;
  truncated: boolean;
}

/**
 * Live or completed tool output tail (ANSI-stripped, bounded to `maxLines`) for rendering
 * streaming command/tool output across web and mobile without duplicating output parsing.
 */
export function nativeToolOutputTail(
  tool: NativeSessionTool | undefined,
  options?: { streaming?: boolean; maxLines?: number },
): NativeToolOutputTail | undefined {
  if (!tool || tool.output === undefined) return undefined;
  const raw = nativeOutputText(tool.output);
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/[\r\n]+$/, '');
  const allLines = terminalLinesFromText(cleaned);
  if (!allLines.join('')) return undefined;
  const maxLines = Math.max(1, options?.maxLines ?? NATIVE_TOOL_OUTPUT_LINES);
  const hiddenLines = Math.max(0, allLines.length - maxLines);
  const lines = nativeTailLines(allLines, maxLines);
  const byteTruncated =
    typeof tool.output === 'string' &&
    utf8Encoder.encode(tool.output).byteLength >= MAX_TOOL_OUTPUT_DELTA_BYTES;
  return {
    lines,
    text: lines.join('\n'),
    hiddenLines,
    streaming: options?.streaming ?? tool.status === 'in_progress',
    truncated: hiddenLines > 0 || byteTruncated,
  };
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

/** Compact per-turn telemetry label (tokens, speed, cost, local badge), or undefined when empty. */
export function nativeTurnUsageLabel(usage: NativeTurnUsage | undefined): string | undefined {
  if (!usage) return undefined;
  const parts: string[] = [];
  const input = usage.inputTokens ?? usage.tokens?.inputTokens;
  const output = usage.outputTokens ?? usage.tokens?.outputTokens;
  if (input !== undefined) parts.push(`${formatTokenCount(input)} in`);
  if (output !== undefined) parts.push(`${formatTokenCount(output)} out`);
  if (usage.tokensPerSecond !== undefined && usage.tokensPerSecond > 0) {
    const rate =
      usage.tokensPerSecond >= 10
        ? String(Math.round(usage.tokensPerSecond))
        : usage.tokensPerSecond.toFixed(1);
    parts.push(`${rate} tok/s`);
  }
  const costUsd = usage.costUsd ?? (usage.cost?.currency === 'USD' ? usage.cost.amount : undefined);
  if (costUsd !== undefined && costUsd > 0) {
    parts.push(`$${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(2)}`);
  }
  if (usage.local) parts.push('local');
  return parts.length ? parts.join(' · ') : undefined;
}
