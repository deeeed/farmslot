import {
  accumulateNativeSessionAnalytics,
  buildOpeningPromptFromEvent,
  extractOpeningPromptFromEvents,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeCommandReceipt,
  type NativeConversationCursor,
  type NativeConversationDeltaPage,
  type NativeConversationPage,
  type NativeConversationReset,
  type NativeConversationUpdate,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionOpeningPrompt,
  type NativeSessionReadResult,
} from '@farmslot/protocol';
import {
  applyToolOutputDelta,
  findActivePrefixAfter,
  findCoalesceSegmentIndex,
  MAX_TOOL_OUTPUT_DELTA_BYTES,
  resolveProjectionLastSequences,
} from '@farmslot/protocol/client-cache';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';
import { NATIVE_CONVERSATION_LIMITS } from '@farmslot/protocol/rpc';

import {
  buildProjectionCoalescedThrough,
  coalesceProjectionSegment,
  evictProjectionFront,
  initialProjectionWindow,
  type InitialWindowBudget,
  type ProjectionEntry,
  viewerEvents,
} from './conversation-projection.js';

const MAX_FRAME = 1024 * 1024;
const MAX_PROJECTION = NATIVE_CONVERSATION_LIMITS.projectionBytes;
const MAX_REPLAY = NATIVE_CONVERSATION_LIMITS.replayEvents;
const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** JSON escaping counts too. Iteration never splits a Unicode code point. */
export function splitNativeText(text: string): string[] {
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const point of text) {
    const size = encodedBytes(point) - 2;
    if (bytes + size > 60 * 1024 - 2) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += point;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function stripQueuedReceiptPreview(receipt: NativeCommandReceipt): NativeCommandReceipt {
  const { text: _text, textTruncated: _textTruncated, ...compact } = receipt;
  return compact;
}

/** Keep request/receipt counts explicit when metadata needs an authorized detail read. */
function boundedMetadata(page: NativeSessionReadResult): NativeConversationPage {
  const {
    omissions: _omissions,
    historyBefore: _historyBefore,
    truncated: _truncated,
    activePrefixAfter: _activePrefixAfter,
    coalescedThrough: _coalescedThrough,
    openingPrompt: _openingPrompt,
    analytics: _analytics,
    ...pageMetadata
  } = page as NativeConversationReset;
  const base = { ...pageMetadata, events: [], commands: [], pendingRequests: [] };
  let remaining = 96 * 1024 - encodedBytes(base);
  const take = <T>(items: T[], fallback?: (item: T) => T | undefined): T[] => {
    const kept: T[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      let candidate = items[i];
      let bytes = encodedBytes(candidate);
      if (bytes > remaining && fallback) {
        const compact = fallback(candidate);
        if (compact) {
          candidate = compact;
          bytes = encodedBytes(candidate);
        }
      }
      if (bytes > remaining) continue;
      kept.unshift(candidate);
      remaining -= bytes;
    }
    return kept;
  };
  const pendingRequests = take(pageMetadata.pendingRequests);
  const commands = take(pageMetadata.commands, (receipt) =>
    isNativeReceiptActivelyQueued(receipt) && receipt.text !== undefined
      ? stripQueuedReceiptPreview(receipt)
      : undefined,
  );
  const inherited =
    'metadataOmitted' in pageMetadata
      ? (pageMetadata as NativeConversationPage).metadataOmitted
      : undefined;
  const omitted = {
    commands: pageMetadata.commands.length - commands.length + (inherited?.commands ?? 0),
    pendingRequests:
      pageMetadata.pendingRequests.length -
      pendingRequests.length +
      (inherited?.pendingRequests ?? 0),
  };
  return {
    ...pageMetadata,
    events: [],
    commands,
    pendingRequests,
    ...(omitted.commands || omitted.pendingRequests ? { metadataOmitted: omitted } : {}),
  };
}

/** The journal writer maintains this projection once, independently of viewer count.
 * Only committed pages enter it. Listeners get a wakeup, never a cumulative transcript.
 */
export class NativeConversationJournal {
  constructor(
    private readonly hostGeneration: string,
    seedOpeningPrompt?: NativeSessionOpeningPrompt,
    seedAnalytics?: NativeSessionAnalyticsAccumulator,
  ) {
    this.openingPrompt = seedOpeningPrompt;
    this.analytics = hasNativeSessionAnalyticsAccumulatorData(seedAnalytics)
      ? seedAnalytics
      : undefined;
  }
  private page?: NativeConversationPage;
  private recent: Array<{ event: NativeSessionEvent; bytes: number }> = [];
  private recentBytes = 0;
  private projection: ProjectionEntry[] = [];
  private projectionBytes = 0;
  private historyBefore = 0;
  private openingPrompt?: NativeSessionOpeningPrompt;
  private analytics?: NativeSessionAnalyticsAccumulator;
  /** Called when the last listener leaves. */
  onUnviewed?: () => void;
  private readonly listeners = new Set<(page: NativeSessionReadResult) => void>();

  private initHistoryBefore(page: NativeSessionReadResult, scopeStart: number): void {
    if (this.page) return;
    const firstSequence = page.events[0]?.sequence;
    if (firstSequence !== undefined && firstSequence > scopeStart + 1) {
      this.historyBefore = firstSequence - 1;
    } else if (firstSequence === undefined && page.cursor > scopeStart) {
      this.historyBefore = page.cursor;
    }
  }

  private capturePinnedMetadata(event: NativeSessionEvent, scopeStart: number): void {
    if (!this.openingPrompt && this.historyBefore <= scopeStart) {
      const candidate = buildOpeningPromptFromEvent(event);
      if (candidate) this.openingPrompt = candidate;
    }
    const next = foldNativeSessionAnalyticsEvent(this.analytics, event);
    if (hasNativeSessionAnalyticsAccumulatorData(next)) this.analytics = next;
  }

  private applyToolOutputDeltaEvent(event: NativeSessionEvent): void {
    if (!event.nativeId || !event.chunk) return;
    for (let idx = this.projection.length - 1; idx >= 0; idx--) {
      const candidate = this.projection[idx];
      if (
        candidate.event.nativeId !== event.nativeId ||
        candidate.event.commandId !== event.commandId ||
        candidate.event.generation !== event.generation
      )
        continue;
      if (candidate.event.type === 'tool.completed') break;
      if (candidate.event.type !== 'tool.started') continue;
      const updatedTool = applyToolOutputDelta(
        candidate.event.tool,
        event.chunk,
        MAX_TOOL_OUTPUT_DELTA_BYTES,
      );
      if (updatedTool) {
        const updated: NativeSessionEvent = { ...candidate.event, tool: updatedTool };
        const nextBytes = encodedBytes(updated);
        this.projectionBytes += nextBytes - candidate.bytes;
        candidate.event = updated;
        candidate.bytes = nextBytes;
        candidate.lastSequence = Math.max(candidate.lastSequence, event.sequence);
      }
      break;
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
  get sequence(): number {
    return this.page?.cursor ?? 0;
  }
  get metadata(): NativeConversationPage | undefined {
    return this.page;
  }
  get sessionAnalytics(): NativeSessionAnalyticsAccumulator | undefined {
    return this.analytics;
  }
  get released(): boolean {
    return this.page?.scope?.released === true;
  }

  listen(listener: (page: NativeSessionReadResult) => void): () => void {
    this.listeners.add(listener);
    return () => {
      if (this.listeners.delete(listener) && !this.listeners.size) this.onUnviewed?.();
    };
  }

  private appendRecent(event: NativeSessionEvent, bytes: number): void {
    this.recent.push({ event, bytes });
    this.recentBytes += bytes;
    while (this.recent.length > MAX_REPLAY || this.recentBytes > MAX_PROJECTION)
      this.recentBytes -= this.recent.shift()!.bytes;
  }

  private appendProjectionEvent(
    event: NativeSessionEvent,
    eventBytes: number,
    parentNativeSessionId?: string,
  ): void {
    const targetIndex = findCoalesceSegmentIndex(
      this.projection,
      event,
      (entry) => entry.event,
      parentNativeSessionId,
    );
    if (targetIndex >= 0) {
      this.projectionBytes = coalesceProjectionSegment(
        this.projection,
        targetIndex,
        event,
        this.projectionBytes,
        MAX_PROJECTION,
        encodedBytes,
      );
    } else if (event.type === 'tool.output.delta') {
      this.applyToolOutputDeltaEvent(event);
    } else {
      this.projection.push({ event, bytes: eventBytes, lastSequence: event.sequence });
      this.projectionBytes += eventBytes;
    }
    const evicted = evictProjectionFront(
      this.projection,
      this.projectionBytes,
      this.historyBefore,
      MAX_PROJECTION,
      NATIVE_CONVERSATION_LIMITS.projectionRows,
    );
    this.projectionBytes = evicted.projectionBytes;
    this.historyBefore = evicted.historyBefore;
  }

  commit(page: NativeSessionReadResult): void {
    const scopeStart = page.scope?.startAfter ?? 0;
    this.initHistoryBefore(page, scopeStart);
    const parentNativeSessionId =
      page.session.nativeSessionId || this.page?.session.nativeSessionId || undefined;
    let lastSequence = this.sequence;
    for (const event of page.events) {
      if (event.sequence <= lastSequence) continue;
      lastSequence = event.sequence;
      this.capturePinnedMetadata(event, scopeStart);
      const eventBytes = encodedBytes(event);
      this.appendRecent(event, eventBytes);
      this.appendProjectionEvent(event, eventBytes, parentNativeSessionId);
    }
    this.page =
      this.page &&
      page.session === this.page.session &&
      page.commands === this.page.commands &&
      page.pendingRequests === this.page.pendingRequests
        ? { ...this.page, cursor: page.cursor, scope: page.scope }
        : boundedMetadata(page);
    for (const listener of this.listeners) listener({ ...this.page, events: page.events });
  }

  /** Gateway mirrors seed a bounded projection, never fabricate replay for compressed rows. */
  reset(snapshot: NativeConversationReset): void {
    this.page = boundedMetadata(snapshot);
    this.historyBefore = snapshot.historyBefore;
    const scopeStart = snapshot.scope?.startAfter ?? 0;
    this.openingPrompt =
      snapshot.openingPrompt ??
      (snapshot.historyBefore <= scopeStart
        ? extractOpeningPromptFromEvents(snapshot.events)
        : undefined);
    const seededAnalytics = accumulateNativeSessionAnalytics(snapshot.events, snapshot.analytics);
    this.analytics = hasNativeSessionAnalyticsAccumulatorData(seededAnalytics)
      ? seededAnalytics
      : undefined;
    this.recent = [];
    this.recentBytes = 0;
    const lastSequences = resolveProjectionLastSequences(
      snapshot.events,
      snapshot.cursor,
      snapshot.omissions,
      snapshot.coalescedThrough,
    );
    this.projection = snapshot.events.map((event, index) => {
      const omission = snapshot.omissions?.find((item) => item.anchorSequence === event.sequence);
      return {
        event,
        bytes: encodedBytes(event),
        lastSequence: lastSequences[index]!,
        ...(omission ? { omission: { ...omission } } : {}),
      };
    });
    this.projectionBytes = this.projection.reduce((bytes, entry) => bytes + entry.bytes, 0);
  }

  resume(
    after?: NativeConversationCursor,
    budget: InitialWindowBudget = NATIVE_CONVERSATION_LIMITS,
  ): Exclude<NativeConversationUpdate, { kind: 'delta' }> {
    const page = this.page;
    if (!page) throw new Error('Native conversation has no committed identity');
    const cursor: NativeConversationCursor = {
      executionNodeId: page.session.executionNodeId,
      hostGeneration: this.hostGeneration,
      sessionId: page.session.id,
      generation: page.session.generation,
      sequence: page.cursor,
    };
    const minimum = this.recent[0]?.event.sequence ?? page.cursor + 1;
    if (
      after &&
      after.executionNodeId === cursor.executionNodeId &&
      after.sessionId === cursor.sessionId &&
      after.hostGeneration === cursor.hostGeneration &&
      after.generation === cursor.generation &&
      Number.isSafeInteger(after.sequence) &&
      after.sequence >= minimum - 1 &&
      after.sequence <= cursor.sequence
    ) {
      const update: NativeConversationUpdate = {
        kind: 'replay',
        cursor,
        page: {
          ...page,
          events: viewerEvents(this.recent, after.sequence),
        },
      };
      if (encodedBytes(update) <= MAX_FRAME - 1024) return update;
    }
    const { entries, historyBefore } = initialProjectionWindow(
      this.projection,
      this.historyBefore,
      budget,
    );
    const omissions = entries.flatMap((entry) => (entry.omission ? [{ ...entry.omission }] : []));
    const coalescedThrough = buildProjectionCoalescedThrough(entries);
    const activePrefixAfter = findActivePrefixAfter(
      entries,
      (entry) => entry.event,
      (entry) => entry.omission,
      page.session.nativeSessionId || undefined,
    );
    const snapshot: NativeConversationReset = {
      ...page,
      events: viewerEvents(entries),
      historyBefore,
      truncated: historyBefore > (page.scope?.startAfter ?? 0) || omissions.length > 0,
      ...(omissions.length ? { omissions } : {}),
      ...(historyBefore > (page.scope?.startAfter ?? 0) && this.openingPrompt
        ? { openingPrompt: this.openingPrompt }
        : {}),
      ...(this.analytics ? { analytics: this.analytics } : {}),
      ...(coalescedThrough ? { coalescedThrough } : {}),
      ...(activePrefixAfter !== undefined ? { activePrefixAfter } : {}),
    };
    // Omitted metadata is explicit; the original authorized read keeps the full detail.
    const update: NativeConversationUpdate = { kind: 'reset', cursor, snapshot };
    if (encodedBytes(update) > MAX_FRAME - 1024)
      return { kind: 'terminal', reason: 'source-unavailable' };
    return update;
  }
}

/** How long live delivery gathers new events before sending them together. */
const LIVE_DELIVERY_WINDOW_MS = 16;

/** A single bounded delivery queue. start() is called only after the initial reply is written. */
export class NativeConversationSubscription {
  readonly initial: Exclude<NativeConversationUpdate, { kind: 'delta' }>;
  private stopListening: () => void;
  private pending?: NativeConversationPage;
  private delivered?: NativeConversationPage;
  private events: NativeSessionEvent[] = [];
  private bytes = 0;
  private active = false;
  private stopped = false;
  private terminal?: Extract<NativeConversationUpdate, { kind: 'terminal' }>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    journal: NativeConversationJournal,
    after: NativeConversationCursor | undefined,
    private readonly deliver: (update: NativeConversationUpdate) => void,
  ) {
    // Listener first. The journal and this high-water read share the host's synchronous commit order.
    this.stopListening = journal.listen((page) => this.enqueue(page));
    this.initial = journal.resume(after);
    if (this.initial.kind === 'terminal') this.stop();
    else this.delivered = this.initial.kind === 'reset' ? this.initial.snapshot : this.initial.page;
  }

  start(): void {
    if (this.stopped) return;
    this.active = true;
    if (this.terminal) this.finish(this.terminal);
    else if (this.pending) this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.stopListening();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    this.events = [];
  }

  private enqueue(page: NativeConversationPage): void {
    if (this.stopped || this.terminal) return;
    if (
      this.initial.kind !== 'terminal' &&
      page.session.generation !== this.initial.cursor.generation
    ) {
      this.finish({ kind: 'terminal', reason: 'source-unavailable' });
      return;
    }
    this.pending = page;
    this.events.push(...page.events);
    this.bytes += encodedBytes(page.events);
    if (this.bytes + encodedBytes({ ...page, events: [] }) > MAX_FRAME - 1024) {
      this.finish({ kind: 'terminal', reason: 'resync-required' });
      return;
    }
    if (this.active) this.schedule();
  }

  private schedule(): void {
    if (this.bytes >= 64 * 1024) this.flush();
    // One 60 Hz frame: a viewer renders each update as it comes, and a stream emitting every
    // ~50 ms is not paired into ~10 Hz deliveries. 64 KB still flushes at once.
    else this.timer ??= setTimeout(() => this.flush(), LIVE_DELIVERY_WINDOW_MS);
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const page = this.pending;
    if (!page || this.stopped) return;
    if (this.initial.kind === 'terminal') return;
    const delta: NativeConversationDeltaPage = {
      events: this.events,
      cursor: page.cursor,
      ...(page.session !== this.delivered?.session ? { session: page.session } : {}),
      ...(page.commands !== this.delivered?.commands ? { commands: page.commands } : {}),
      ...(page.pendingRequests !== this.delivered?.pendingRequests
        ? { pendingRequests: page.pendingRequests }
        : {}),
      ...(page.scope ? { scope: page.scope } : {}),
      ...(page.metadataOmitted !== this.delivered?.metadataOmitted
        ? { metadataOmitted: page.metadataOmitted ?? null }
        : {}),
    };
    this.delivered = page;
    const update: NativeConversationUpdate = {
      kind: 'delta',
      cursor: {
        ...this.initial.cursor,
        generation: page.session.generation,
        sequence: page.cursor,
      },
      page: delta,
    };
    this.pending = undefined;
    this.events = [];
    this.bytes = 0;
    if (encodedBytes(update) > MAX_FRAME - 1024)
      this.finish({ kind: 'terminal', reason: 'resync-required' });
    else this.deliver(update);
  }

  private finish(update: Extract<NativeConversationUpdate, { kind: 'terminal' }>): void {
    this.terminal = update;
    this.stopListening();
    if (this.active) {
      this.stop();
      this.deliver(update);
    }
  }
}
