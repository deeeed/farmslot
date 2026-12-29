/**
 * The lean form of a conversation delta, for viewers across a network. A plain delta repeats the
 * same four ids on every event and resends every receipt when one changes. The gateway writes this
 * form only for a client that asked for it, and the client reads it back to the plain update.
 */
import type { NativeCommandReceipt } from './native-command-receipt.js';
import type {
  NativeConversationDeltaPage,
  NativeConversationUpdate,
  NativeSessionEvent,
} from './native-session.js';

type PlainDelta = Extract<NativeConversationUpdate, { kind: 'delta' }>;

/** An event without the ids its envelope carries. */
export type NativeLeanConversationEvent = Omit<
  NativeSessionEvent,
  'sessionId' | 'generation' | 'commandId' | 'turnId'
> & {
  /** Absent: the cursor's. */
  sessionId?: string;
  /** Absent: the cursor's. */
  generation?: string;
  /** Absent: the envelope's. Null: this event has none. */
  commandId?: string | null;
  /** Absent: the envelope's. Null: this event has none. */
  turnId?: string | null;
};
export interface NativeCommandReceiptChanges {
  /** Replaces the receipt of the same command in place, or adds it at the end. */
  changed: NativeCommandReceipt[];
  /** Commands whose receipts left the window. */
  removed?: string[];
}
export interface NativeConversationLeanDelta {
  kind: 'lean-delta';
  /** `sessionId` and `generation` are those of every event that names no other. */
  cursor: PlainDelta['cursor'];
  commandId?: string;
  turnId?: string;
  page: Omit<NativeConversationDeltaPage, 'events'> & {
    events: NativeLeanConversationEvent[];
    /** Instead of `commands`: what changed since the last frame of this subscription. */
    receipts?: NativeCommandReceiptChanges;
  };
}
/** What a subscription's frames may hold; only a client that asked gets the lean form. */
export type NativeConversationWireUpdate = NativeConversationUpdate | NativeConversationLeanDelta;
export type NativeConversationWirePayload = NativeConversationWireUpdate & {
  subscriptionId: string;
};

function applyReceipts(
  held: readonly NativeCommandReceipt[],
  { changed, removed }: NativeCommandReceiptChanges,
): NativeCommandReceipt[] {
  const gone = new Set(removed);
  const updates = new Map(changed.map((receipt) => [receipt.commandId, receipt]));
  const kept = held
    .filter(({ commandId }) => !gone.has(commandId))
    .map((receipt) => {
      const update = updates.get(receipt.commandId);
      updates.delete(receipt.commandId);
      return update ?? receipt;
    });
  return [...kept, ...updates.values()];
}

/** Undefined when the changes would not rebuild `next` in its order, or would not be smaller. */
function receiptChanges(
  held: readonly NativeCommandReceipt[],
  next: readonly NativeCommandReceipt[],
): NativeCommandReceiptChanges | undefined {
  const before = new Map(held.map((receipt) => [receipt.commandId, receipt]));
  const after = new Set(next.map(({ commandId }) => commandId));
  if (before.size !== held.length || after.size !== next.length) return undefined;
  const changed = next.filter((receipt) => {
    const previous = before.get(receipt.commandId);
    return previous !== receipt && JSON.stringify(previous) !== JSON.stringify(receipt);
  });
  const removed = [...before.keys()].filter((commandId) => !after.has(commandId));
  const changes = { changed, ...(removed.length ? { removed } : {}) };
  if (JSON.stringify(changes).length >= JSON.stringify(next).length) return undefined;
  const rebuilt = applyReceipts(held, changes);
  const same =
    rebuilt.length === next.length &&
    rebuilt.every(({ commandId }, index) => commandId === next[index]!.commandId);
  return same ? changes : undefined;
}

/** The receipts a frame leaves its reader with; undefined when it says nothing about them. */
function receiptsOf(update: NativeConversationUpdate): NativeCommandReceipt[] | undefined {
  if (update.kind === 'terminal') return undefined;
  return update.kind === 'reset' ? update.snapshot.commands : update.page.commands;
}

/** Writes the frames of one subscription. Every frame must pass through it, in order. */
export class NativeConversationLeanWriter {
  private receipts: NativeCommandReceipt[] = [];

  write(update: NativeConversationUpdate): NativeConversationWireUpdate {
    const held = this.receipts;
    this.receipts = receiptsOf(update) ?? held;
    if (update.kind !== 'delta') return update;
    const { cursor } = update;
    const { events, commands, ...page } = update.page;
    const shared = {
      commandId: events.find((event) => event.commandId)?.commandId,
      turnId: events.find((event) => event.turnId)?.turnId,
    };
    const own = (key: 'commandId' | 'turnId', event: NativeSessionEvent) =>
      event[key] === shared[key] ? {} : { [key]: event[key] ?? null };
    const receipts = commands && receiptChanges(held, commands);
    return {
      kind: 'lean-delta',
      cursor,
      ...(shared.commandId ? { commandId: shared.commandId } : {}),
      ...(shared.turnId ? { turnId: shared.turnId } : {}),
      page: {
        ...page,
        events: events.map((event) => {
          const { sessionId, generation, commandId: _command, turnId: _turn, ...rest } = event;
          return {
            ...rest,
            ...(sessionId === cursor.sessionId ? {} : { sessionId }),
            ...(generation === cursor.generation ? {} : { generation }),
            ...own('commandId', event),
            ...own('turnId', event),
          };
        }),
        ...(receipts ? { receipts } : commands ? { commands } : {}),
      },
    };
  }
}

/** Reads the frames of one subscription, its first reply included, back to plain updates. */
export class NativeConversationLeanReader {
  private receipts: NativeCommandReceipt[] = [];

  read(frame: NativeConversationWireUpdate): NativeConversationUpdate {
    const update = frame.kind === 'lean-delta' ? this.expand(frame) : frame;
    this.receipts = receiptsOf(update) ?? this.receipts;
    return update;
  }

  private expand(frame: NativeConversationLeanDelta): PlainDelta {
    const { cursor } = frame;
    const { events, receipts, ...page } = frame.page;
    return {
      kind: 'delta',
      cursor,
      page: {
        ...page,
        events: events.map(({ commandId, turnId, ...event }) => {
          const command = commandId === undefined ? frame.commandId : commandId;
          const turn = turnId === undefined ? frame.turnId : turnId;
          return {
            sessionId: cursor.sessionId,
            generation: cursor.generation,
            ...event,
            ...(command ? { commandId: command } : {}),
            ...(turn ? { turnId: turn } : {}),
          };
        }),
        ...(receipts ? { commands: applyReceipts(this.receipts, receipts) } : {}),
      },
    };
  }
}
