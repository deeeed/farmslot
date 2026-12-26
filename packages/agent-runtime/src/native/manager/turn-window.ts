import {
  buildOpeningPromptFromEvent,
  type NativeCommandReceipt,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionOpeningPrompt,
} from '@farmslot/protocol';

import { toPassiveCommandReceipt, toPublicCommandReceipt } from './command-receipts.js';
import {
  eventCount,
  eventPage,
  eventsBetween,
  forEachEvent,
  journalWindow,
} from './event-window.js';
import { isActivelyQueuedForGeneration } from './queued-controls.js';
import type { SessionRecord } from './types.js';

export const dormantWindows = new WeakMap<SessionRecord, SavedWindow>();

function isTurnEvent(type: NativeSessionEvent['type']) {
  return (
    type.startsWith('turn.') ||
    type.startsWith('command.') ||
    type.startsWith('tool.') ||
    type === 'text.delta' ||
    type === 'thinking.delta' ||
    type === 'error'
  );
}

/** A `TurnIndex` as saved to resume it at a later event. */
export interface SavedTurnIndex {
  length: number;
  openingPrompt?: NativeSessionOpeningPrompt;
  starts: number[];
  pending: NativeSessionEvent[];
  active: boolean;
  late: TurnIndex['late'];
  seen: string[];
  turns: string[];
  unresolved: string[];
}

export class TurnIndex {
  length = 0;
  openingPrompt?: NativeSessionOpeningPrompt;
  readonly starts: number[] = [];
  readonly pending = new Map<string, NativeSessionEvent>();
  private active = false;
  readonly late: { submission: NativeSessionEvent; accepted: number }[] = [];
  private readonly seen = new Set<string>();
  private readonly turns = new Set<string>();

  // An old journal may mark a submission as steered only in a later receipt.
  private readonly unresolved = new Set<string>();

  save(): SavedTurnIndex {
    return {
      length: this.length,
      openingPrompt: this.openingPrompt,
      starts: this.starts,
      pending: [...this.pending.values()],
      active: this.active,
      late: this.late,
      seen: [...this.seen],
      turns: [...this.turns],
      unresolved: [...this.unresolved],
    };
  }

  static restore(saved: SavedTurnIndex): TurnIndex {
    const index = new TurnIndex();
    index.length = saved.length;
    index.openingPrompt = saved.openingPrompt;
    for (const start of saved.starts) index.starts.push(start);
    // Only a submission with a command waits here, under that command's ID.
    for (const event of saved.pending) index.pending.set(event.commandId!, event);
    index.active = saved.active;
    for (const late of saved.late) index.late.push(late);
    for (const id of saved.seen) index.seen.add(id);
    for (const id of saved.turns) index.turns.add(id);
    for (const id of saved.unresolved) index.unresolved.add(id);
    return index;
  }

  needsReplay(commands: SessionRecord['commands']) {
    for (const id of this.unresolved) if (commands.get(id)?.steered) return true;
    return false;
  }

  private isSteer(event: NativeSessionEvent, id: string, commands: SessionRecord['commands']) {
    if (event.data?.directSteer === true) return true;
    if (!this.active) return false;
    if (commands.get(id)?.steered) return true;
    this.unresolved.add(id);
    return false;
  }

  add(event: NativeSessionEvent, commands: SessionRecord['commands']) {
    this.length++;
    this.openingPrompt ??= buildOpeningPromptFromEvent(event);
    const { type, commandId, sequence } = event;
    if (type === 'command.submitted' && commandId && this.isSteer(event, commandId, commands)) {
      // A prior submission can cross the window boundary without its active turn.
      this.pending.set(
        commandId,
        event.data?.directSteer
          ? event
          : {
              ...event,
              data: { ...event.data, directSteer: true },
            },
      );
      return;
    }
    if (!isTurnEvent(type)) return;
    const turn = event.turnId;
    let known =
      (turn && this.turns.has(turn)) || (commandId ? this.seen.has(commandId) : this.active);
    if (commandId && (type === 'command.accepted' || type === 'error')) {
      const submission = this.pending.get(commandId);
      this.pending.delete(commandId);
      if (submission) {
        if (type === 'command.accepted' && !turn && !event.data?.startsOwnTurn && this.active)
          known = true;
        if (!known || submission.sequence < (this.starts.at(-1) ?? 0))
          this.late.push({ submission, accepted: sequence });
      }
    }
    if (turn) this.turns.add(turn);
    if (commandId) this.seen.add(commandId);
    if (!known) {
      this.starts.push(sequence);
      this.active = true;
    }
    if (type === 'turn.completed') this.active = false;
  }
}

const indexes = new WeakMap<NativeSessionEvent[], TurnIndex>();

/** Hand over the index of a replay's events, so the first turn read needs no scan of its own. */
export function keepTurnIndex(events: NativeSessionEvent[], index: TurnIndex): void {
  indexes.set(events, index);
}

