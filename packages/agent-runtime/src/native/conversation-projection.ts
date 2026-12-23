import type { NativeConversationOmission, NativeSessionEvent } from '@farmslot/protocol';
import { computeProtectedProjectionWindow } from '@farmslot/protocol/client-cache';

export interface ProjectionEntry {
  event: NativeSessionEvent;
  lastSequence: number;
  bytes: number;
  omission?: NativeConversationOmission;
}

/**
 * Coalesce a streaming `text.delta` / `thinking.delta` into `projection[targetIndex]` using
 * O(1) incremental byte accounting and cached per-entry `bytes` (never re-stringifying prefixes).
 */
export function coalesceProjectionSegment(
  projection: ProjectionEntry[],
  targetIndex: number,
  event: NativeSessionEvent,
  projectionBytes: number,
  maxProjectionBytes: number,
  encodedBytes: (value: unknown) => number,
): number {
  const target = projection[targetIndex]!;
  // Account for only this delta. Stringifying the cumulative prefix on every token
  // makes a long response quadratic even when its transport contains only deltas.
  const nextDuration = event.durationMs ?? target.event.durationMs;
  const durationDelta =
    event.durationMs === undefined
      ? 0
      : target.event.durationMs === undefined
        ? encodedBytes({ durationMs: event.durationMs }) - 1
        : String(event.durationMs).length - String(target.event.durationMs).length;
  const added = encodedBytes(event.text ?? '') - 2 + durationDelta;
  let canFit = !target.omission;
  if (canFit && projectionBytes + added > maxProjectionBytes) {
    canFit = computeProtectedProjectionWindow(
      projection,
      targetIndex,
      (entry) => entry.event.sequence,
      (entry) => entry.lastSequence,
      (entry) => entry.bytes,
      projectionBytes,
      added,
      maxProjectionBytes,
    ).canFit;
  }
  let nextBytes = projectionBytes;
  if (!canFit) {
    target.omission ??= {
      anchorSequence: target.event.sequence,
      after: event.sequence - 1,
      through: event.sequence,
    };
    target.omission.through = event.sequence;
  } else {
    target.event = {
      ...target.event,
      text: (target.event.text ?? '') + (event.text ?? ''),
      ...(nextDuration !== undefined ? { durationMs: nextDuration } : {}),
    };
    target.bytes += added;
    nextBytes += added;
  }
  target.lastSequence = Math.max(target.lastSequence, event.sequence);
  return nextBytes;
}

/**
 * Evict front projection entries while over byte or row budgets, cascading through any evicted
 * anchor's highest absorbed sequence so no absorbed non-contiguous delta is dropped silently.
 */
export function evictProjectionFront(
  projection: ProjectionEntry[],
  projectionBytes: number,
  historyBefore: number,
  maxProjectionBytes: number,
  maxProjectionRows: number,
): { projectionBytes: number; historyBefore: number } {
  let bytes = projectionBytes;
  let before = historyBefore;
  while (
    (bytes > maxProjectionBytes || projection.length > maxProjectionRows) &&
    projection.length > 1
  ) {
    let evictThrough = 0;
    do {
      const removed = projection.shift()!;
      bytes -= removed.bytes;
      evictThrough = Math.max(
        evictThrough,
        removed.event.sequence,
        removed.lastSequence,
        removed.omission?.through ?? 0,
      );
    } while (projection.length > 0 && projection[0]!.event.sequence <= evictThrough);
    before = Math.max(before, projection[0] ? projection[0].event.sequence - 1 : evictThrough);
  }
  return { projectionBytes: bytes, historyBefore: before };
}

/** Build the sparse `coalescedThrough` wire map for non-contiguous absorbed ranges. */
export function buildProjectionCoalescedThrough(
  projection: readonly ProjectionEntry[],
): Record<number, number> | undefined {
  const coalescedThrough: Record<number, number> = {};
  for (let index = 0; index < projection.length; index += 1) {
    const entry = projection[index]!;
    const nextSequence = projection[index + 1]?.event.sequence;
    if (nextSequence !== undefined && entry.lastSequence >= nextSequence) {
      coalescedThrough[entry.event.sequence] = entry.lastSequence;
    }
  }
  return Object.keys(coalescedThrough).length ? coalescedThrough : undefined;
}

/** Raw runner fields up to this size stay: ids, provenance, status and usage counters. */
const RAW_TOOL_FIELD_BYTES = 256;
/** Read by viewers whatever their size: they join a tool's events and say whose tool it is. */
const VIEWER_TOOL_FIELDS: ReadonlySet<string> = new Set([
  'usage',
  'toolCallId',
  'subagentId',
  'childSessionId',
]);

/**
 * A tool event as a viewer first receives it. `data` is the runner's own message, whose large
 * fields repeat what `tool` already holds normalized; `native.session.read` still returns them.
 */
function withoutRawToolData(event: NativeSessionEvent): NativeSessionEvent {
  if (!event.tool || !event.data || !event.type.startsWith('tool.')) return event;
  const entries = Object.entries(event.data);
  const kept = entries.filter(
    ([key, value]) =>
      VIEWER_TOOL_FIELDS.has(key) ||
      Buffer.byteLength(JSON.stringify(value) ?? '') <= RAW_TOOL_FIELD_BYTES,
  );
  return kept.length === entries.length ? event : { ...event, data: Object.fromEntries(kept) };
}

/** The events of the entries after `after`, as a viewer first receives them. */
export function viewerEvents(
  entries: readonly Pick<ProjectionEntry, 'event'>[],
  after = 0,
): NativeSessionEvent[] {
  return entries.flatMap(({ event }) =>
    event.sequence > after ? [withoutRawToolData(event)] : [],
  );
}
