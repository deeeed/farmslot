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
/** Events read since the last fold before retention folds a forward read again. */
const FOLD_EVENTS = 1000;
/** Unfolded events a read from the end may hold. Past that, a read from the start holds less. */
const MAX_TAIL_EVENTS = 16_000;
/** What a turn's earlier events still add to: text it continues, its usage, the message it answers. */
const TURN_CONTENT: ReadonlySet<NativeSessionEvent['type']> = new Set([
  'command.accepted',
  'text.delta',
  'thinking.delta',
  'turn.usage',
  'turn.completed',
  'session.closed',
]);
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
  private left = MAX_PAGES;
  private answered = false;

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

  /** The worker window as the newest reply describes it. */
  get scope(): NativeSessionReadResult['scope'] {
    return this.known?.scope;
  }

  /** A read that starts over drains a whole history again; what was learned about it still binds. */
  restart(): this {
    this.left = MAX_PAGES;
    return this;
  }

  /** A page after `after`, or after wherever the host starts the window it was asked for. */
  async read(window: Pick<NativeSessionReadParams, 'after' | 'limit' | 'lastTurns'>) {
    if (this.left-- <= 0)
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
    this.stamp = this.answered
      ? intersectStamps(this.stamp, reply.resourceState)
      : reply.resourceState;
    this.answered = true;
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

const toolKey = (event: NativeSessionEvent): string =>
  [event.generation, event.commandId, event.nativeId].join('\0');

/** A checklist or proposal is one card for its whole turn, wherever it is updated. */
const planTurn = (event: NativeSessionEvent): string =>
  [event.generation, event.commandId ?? event.turnId].join('\0');

/**
 * Retention between the pages of a forward read. What can still be updated, a running tool or the
 * open turn's plan, is kept even when its card aged out: else the update would be a new card.
 */
function foldEvents(events: NativeSessionEvent[]): NativeSessionEvent[] {
  const tools = new Map<string, NativeSessionEvent>();
  const plans = new Map<string, NativeSessionEvent[]>();
  for (const event of events) {
    if (event.type === 'tool.started' && event.nativeId) tools.set(toolKey(event), event);
    else if (event.type === 'tool.completed') tools.delete(toolKey(event));
    else if (event.type === 'turn.completed') plans.delete(planTurn(event));
    else if (event.type === 'plan.updated' && event.plan) {
      const known = plans.get(planTurn(event)) ?? [];
      if (known.every((item) => item.plan?.kind !== event.plan?.kind))
        plans.set(planTurn(event), [...known, event]);
    }
  }
  const kept = retainNativeMessages(events);
  const shown = new Set(kept.map((event) => event.sequence));
  const updatable = [...tools.values(), ...[...plans.values()].flat()];
  return [...updatable.filter((event) => !shown.has(event.sequence)), ...kept];
}

/** Whether something retained from `oldest` on began before the first event held. */
function beganEarlier(events: NativeSessionEvent[], oldest: number): boolean {
  const begun = new Set<string | undefined>();
  const tools = new Set<string>();
  for (const event of events) {
    const { type, commandId, generation, sequence } = event;
    if (type === 'command.submitted') begun.add(commandId);
    else if (type === 'session.started') begun.add(generation);
    else if (type === 'turn.started') begun.add(event.turnId);
    if (type === 'tool.started' && event.nativeId) tools.add(toolKey(event));
    if (sequence < oldest) continue;
    const command = commandId !== undefined && begun.has(commandId);
    if (command || begun.has(generation)) continue;
    // A background tool can finish turns after it started; its card belongs where it started.
    if (type === 'tool.completed') {
      if (event.nativeId && !tools.has(toolKey(event))) return true;
    } else if (type === 'plan.updated') {
      if (commandId !== undefined || !begun.has(event.turnId)) return true;
    } else if (commandId !== undefined && TURN_CONTENT.has(type)) return true;
  }
  return false;
}

/**
 * Whether older events could still change what is retained of `events`: too few messages, or
 * something retained belongs to a turn, a command or a tool whose start is not here yet.
 */
function needsOlder(events: NativeSessionEvent[]): boolean {
  const boundary = events.find((event) => TURN_BOUNDARIES.has(event.type))?.sequence ?? Infinity;
  const timeline = nativeTimeline(events, { includeThinking: true });
  let messages = 0;
  for (let index = timeline.length - 1; index >= 0; index--) {
    const { kind, event } = timeline[index]!;
    if (kind !== 'user' && kind !== 'assistant') continue;
    if (++messages === NATIVE_HISTORY_MESSAGES)
      return event.sequence <= boundary || beganEarlier(events, event.sequence);
  }
  return true;
}

interface HistoryRead {
  page: NativeSessionReadResult;
  events: NativeSessionEvent[];
}

/** Every page after `after`, folded on the way so a long history is never held whole. */
async function readForward(
  pages: HistoryPages,
  held: NativeSessionEvent[],
  after: number | undefined,
): Promise<HistoryRead> {
  let events = held;
  let unfolded = 0;
  for (let cursor = after; ; ) {
    const next = await pages.read({ after: cursor, limit: PAGE_EVENTS });
    events = [...events, ...next.events];
    unfolded += next.events.length;
    if (!next.page.hasMore) return { page: next.page, events };
    if (unfolded > FOLD_EVENTS) {
      events = foldEvents(events);
      unfolded = 0;
    }
    cursor = next.page.cursor;
  }
}

/** The events after `from` up to `to`. The host also cuts pages by size, so it can take several. */
async function readRange(
  pages: HistoryPages,
  from: number,
  to: number,
): Promise<NativeSessionEvent[]> {
  const events: NativeSessionEvent[] = [];
  for (let after = from; after < to; ) {
    const next = await pages.read({ after, limit: Math.min(OLDER_PAGE_EVENTS, to - after) });
    if (next.page.cursor === after) throw new Error('Native history has a gap.');
    events.push(...next.events);
    after = next.page.cursor;
  }
  return events;
}

/**
 * The latest turn, then older pages only until what is retained is complete. Each step back
 * doubles what is held, so judging it costs no more than a few passes over the events read.
 * Undefined when that would hold too much: the history is then better read from its start.
 */
async function readTail(pages: HistoryPages, worker: boolean): Promise<HistoryRead | undefined> {
  const latest = await readLatest(pages, worker);
  let { page, after: start, events } = latest;
  const floor = page.scope?.startAfter ?? 0;
  for (;;) {
    while (page.hasMore) {
      if (start <= floor) return readForward(pages, events, page.cursor);
      if (events.length + PAGE_EVENTS > MAX_TAIL_EVENTS) return undefined;
      const next = await pages.read({ after: page.cursor, limit: PAGE_EVENTS });
      page = next.page;
      events.push(...next.events);
    }
    while (start > floor && needsOlder(events)) {
      const room = MAX_TAIL_EVENTS - events.length;
      if (room < OLDER_PAGE_EVENTS) return undefined;
      const step = Math.min(room, Math.max(OLDER_PAGE_EVENTS, events.length));
      const from = Math.max(floor, start - step);
      events = [...(await readRange(pages, from, start)), ...events];
      start = from;
    }
    // The worker's window can grow or be released while older pages are read.
    const { scope } = pages;
    if (scope?.endAt === page.scope?.endAt && scope?.released === page.scope?.released)
      return { page, events };
    const next = await pages.read({ after: page.cursor, limit: PAGE_EVENTS });
    page = next.page;
    events.push(...next.events);
  }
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
  const { page, events } = held
    ? await readForward(pages, held.events, held.cursor)
    : ((await readTail(pages, Boolean(target.worker))) ??
      (await readForward(pages.restart(), [], pages.scope?.startAfter ?? 0)));
  return {
    data: {
      ...page,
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