type IndexedRecord = Pick<SessionRecord, 'events' | 'eventWindow' | 'commands'>;

// Indexes each event once as it arrives; earlier ones no longer retained are read from the journal.
function eventIndex(record: IndexedRecord) {
  const { events, commands } = record;
  let index = indexes.get(events);
  if (!index || index.needsReplay(commands)) {
    index = new TurnIndex();
    indexes.set(events, index);
  }
  const indexed = index;
  forEachEvent(record, indexed.length, eventCount(record), (event) => indexed.add(event, commands));
  return index;
}

type ReceiptSource = Pick<SessionRecord, 'info' | 'commands'>;

function windowReceipts(record: ReceiptSource) {
  const active = [...record.commands.queuedValues()].filter((c) =>
    isActivelyQueuedForGeneration(record, c),
  );
  const recent = Array.from(record.commands.recentValues(), (command) =>
    isActivelyQueuedForGeneration(record, command)
      ? toPublicCommandReceipt(command)
      : toPassiveCommandReceipt(command),
  );
  const ids = new Set(recent.map((c) => c.commandId));
  const commands = [
    ...active.filter((c) => !ids.has(c.commandId)).map(toPublicCommandReceipt),
    ...recent,
  ];
  return { commands, queuedCount: active.length };
}

/** 3 adds `openingPrompt`, and analytics that include the generations before a resume. */
export const SAVED_WINDOW_VERSION = 3;

export interface SavedWindow {
  version: typeof SAVED_WINDOW_VERSION;
  starts: number[];
  length: number;
  first?: NativeSessionEvent;
  /** The session's first prompt; absent when no event has one. */
  openingPrompt?: NativeSessionOpeningPrompt;
  pending: NativeSessionEvent[];
  late: TurnIndex['late'];
  commands: NativeCommandReceipt[];
  queuedCount: number;
  analytics?: NativeSessionAnalyticsAccumulator;
}

export function savedWindow(
  record: ReceiptSource & Pick<SessionRecord, 'analytics' | 'events' | 'eventWindow'>,
  index = eventIndex(record),
): SavedWindow {
  return {
    version: SAVED_WINDOW_VERSION,
    ...windowReceipts(record),
    starts: index.starts,
    length: index.length,
    first: record.eventWindow?.before ? eventsBetween(record, 0, 1)[0] : record.events[0],
    openingPrompt: index.openingPrompt,
    pending: [...index.pending.values()],
    late: index.late,
    analytics: record.analytics,
  };
}

// Use absolute cursors for subsequent pages so new turns cannot shift an in-progress read.
export function turnPage(
  record: SessionRecord,
  file: string | undefined,
  after: number,
  last: number,
) {
  const window = dormantWindows.get(record) ?? savedWindow(record);
  const { length, starts, commands, queuedCount, analytics } = window;
  if (!Number.isSafeInteger(after) || after < 0 || after > length)
    throw new Error('Invalid native event cursor');
  // The gateway's ownership check requests the first event before any standalone read.
  const metadata = { queuedCount, analytics };
  if (!last)
    return {
      ...metadata,
      events: window.first ? [window.first] : [],
      commands: commands.slice(-100),
      cursor: Math.min(1, length),
      hasMore: length > 1,
    };
  const start = after || (starts.at(-last) ?? starts[0] ?? 1) - 1;
  // A live session's earlier turns can be older than its retained events.
  // One bounded page (500 events, 2 MiB), from memory or the journal; a dormant session's always
  // from its journal.
  const source = file ? { events: [], eventWindow: journalWindow(file, length) } : record;
  const events = eventPage(source, start, length, 500);
  const prior = after ? [] : window.pending.filter((event) => event.sequence <= start);
  if (!after)
    for (const { submission, accepted } of window.late) {
      if (submission.sequence <= start && accepted > start) prior.push(submission);
    }
  const cursor = events.at(-1)?.sequence ?? start;
  return {
    events,
    commands,
    ...metadata,
    totalTurns: starts.length,
    ...(prior.length ? { priorSubmissions: prior } : {}),
    cursor,
    hasMore: cursor < length,
  };
}

/**
 * A page of at most `limit` events after `after` of a dormant session, read from
 * its journal through the seek index without replaying the session.
 */
export function dormantEventPage(
  record: SessionRecord,
  file: string,
  after: number,
  limit: number,
) {
  const window = dormantWindows.get(record);
  // `ensureWindow` installs it before any dormant read.
  if (!window) throw new Error('Native session journal changed since its summary');
  const { length, commands, queuedCount, analytics } = window;
  if (!Number.isSafeInteger(after) || after < 0 || after > length)
    throw new Error('Invalid native event cursor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error('Invalid native event limit');
  const eventWindow = journalWindow(file, length);
  const events = eventPage({ events: [], eventWindow }, after, length, limit);
  return {
    events,
    commands,
    queuedCount,
    analytics,
    eventWindow,
    cursor: after + events.length,
    hasMore: after + events.length < length,
  };
}
