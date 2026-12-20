import type {
  NativeConversationOmission,
  NativeConversationReset,
  NativeSessionEvent,
} from '../rpc/native-session.js';

const SUBAGENT_TOOL_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

/**
 * Extract the foreign subagent conversation UUID from a subagent-scoped tool call ID
 * (e.g. ACP streams subagent calls on the parent session as `<subagent-uuid>:call_<id>`).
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
 * - `null`: adapter-confirmed parent-owned event (never re-parsed against `event.sessionId`)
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
 *   `policy` and no `toolCallId`, and `subagentId === undefined`).
 */
export function isInterleavedBackgroundNativeEvent(
  event: NativeSessionEvent,
  parentNativeSessionId?: string,
): boolean {
  if (
    event.type === 'subagent.started' ||
    event.type === 'subagent.updated' ||
    event.type === 'subagent.completed' ||
    event.type === 'subagent.failed'
  ) {
    return true;
  }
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

/** Build the sparse `coalescedThrough` map for a hydrated reset/initial replay snapshot. */
export function buildResetCoalescedThrough(
  snapshot: Pick<NativeConversationReset, 'events' | 'cursor'> & {
    omissions?: readonly NativeConversationOmission[];
    coalescedThrough?: Readonly<Record<number, number>>;
  },
): Record<number, number> | undefined {
  const lastSequences = resolveProjectionLastSequences(
    snapshot.events,
    snapshot.cursor,
    snapshot.omissions,
    snapshot.coalescedThrough,
  );
  const coalescedThrough: Record<number, number> = {};
  for (let index = 0; index < snapshot.events.length; index += 1) {
    const seq = snapshot.events[index]!.sequence;
    const through = lastSequences[index]!;
    if (through > seq) coalescedThrough[seq] = through;
  }
  return Object.keys(coalescedThrough).length ? coalescedThrough : undefined;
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
 * Determine whether evicting older rows before `targetIndex` (and any earlier row whose absorbed
 * sequence range overlaps `targetIndex`) frees enough projection bytes to fit `addedBytes` without
 * evicting `targetIndex` itself.
 */
export function computeProtectedProjectionWindow<T>(
  items: readonly T[],
  targetIndex: number,
  sequenceOf: (item: T) => number,
  lastSequenceOf: (item: T) => number,
  bytesOf: (item: T) => number,
  totalBytes: number,
  addedBytes: number,
  maxBytes: number,
): { canFit: boolean; minProtectedSeq: number } {
  let earliestProtected = targetIndex;
  let minProtectedSeq = sequenceOf(items[targetIndex]!);
  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (lastSequenceOf(item) >= minProtectedSeq) {
      earliestProtected = i;
      minProtectedSeq = sequenceOf(item);
    }
  }
  let evictableBytes = 0;
  for (let i = 0; i < earliestProtected; i += 1) {
    evictableBytes += bytesOf(items[i]!);
  }
  const protectedBytes = totalBytes - evictableBytes;
  return {
    canFit: protectedBytes + addedBytes <= maxBytes,
    minProtectedSeq,
  };
}

/**
 * Stateful active-segment tracker for `nativeTimeline` across interleaved background events.
 * A segment ends at `gapAfter`, after which events are not loaded.
 */
export function createNativeTimelineSegmentTracker<TEntry>(gapAfter = Infinity) {
  let activeSegment:
    | {
        entry: TEntry;
        start: number;
        kind: 'assistant' | 'thinking';
        generation: NativeSessionEvent['generation'];
        commandId: NativeSessionEvent['commandId'];
      }
    | undefined;
  let parentNativeSessionId: string | undefined;

  return {
    observeSessionStarted(event: NativeSessionEvent): void {
      if (event.type === 'session.started' && event.nativeId) {
        parentNativeSessionId = event.nativeId;
      }
    },
    match(kind: 'assistant' | 'thinking', event: NativeSessionEvent): TEntry | undefined {
      if (
        activeSegment &&
        activeSegment.kind === kind &&
        activeSegment.commandId === event.commandId &&
        activeSegment.generation === event.generation &&
        !(activeSegment.start <= gapAfter && event.sequence > gapAfter)
      ) {
        return activeSegment.entry;
      }
      return undefined;
    },
    set(entry: TEntry, kind: 'assistant' | 'thinking', event: NativeSessionEvent): void {
      activeSegment = {
        entry,
        start: event.sequence,
        kind,
        generation: event.generation,
        commandId: event.commandId,
      };
    },
    clear(): void {
      activeSegment = undefined;
    },
    afterPreservableEntry(event: NativeSessionEvent): void {
      const preserve = Boolean(
        activeSegment &&
        activeSegment.commandId === event.commandId &&
        activeSegment.generation === event.generation &&
        isInterleavedBackgroundNativeEvent(event, parentNativeSessionId),
      );
      if (!preserve) activeSegment = undefined;
    },
    afterInPlaceToolUpdate(event: NativeSessionEvent): void {
      if (!isInterleavedBackgroundNativeEvent(event, parentNativeSessionId)) {
        activeSegment = undefined;
      }
    },
  };
}
