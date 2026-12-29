import type {
  NativeConversationOmission,
  NativeConversationPage,
  NativeConversationReset,
  NativeSessionEvent,
} from '@farmslot/protocol';
import {
  computeProtectedProjectionWindow,
  findActivePrefixAfter,
  findCoalesceSegmentIndex,
} from '@farmslot/protocol/client-cache';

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
 * The oldest entry the next event may still change: a tool of the running turn that has not
 * completed, or the answer or thinking that streams on around background rows. A client without that
 * row drops the tool's output, or shows the rest of an answer without its start.
 */
function firstLiveEntry(
  projection: readonly ProjectionEntry[],
  parentNativeSessionId?: string,
): number {
  const tail = projection.at(-1)?.event;
  if (!tail) return 0;
  let first = projection.length;
  for (const type of ['text.delta', 'thinking.delta'] as const) {
    const index = findCoalesceSegmentIndex(
      projection,
      { ...tail, type },
      (entry) => entry.event,
      parentNativeSessionId,
    );
    if (index >= 0) first = Math.min(first, index);
  }
  const completed = new Set<string>();
  for (let index = projection.length - 1; index >= 0; index -= 1) {
    const { type, nativeId } = projection[index]!.event;
    if (type === 'turn.started' || type === 'turn.completed') break;
    if (!nativeId) continue;
    if (type === 'tool.completed') completed.add(nativeId);
    else if (type === 'tool.started' && !completed.has(nativeId)) first = Math.min(first, index);
  }
  return first;
}

/**
 * The newest entries a first open sends, within the initial row and byte budget (always at least
 * the last one). The window grows back to every entry that is still live, and over any older entry
 * that absorbed text past its start, such as a parent answer streaming around subagent rows:
 * cutting there would lose that text.
 */
function initialProjectionWindow(
  projection: readonly ProjectionEntry[],
  historyBefore: number,
  { initialRows, initialBytes }: InitialWindowBudget,
  parentNativeSessionId?: string,
): { entries: readonly ProjectionEntry[]; historyBefore: number } {
  let start = projection.length;
  let bytes = 0;
  while (start > 0 && projection.length - start < initialRows) {
    bytes += projection[start - 1]!.bytes;
    if (bytes > initialBytes && start < projection.length) break;
    start -= 1;
  }
  start = Math.min(start, firstLiveEntry(projection, parentNativeSessionId));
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
function buildProjectionCoalescedThrough(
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

/** The bounded snapshot a client opens a conversation with. */
export function initialSnapshot(
  page: NativeConversationPage,
  projection: readonly ProjectionEntry[],
  pinned: Pick<NativeConversationReset, 'historyBefore' | 'openingPrompt' | 'analytics'>,
  budget: InitialWindowBudget,
): NativeConversationReset {
  const parentNativeSessionId = page.session.nativeSessionId || undefined;
  const { entries, historyBefore } = initialProjectionWindow(
    projection,
    pinned.historyBefore,
    budget,
    parentNativeSessionId,
  );
  const omissions = entries.flatMap((entry) => (entry.omission ? [{ ...entry.omission }] : []));
  const coalescedThrough = buildProjectionCoalescedThrough(entries);
  const activePrefixAfter = findActivePrefixAfter(
    entries,
    (entry) => entry.event,
    (entry) => entry.omission,
    parentNativeSessionId,
  );
  const windowed = historyBefore > (page.scope?.startAfter ?? 0);
  return {
    ...page,
    events: viewerEvents(entries),
    historyBefore,
    truncated: windowed || omissions.length > 0,
    ...(omissions.length ? { omissions } : {}),
    ...(windowed && pinned.openingPrompt ? { openingPrompt: pinned.openingPrompt } : {}),
    ...(pinned.analytics ? { analytics: pinned.analytics } : {}),
    ...(coalescedThrough ? { coalescedThrough } : {}),
    ...(activePrefixAfter !== undefined ? { activePrefixAfter } : {}),
  };
}
