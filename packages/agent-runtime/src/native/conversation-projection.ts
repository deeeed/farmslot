import type { NativeConversationOmission, NativeSessionEvent } from '@farmslot/protocol';
import { computeProtectedProjectionWindow } from '@farmslot/protocol/client-cache';

import { withoutRawToolData } from './raw-tool-data.js';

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

export interface InitialWindowBudget {
  initialRows: number;
  initialBytes: number;
}

/**
 * The newest entries a first open sends, within the initial row and byte budget (always at least
 * the last one). The window grows back over any older entry that absorbed text past its start, such
 * as a parent answer streaming around subagent rows: cutting there would lose that text.
 */
export function initialProjectionWindow(
  projection: readonly ProjectionEntry[],
  historyBefore: number,
  { initialRows, initialBytes }: InitialWindowBudget,
): { entries: readonly ProjectionEntry[]; historyBefore: number } {
  let start = projection.length;
  let bytes = 0;
  while (start > 0 && projection.length - start < initialRows) {
    bytes += projection[start - 1]!.bytes;
    if (bytes > initialBytes && start < projection.length) break;
    start -= 1;
  }
  for (let index = start - 1; index >= 0; index -= 1) {
    const entry = projection[index]!;
    const through = Math.max(entry.lastSequence, entry.omission?.through ?? 0);
    if (through >= projection[start]!.event.sequence) start = index;
  }
  return start > 0
    ? { entries: projection.slice(start), historyBefore: projection[start]!.event.sequence - 1 }
    : { entries: projection, historyBefore };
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

/** The events of the entries after `after`, as a viewer first receives them. */
export function viewerEvents(
  entries: readonly Pick<ProjectionEntry, 'event'>[],
  after = 0,
): NativeSessionEvent[] {
  return entries.flatMap(({ event }) =>
    event.sequence > after ? [withoutRawToolData(event)] : [],
  );
}
