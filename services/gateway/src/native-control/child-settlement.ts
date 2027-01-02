// Tells a parent session when a child's turn ended and the child did not report itself, unless its
// work simply goes on (child-rollup.ts); such a child is told about once it stalls. The turn being
// followed, the turn already settled and the unsent messages are kept in the child's links record,
// so a gateway restart neither loses a message nor sends one twice. Turns that queued input runs
// back to back count as one: the parent hears once the child stops.
import { createHash } from 'node:crypto';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import type {
  NativeSessionInfo,
  NativeSessionObservableWork,
  NativeSessionReadResult,
  NativeSessionSummary,
} from '@farmslot/protocol';

import { CHILD_STALL_MS, QUIET_READS_MS, turnRollup } from './child-rollup.js';
import { type ChildSession, childSessionMessage } from './child-session-message.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';
import { visibleSessionPrs } from './session-prs.js';

/** What the gateway keeps about a child's turns. A turn is named by when it started. */
export interface ChildSettlement {
  /** The running turn, or the one that ended while nobody looked. */
  openTurn?: string;
  /** The last turn handled: told to the parent, reported by the child, or not worth telling. */
  settledTurn?: string;
  /** The child's own messages to its parent since the last settled turn. */
  reports?: ChildReport[];
  /** Input on its way to the child, and the turn known before it, until a later turn is seen. */
  input?: {
    at: string;
    after?: string;
    /** Part of it is the parent's own message: the end of its turn is the answer. */
    asked?: true;
  };
  /** The turns since the last settled one have the parent's own message. */
  asked?: true;
  /** The block and the finished unit that were news at the last settled turn. */
  told?: readonly string[];
  /** The child is idle and its parent was not told: since when its turn is over. */
  quiet?: { since: string; reads: number };
  /** Written before they are sent, oldest first, each removed once the parent's host has it. */
  wakes?: SettlementWake[];
}

/** Saved before it is sent. */
export interface ChildReport {
  commandId: string;
  /** The turn it was sent in, or `UNREAD_TURN` when the child's host did not say. */
  turn: string;
  /** Kept until the parent's host confirms the message, to send it again if it never does. */
  text?: string;
}
export const UNREAD_TURN = 'unread';

interface SettlementWake {
  commandId: string;
  text: string;
  at: string;
}

type ChildOutcome = 'idle' | 'failed' | 'closed';
type ChildNews = ChildOutcome | 'stalled';
type SeenTurn = Pick<ChildSettlement, 'openTurn' | 'input' | 'asked' | 'reports' | 'quiet'> & {
  settledTurn: string;
  wakes: SettlementWake[];
};
type SettledChild = ChildSession &
  Pick<NativeSessionSummary, 'state' | 'error'> & {
    lastTurnText?: string;
    lastTurnFailed?: true;
    observableWork?: NativeSessionObservableWork;
  };

export interface SettlementPorts {
  getRecords: () => readonly SessionLinksRecord[];
  getRecord: (ref: SessionRef) => SessionLinksRecord | undefined;
  putRecord: (record: SessionLinksRecord) => void;
  /** Extra facts for a child that leads a run's work, such as who spoke to it last. */
  notes?: (record: SessionLinksRecord) => string[];
  readSession: (
    owner: string,
    node: string,
    sessionId: string,
  ) => Promise<Pick<NativeSessionReadResult, 'session'>>;
  /** Whether a gateway watch will wake this session. */
  hasActiveWatch?: (ref: SessionRef, owner: string) => boolean;
  sendToSession: (
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ) => Promise<unknown>;
  now?: () => number;
}

export type SessionTurns = Pick<NativeSessionInfo, 'turnStartedAt' | 'lastTurnStartedAt'>;

const GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);
const LIVE_PARENT = new Set(['idle', 'running', 'waiting']);
const ENDED_PARENT = new Set(['closed', 'closing', 'failed']);
const ERROR_MAX = 180;
const PRS_MAX = 3;
/** A parent out of reach for this long no longer needs to hear about an old turn. */
const WAKE_TTL_MS = 24 * 60 * 60_000;
const WAKES_MAX = 20;
/** Input its host has taken starts a turn, or shows as queued, well within this. */
const INPUT_TTL_MS = 2 * 60_000;

const NOTHING_OPEN = {
  ...{ openTurn: undefined, input: undefined, asked: undefined },
  ...{ reports: undefined, quiet: undefined },
};

const groupKey = (node: string, owner: string) => `${node}\u0000${owner}`;

