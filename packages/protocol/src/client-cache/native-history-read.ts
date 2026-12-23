import type {
  NativeSessionEvent,
  NativeSessionReadParams,
  NativeSessionReadResult,
  NativeSessionTargetParams,
} from '../rpc/native-session.js';

import type { ResourceReadStamp } from './keys.js';
import {
  NATIVE_HISTORY_MESSAGES,
  type NativeHistorySnapshot,
  nativeTimeline,
  retainNativeMessages,
  sameNativeHistoryIdentity,
} from './native-history.js';
import type { ResourceReadResult } from './types.js';

/** Bumped when retention keeps more: a snapshot saved by an older reader is read again, once. */
const NATIVE_HISTORY_PROJECTION = 5;
const PAGE_EVENTS = 200;
/** Older pages are read whole, so they use the largest page a host serves. */
const OLDER_PAGE_EVENTS = 500;
const MAX_PAGES = 1000;
/** Events held before retention folds them; one page of history is never folded twice. */
const FOLD_EVENTS = 1000;
const TURN_BOUNDARIES: ReadonlySet<NativeSessionEvent['type']> = new Set([
  'turn.started',
  'turn.completed',
  'session.started',
  'session.closed',
]);

export interface NativeHistoryReader {
  (
    params: NativeSessionReadParams,
    signal: AbortSignal,
  ): Promise<ResourceReadResult<NativeSessionReadResult>>;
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

function assertHistoryNotAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  // Mobile signals support aborted but can lack the newer method and reason.
  if (signal.reason !== undefined) throw signal.reason;
  throw Object.assign(new Error('Native history read aborted.'), { name: 'AbortError' });
}

const notFound = (message: string) => Object.assign(new Error(message), { code: 'NOT_FOUND' });

function assertPageTarget(target: NativeSessionTargetParams, page: NativeSessionReadResult): void {
  if (
    page.session.id !== target.sessionId ||
    page.session.executionNodeId !== (target.executionNodeId ?? 'local')
  )
    throw notFound('Native history returned another session or node.');
  if (
    target.worker &&
    (page.scope?.leaseId !== target.worker.leaseId ||
      page.session.workerLeaseId !== target.worker.leaseId ||
      page.session.generation !== target.worker.generation)
  )
    throw notFound('Native worker history binding changed.');
}

function assertSameHistory(known: NativeSessionReadResult, page: NativeSessionReadResult): void {
  if (!sameNativeHistoryIdentity(known, page))
    throw notFound('Native session identity changed. Reopen it explicitly.');
  if (
    known.scope &&
    page.scope &&
    (known.scope.startAfter !== page.scope.startAfter ||
      page.scope.endAt < known.scope.endAt ||
      (known.scope.released && (!page.scope.released || page.scope.endAt !== known.scope.endAt)))
  )
    throw notFound('Native task history boundaries changed.');
}

/** The page's events after `after`, which must continue it without a gap up to its cursor. */
function eventsAfter(
  target: NativeSessionTargetParams,
  page: NativeSessionReadResult,
  after: number,
): NativeSessionEvent[] {
  let next = after;
  const fresh: NativeSessionEvent[] = [];
  for (const event of page.events) {
    if (event.sessionId !== target.sessionId)
      throw new Error('Native event belongs to another session.');
    if (event.sequence <= next) continue;
    if (event.sequence !== next + 1) throw new Error('Native history has a gap.');
    next = event.sequence;
    fresh.push(event);
  }
  if (page.cursor !== next || (page.hasMore && next === after))
    throw new Error('Native history cursor did not advance consistently.');
  return fresh;
}

/** One read's pages: each is checked against the ones before it and counted. */
class HistoryPages {
  stamp?: ResourceReadStamp;
  readCount: number;
  afters: number[];
  private pages = 0;

  constructor(
    private readonly target: NativeSessionTargetParams,
    private known: NativeSessionReadResult | undefined,
    private readonly request: NativeHistoryReader,
    private readonly signal: AbortSignal,
  ) {
    const read = (known as NativeHistorySnapshot | undefined)?.historyRead;
    this.readCount = read?.pageReadCount ?? 0;
    this.afters = read?.pageAfters ?? [];
  }

  /** A page after `after`, or after wherever the host starts the window it was asked for. */
  async read(window: Pick<NativeSessionReadParams, 'after' | 'limit' | 'lastTurns'>) {
    if (this.pages >= MAX_PAGES)
      throw new Error('Native history exceeded the bounded page drain. Retry the read explicitly.');
    assertHistoryNotAborted(this.signal);
    const reply = await this.request({ ...this.target, ...window }, this.signal);
    assertHistoryNotAborted(this.signal);
    const page = reply.data;
    assertPageTarget(this.target, page);
    if (this.known) assertSameHistory(this.known, page);
    this.known = page;
    const after =
      window.after ??
      page.scope?.startAfter ??
      (page.events[0] ? page.events[0].sequence - 1 : page.cursor);
    const events = eventsAfter(this.target, page, after);
    this.stamp = this.pages
      ? intersectStamps(this.stamp, reply.resourceState)
      : reply.resourceState;
    this.pages++;
    this.readCount++;
    this.afters = [...this.afters.slice(-19), after];
    return { page, after, events };
  }
}

type HistoryPage = Awaited<ReturnType<HistoryPages['read']>>;

/**
 * The first page of a history nothing is held of: the last turn of a standalone session, or the
 * end of a worker's window. A host that cannot start there answers from the beginning.
 */
async function readLatest(pages: HistoryPages, worker: boolean): Promise<HistoryPage> {
  if (!worker) return pages.read({ lastTurns: 1 });
  // Only a reply tells where a worker's window ends.
  const probe = await pages.read({ limit: 1 });
  const scope = probe.page.scope;
  if (!probe.page.hasMore || !scope) return probe;
  return pages.read({
    after: Math.max(scope.startAfter, scope.endAt - PAGE_EVENTS),
    limit: PAGE_EVENTS,
  });
}

/** The first turn or session boundary among `events`, or Infinity. */
const firstBoundary = (events: NativeSessionEvent[]): number =>
  events.find((event) => TURN_BOUNDARIES.has(event.type))?.sequence ?? Infinity;

/**
 * Whether older events could still change what is retained of `events`: too few messages, or the
 * oldest one kept belongs to a turn whose start (its working time and usage) is not here yet.
 */
function needsOlder(events: NativeSessionEvent[], boundary: number): boolean {
  const timeline = nativeTimeline(events, { includeThinking: true });
  let messages = 0;
  for (let index = timeline.length - 1; index >= 0; index--) {
    const { kind, event } = timeline[index]!;
    if (kind !== 'user' && kind !== 'assistant') continue;
    if (++messages === NATIVE_HISTORY_MESSAGES) return event.sequence <= boundary;
  }
  return true;
}

/** Called inside the existing cache's single in-flight read and authority/store fences.
 * Cursor drains remain read-only. Neither receipts nor pending intents are dispatched here.
 *
 * A held history continues from its cursor. Otherwise the latest turn is read first, then older
 * pages, backwards, only until the retained messages are complete.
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
  const held = replay ? undefined : previous;
  const pages = new HistoryPages(target, previous, request, signal);
  let latest = held
    ? await pages.read({ after: held.cursor, limit: PAGE_EVENTS })
    : await readLatest(pages, Boolean(target.worker));
  let start = latest.after;
  let events = [...(held?.events ?? []), ...latest.events];
  let boundary = firstBoundary(latest.events);
  while (latest.page.hasMore) {
    latest = await pages.read({ after: latest.page.cursor, limit: PAGE_EVENTS });
    boundary = Math.min(boundary, firstBoundary(latest.events));
    events.push(...latest.events);
    if (events.length > FOLD_EVENTS) events = retainNativeMessages(events);
  }
  const scopeStart = latest.page.scope?.startAfter ?? 0;
  while (!held && start > scopeStart && needsOlder(events, boundary)) {
    const from = Math.max(scopeStart, start - OLDER_PAGE_EVENTS);
    const older: NativeSessionEvent[] = [];
    // The host also cuts pages by size, so one range can take several.
    for (let after = from; after < start; ) {
      const page = await pages.read({ after, limit: start - after });
      if (page.page.cursor === after) throw new Error('Native history has a gap.');
      older.push(...page.events);
      after = page.page.cursor;
    }
    boundary = Math.min(boundary, firstBoundary(older));
    events = [...older, ...events];
    start = from;
  }
  return {
    data: {
      ...latest.page,
      events: retainNativeMessages(events),
      historyRead: {
        pageReadCount: pages.readCount,
        pageAfters: pages.afters,
        projection: NATIVE_HISTORY_PROJECTION,
      },
    },
    resourceState: pages.stamp,
  };
}