function isGone(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    GONE_CODES.has(error.code),
  );
}

/** One id per child turn, so a repeated send is the same command to the parent's host. */
export function settlementCommandId({ executionNodeId, sessionId }: SessionRef, turn: string) {
  const identity = `${executionNodeId}\u0000${sessionId}\u0000${turn}`;
  return `child-settled-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
}

function workProgress(work: NativeSessionObservableWork | undefined): string | undefined {
  if (!work) return undefined;
  const count = work.total === undefined ? '' : `${work.done ?? 0}/${work.total} `;
  const step = work.currentStep ? `, at "${work.currentStep}"` : '';
  const { ended } = work;
  const before = ended ? `. Last finished: "${ended.title}" (${ended.state})` : '';
  return `Work: ${count}${work.state}${step}${before}`;
}

const VERDICT: Readonly<Record<ChildNews, string>> = {
  idle: 'finished its turn without reporting to you',
  failed: 'failed during its turn',
  closed: 'was closed during its turn',
  stalled: `has been idle for ${CHILD_STALL_MS / 60_000} minutes with its work still running, and no watch will wake it`,
};

export function formatSettlementMessage(
  child: SettledChild,
  outcome: ChildNews,
  prUrls: readonly string[] = [],
  notes: readonly string[] = [],
): string {
  const error = child.error?.replace(/\s+/gu, ' ').trim().slice(0, ERROR_MAX);
  const body = [
    notes.length && outcome === 'idle' ? 'finished its turn' : VERDICT[outcome],
    ...notes,
    outcome === 'failed' && error ? `Error: ${error}` : undefined,
    child.lastTurnText ? `Last message: "${child.lastTurnText}"` : undefined,
    workProgress(child.observableWork),
    prUrls.length ? `PRs: ${prUrls.slice(0, PRS_MAX).join(' ')}` : undefined,
  ];
  return childSessionMessage(child, outcome, body.filter(Boolean).join('. '));
}

/** Once `turn` runs or has run: input that came after the turn before it started it. */
function seenTurn({ asked, input }: ChildSettlement = {}, turn: string) {
  const waits = input?.asked && input.after === turn;
  return {
    openTurn: turn,
    quiet: undefined,
    input: waits ? input : undefined,
    asked: asked ?? (waits ? undefined : input?.asked),
  };
}

/** Whether the end of a turn, or of a report nobody confirmed, is still to be read. */
function hasOpenTurn(record: SessionLinksRecord | undefined): boolean {
  const { openTurn, input, reports } = record?.settlement ?? {};
  return Boolean(openTurn || input || reports?.some(({ text }) => text));
}

/** Whether there is a turn to follow, a silent child to keep an eye on or a message to send. */
const isOpen = (record: SessionLinksRecord | undefined): boolean =>
  hasOpenTurn(record) || Boolean(record?.settlement?.quiet || record?.settlement?.wakes?.length);

/** Whether the gateway speaks to this session's parent when its turn ends. */
export function notifiesParent(record: SessionLinksRecord | undefined): boolean {
  const { hierarchy, sessionId } = record ?? {};
  return Boolean(
    hierarchy?.parentSessionId &&
    hierarchy.parentSessionId !== sessionId &&
    hierarchy.parentNotify !== false,
  );
}

/**
 * Follows the running turns of linked children. It is told which sessions of a host run, by the
 * sweep that already reads them, and reads a child only once its turn is over.
 */
export class ChildSettlementTracker {
  private readonly followed = new Map<string, Set<string>>();

  constructor(private readonly ports: SettlementPorts) {}

  /** Picks up the turns and messages an earlier gateway process left open. */
  restore(): void {
    this.followed.clear();
    for (const record of this.ports.getRecords()) if (isOpen(record)) this.follow(record);
  }

  /**
   * Called before input goes to this child: its turn may end between two sweeps, or while the
   * gateway is down. The turn before it is settled first, or it would pass for one with the next.
   * `launched` is the host's answer to a launch: what it names, or nothing for a new child, is the
   * turn before the one to tell. Of any other child not seen before, a read finds that turn.
   * `asked`: the input is the parent's own message. The returned function takes that back, for a
   * message its host refused.
   */
  async noteInput(
    ref: SessionRef,
    { launched, asked }: { launched?: SessionTurns; asked?: boolean } = {},
  ): Promise<() => void> {
    const record = this.ports.getRecord(ref);
    if (!record || !notifiesParent(record)) return () => {};
    const unseen = record.settlement?.settledTurn === undefined;
    if (launched && unseen && !hasOpenTurn(record))
      this.save(
        ref,
        launched.turnStartedAt
          ? { openTurn: launched.turnStartedAt }
          : { settledTurn: launched.lastTurnStartedAt ?? '' },
      );
    else if (unseen || asked || hasOpenTurn(record))
      await this.observeEnd(ref, record.ownerPrincipalId, () => true);
    const { openTurn, settledTurn, input } = this.ports.getRecord(ref)?.settlement ?? {};
    const after = openTurn ?? settledTurn;
    const at = new Date(this.now()).toISOString();
    this.save(ref, {
      input: {
        at,
        ...(after === undefined ? {} : { after }),
        ...(asked || input?.asked ? { asked: true } : {}),
      },
    });
    this.follow(record);
    return () => {
      const latest = this.ports.getRecord(ref)?.settlement?.input;
      if (asked && !input?.asked && latest?.at === at)
        this.save(ref, { input: { ...latest, asked: undefined } });
    };
  }

  /** The input joined the running turn, whose end now answers it. */
  noteSteered(ref: SessionRef): void {
    const { input, settledTurn } = this.ports.getRecord(ref)?.settlement ?? {};
    if (input?.asked && input.after !== settledTurn)
      this.save(ref, { asked: true, input: { ...input, asked: undefined } });
  }

  /** The child has a message to its parent that may not have arrived. */
  noteReport(ref: SessionRef): void {
    const record = this.ports.getRecord(ref);
    if (record && isOpen(record)) this.follow(record);
  }

  /** Queues one message to the child's parent; the same command ID is queued once. */
  queue(ref: SessionRef, commandId: string, text: string): void {
    const record = this.ports.getRecord(ref);
    if (!record || !notifiesParent(record)) return;
    const wakes = record.settlement?.wakes ?? [];
    if (wakes.some((wake) => wake.commandId === commandId)) return;
    const wake = { commandId, text, at: new Date(this.now()).toISOString() };
    this.save(ref, { wakes: [...wakes, wake].slice(-WAKES_MAX) });
    this.follow(record);
  }

  /** Without `waits` the children's host is out of reach: only saved messages go out. */
  async settle(
    node: string,
    owner: string,
    waits: readonly NativeSessionWait[] | undefined,
    current: () => boolean,
  ): Promise<void> {
    const running = new Set<string>();
    for (const { id, turnStartedAt } of waits ?? []) {
      if (!turnStartedAt) continue;
      running.add(id);
      const record = this.ports.getRecord({ executionNodeId: node, sessionId: id });
      if (!record || record.ownerPrincipalId !== owner || !notifiesParent(record)) continue;
      this.follow(record);
      if (record.settlement?.openTurn !== turnStartedAt)
        this.save(record, seenTurn(record.settlement, turnStartedAt));
    }
    for (const sessionId of [...(this.followed.get(groupKey(node, owner)) ?? [])]) {
      if (!current()) return;
      const ref = { executionNodeId: node, sessionId };
      const record = this.ports.getRecord(ref);
      if (waits && !running.has(sessionId) && (hasOpenTurn(record) || this.quietDue(record)))
        await this.observeEnd(ref, owner, current);
      if (current()) await this.deliver(ref, owner, current);
      if (!isOpen(this.ports.getRecord(ref)))
        this.followed.get(groupKey(node, owner))?.delete(sessionId);
    }
  }

  private follow({ executionNodeId, ownerPrincipalId, sessionId }: SessionLinksRecord): void {
    const key = groupKey(executionNodeId, ownerPrincipalId);
    const group = this.followed.get(key) ?? new Set<string>();
    this.followed.set(key, group.add(sessionId));
  }

  /** Always over the current record: a link edit may have replaced it during a read. */
  private save(ref: SessionRef, change: Partial<ChildSettlement>): void {
    const record = this.ports.getRecord(ref);
    if (record)
      this.ports.putRecord({ ...record, settlement: { ...record.settlement, ...change } });
  }

  private async observeEnd(ref: SessionRef, owner: string, current: () => boolean): Promise<void> {
    if (!notifiesParent(this.ports.getRecord(ref)))
      return this.save(ref, { ...NOTHING_OPEN, wakes: undefined });
    let child: NativeSessionReadResult['session'];
    try {
      child = (await this.ports.readSession(owner, ref.executionNodeId, ref.sessionId)).session;
    } catch (error) {
      // An unreachable host is asked again by the next sweep.
      if (isGone(error)) this.save(ref, { ...NOTHING_OPEN, wakes: this.unsent(ref) });
      return;
    }
    const outcome = childOutcome(child);
    // Read again: the child may have reported, or been opted out, while its host answered.
    const record = this.ports.getRecord(ref);
    if (!current() || !record) return;
    if (!outcome) {
      if (child.turnStartedAt) this.save(ref, seenTurn(record.settlement, child.turnStartedAt));
      return;
    }
    const { openTurn, input, settledTurn } = record.settlement ?? {};
    const turn = child.lastTurnStartedAt ?? openTurn ?? settledTurn;
    // The input has not started a turn yet: its host may still be taking it.
    const early = input?.after === turn && this.now() - Date.parse(input?.at ?? '') < INPUT_TTL_MS;
    const seen = {
      ...NOTHING_OPEN,
      ...(early ? { input } : {}),
      settledTurn: turn ?? '',
      wakes: this.unsent(ref),
    };
    if (turn && turn === settledTurn) return this.observeIdle(record, child, outcome, seen, early);
    // A turn from before this gateway followed the child is not news.
    const known = openTurn !== undefined || settledTurn !== undefined;
    // A run speaks for its worker, unless a lead drives it.
    const silent = child.workerManaged && !record.leadDriven;
    if (!turn || !known || silent) return this.save(ref, seen);
    this.settleTurn(record, child, outcome, seen);
  }

  /** A turn ended that the parent may have to hear about. */
  private settleTurn(
    record: SessionLinksRecord,
    child: NativeSessionReadResult['session'],
    outcome: ChildOutcome,
    seen: SeenTurn,
  ): void {
    const { asked, input, reports = [], told } = record.settlement ?? {};
    const turn = seen.settledTurn;
    const rollup = turnRollup({
      outcome,
      work: child.observableWork,
      reported: reports.some((report) => [turn, UNREAD_TURN].includes(report.turn)),
      // Input that is still on its way belongs to the next turn.
      asked: Boolean(asked || (input?.asked && !seen.input)),
      leadDriven: record.leadDriven !== undefined,
      told,
      startedAt: Date.parse(turn),
    });
    // It may have ended while the gateway was down. A host's clock may run ahead of this one.
    const endedAt = Date.parse(child.lastTurnEndedAt ?? '') || Infinity;
    const since = new Date(Math.min(this.now(), endedAt)).toISOString();
    this.save(record, {
      ...seen,
      told: rollup.told,
      ...(rollup.parent === 'quiet' ? { quiet: { since, reads: 0 } } : {}),
      ...(rollup.parent === 'wake' ? this.withWake(record, child, outcome, turn, seen) : {}),
    });
  }

  /** No turn since the last one settled: a silent child may have late news, or have stalled. */
  private observeIdle(
    record: SessionLinksRecord,
    child: NativeSessionReadResult['session'],
    outcome: ChildOutcome,
    seen: SeenTurn,
    early: boolean,
  ): void {
    const { quiet, told, input } = record.settlement ?? {};
    // The parent's message started no turn of its own: the settled one took it in.
    if (input?.asked && !early)
      return this.save(record, {
        ...seen,
        ...this.withWake(record, child, outcome, `${seen.settledTurn} answer`, seen),
      });
    // Input on its way is about to end the wait.
    if (!quiet || early || !this.quietDue(record)) return this.save(record, { ...seen, quiet });
    // Somebody closed it between turns.
    if (outcome === 'closed') return this.save(record, seen);
    const work = child.observableWork;
    const settled = { reported: false, asked: false, leadDriven: false };
    const rollup = turnRollup({ ...settled, outcome, work, told });
    const last = quiet.reads === QUIET_READS_MS.length - 1;
    const stalled = last && work?.state === 'running' ? 'stalled' : undefined;
    const news = rollup.parent === 'wake' ? outcome : stalled;
    this.save(record, {
      ...seen,
      told: rollup.told,
      ...(news
        ? this.withWake(record, child, news, seen.settledTurn, seen)
        : { quiet: last ? undefined : { ...quiet, reads: quiet.reads + 1 } }),
    });
  }

  private withWake(
    record: SessionLinksRecord,
    child: NativeSessionReadResult['session'],
    news: ChildNews,
    turn: string,
    { wakes }: SeenTurn,
  ): Pick<ChildSettlement, 'wakes'> {
    const urls = visibleSessionPrs(record).map(({ url }) => url);
    const wake = {
      commandId: settlementCommandId(record, news === 'stalled' ? `${turn} stalled` : turn),
      text: formatSettlementMessage(child, news, urls, this.ports.notes?.(record)),
      at: new Date(this.now()).toISOString(),
    };
    return { wakes: [...wakes, wake].slice(-WAKES_MAX) };
  }

  /** Whether to read a silent child again. One that a watch will wake has not stalled. */
  private quietDue(record: SessionLinksRecord | undefined): boolean {
    const quiet = record?.settlement?.quiet;
    const wait = quiet && QUIET_READS_MS[quiet.reads];
    if (!record || !quiet || wait === undefined) return false;
    if (this.now() - Date.parse(quiet.since) < wait) return false;
    return wait < CHILD_STALL_MS || !this.ports.hasActiveWatch?.(record, record.ownerPrincipalId);
  }

  /** The saved messages, and each report nobody confirmed, to go out again as the same command. */
  private unsent(ref: SessionRef): SettlementWake[] {
    const { reports = [], wakes = [] } = this.ports.getRecord(ref)?.settlement ?? {};
    const at = new Date(this.now()).toISOString();
    const resent = reports.flatMap(({ commandId, text }) => (text ? { commandId, text, at } : []));
    return [...wakes, ...resent].slice(-WAKES_MAX);
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  private async deliver(ref: SessionRef, owner: string, current: () => boolean): Promise<void> {
    const record = this.ports.getRecord(ref);
    const wakes = record?.settlement?.wakes;
    if (!record || !wakes?.length) return;
    const parent = {
      executionNodeId: record.hierarchy?.parentExecutionNodeId ?? 'local',
      sessionId: record.hierarchy?.parentSessionId ?? '',
    };
    const reach = await this.parentReach(parent, owner);
    for (const wake of wakes) {
      if (!current()) return;
      const expired = this.now() - Date.parse(wake.at) > WAKE_TTL_MS;
      if (reach !== 'gone' && !expired)
        if (reach === 'later' || !(await this.send(parent, owner, wake))) return;
      this.forget(ref, wake);
    }
  }

  /** Whether the parent's host has the message now. */
  private async send(parent: SessionRef, owner: string, wake: SettlementWake): Promise<boolean> {
    try {
      const { commandId, text } = wake;
      // The parent may be somebody's child too.
      await this.noteInput(parent);
      const receipt = await this.ports.sendToSession(owner, { ...parent, commandId, text });
      // Not taken, by the host's own word. Any other receipt is this command's lasting one.
      return !(
        receipt &&
        typeof receipt === 'object' &&
        'admitted' in receipt &&
        !receipt.admitted
      );
    } catch (error) {
      // The same command goes out again: a host that already has it only repeats its receipt.
      console.warn(`[child-settlement] send to ${parent.sessionId} failed:`, error);
      return false;
    }
  }

  private forget(ref: SessionRef, { commandId }: SettlementWake): void {
    const left = this.ports
      .getRecord(ref)
      ?.settlement?.wakes?.filter((wake) => wake.commandId !== commandId);
    this.save(ref, { wakes: left?.length ? left : undefined });
  }

  private async parentReach(parent: SessionRef, owner: string): Promise<'live' | 'later' | 'gone'> {
    const record = this.ports.getRecord(parent);
    if (record && record.ownerPrincipalId !== owner) return 'gone';
    try {
      const { session } = await this.ports.readSession(
        owner,
        parent.executionNodeId,
        parent.sessionId,
      );
      if (session.workerManaged || session.ownerPrincipalId !== owner) return 'gone';
      if (LIVE_PARENT.has(session.state)) return 'live';
      // A parent its host's restart cut off comes back with its next message.
      return ENDED_PARENT.has(session.state) && !session.resumesOnInput ? 'gone' : 'later';
    } catch (error) {
      return isGone(error) ? 'gone' : 'later';
    }
  }
}

/** How the child's turn ended, or undefined while it still works or waits for an answer. */
function childOutcome(child: NativeSessionReadResult['session']): ChildOutcome | undefined {
  if (child.state === 'failed' || child.state === 'closed') return child.state;
  // Queued input starts the next turn at once: the child is not done.
  if (child.state !== 'idle' || child.queuedCount) return undefined;
  // A runner outlives a failed turn and stays ready for input.
  return child.lastTurnFailed ? 'failed' : 'idle';
}
