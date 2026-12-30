// Tells a parent session when a child's turn ended and the child did not report itself. The turn
// being followed, the turn already settled and the unsent message are kept in the child's links
// record, so a gateway restart neither loses a message nor sends one twice.
import { createHash } from 'node:crypto';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import type {
  NativeSessionObservableWork,
  NativeSessionReadResult,
  NativeSessionSummary,
} from '@farmslot/protocol';

import { type ChildSession, childSessionMessage } from './child-session-message.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';
import { visibleSessionPrs } from './session-prs.js';

/** What the gateway keeps about a child's turns. A turn is named by when it started. */
export interface ChildSettlement {
  /** The running turn, or the one that ended while nobody looked. */
  openTurn?: string;
  /** The last turn handled: told to the parent, reported by the child, or not worth telling. */
  settledTurn?: string;
  /** The last turn in which the child messaged its parent itself. */
  reportedTurn?: string;
  /** Written before it is sent, and removed once the parent's host has it. */
  wake?: { commandId: string; text: string; at: string };
}

type ChildOutcome = 'idle' | 'failed' | 'closed';
type SettledChild = ChildSession &
  Pick<NativeSessionSummary, 'state' | 'error'> & {
    lastTurnText?: string;
    observableWork?: NativeSessionObservableWork;
  };

export interface SettlementPorts {
  getRecords: () => readonly SessionLinksRecord[];
  getRecord: (ref: SessionRef) => SessionLinksRecord | undefined;
  putRecord: (record: SessionLinksRecord) => void;
  readSession: (
    owner: string,
    node: string,
    sessionId: string,
  ) => Promise<Pick<NativeSessionReadResult, 'session'>>;
  sendToSession: (
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ) => Promise<unknown>;
  now?: () => number;
}

const GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);
const LIVE_PARENT = new Set(['idle', 'running', 'waiting']);
const ENDED_PARENT = new Set(['closed', 'closing', 'failed']);
const ERROR_MAX = 180;
const PRS_MAX = 3;
/** A parent out of reach for this long no longer needs to hear about an old turn. */
const WAKE_TTL_MS = 24 * 60 * 60_000;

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
  return `Work: ${count}${work.state}${step}`;
}

const VERDICT: Readonly<Record<ChildOutcome, string>> = {
  idle: 'finished its turn without reporting to you',
  failed: 'failed during its turn',
  closed: 'was closed during its turn',
};

export function formatSettlementMessage(
  child: SettledChild,
  outcome: ChildOutcome,
  prUrls: readonly string[] = [],
): string {
  const error = child.error?.replace(/\s+/gu, ' ').trim().slice(0, ERROR_MAX);
  const body = [
    VERDICT[outcome],
    outcome === 'failed' && error ? `Error: ${error}` : undefined,
    child.lastTurnText ? `Last message: "${child.lastTurnText}"` : undefined,
    workProgress(child.observableWork),
    prUrls.length ? `PRs: ${prUrls.slice(0, PRS_MAX).join(' ')}` : undefined,
  ];
  return childSessionMessage(child, outcome, body.filter(Boolean).join('. '));
}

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
    for (const record of this.ports.getRecords())
      if (record.settlement?.openTurn || record.settlement?.wake) this.follow(record);
  }

  /** A message reached this child, so a turn is about to start: it may end between two sweeps. */
  noteInput(ref: SessionRef): void {
    const record = this.ports.getRecord(ref);
    if (record && notifiesParent(record)) this.follow(record);
  }

  async settle(
    node: string,
    owner: string,
    waits: readonly NativeSessionWait[],
    current: () => boolean,
  ): Promise<void> {
    const running = new Set<string>();
    for (const { id, turnStartedAt } of waits) {
      if (!turnStartedAt) continue;
      running.add(id);
      const record = this.ports.getRecord({ executionNodeId: node, sessionId: id });
      if (!record || record.ownerPrincipalId !== owner || !notifiesParent(record)) continue;
      this.follow(record);
      if (record.settlement?.openTurn !== turnStartedAt)
        this.save(record, { openTurn: turnStartedAt });
    }
    for (const sessionId of [...(this.followed.get(groupKey(node, owner)) ?? [])]) {
      if (!current()) return;
      const ref = { executionNodeId: node, sessionId };
      if (!running.has(sessionId)) await this.observeEnd(ref, owner, current);
      if (current()) await this.deliver(ref, owner, current);
    }
  }

  private follow({ executionNodeId, ownerPrincipalId, sessionId }: SessionLinksRecord): void {
    const key = groupKey(executionNodeId, ownerPrincipalId);
    const group = this.followed.get(key) ?? new Set<string>();
    this.followed.set(key, group.add(sessionId));
  }

  /** Forgets a child with nothing left to watch or send. */
  private release(ref: SessionRef, owner: string): void {
    const { openTurn, wake } = this.ports.getRecord(ref)?.settlement ?? {};
    if (!openTurn && !wake)
      this.followed.get(groupKey(ref.executionNodeId, owner))?.delete(ref.sessionId);
  }

  /** Always over the current record: a link edit may have replaced it during a read. */
  private save(ref: SessionRef, change: Partial<ChildSettlement>): void {
    const record = this.ports.getRecord(ref);
    if (record)
      this.ports.putRecord({ ...record, settlement: { ...record.settlement, ...change } });
  }

  private async observeEnd(ref: SessionRef, owner: string, current: () => boolean): Promise<void> {
    if (!notifiesParent(this.ports.getRecord(ref))) {
      this.save(ref, { openTurn: undefined, wake: undefined });
      this.release(ref, owner);
      return;
    }
    let child: NativeSessionReadResult['session'];
    try {
      child = (await this.ports.readSession(owner, ref.executionNodeId, ref.sessionId)).session;
    } catch (error) {
      if (!isGone(error)) return; // The host is out of reach: the next sweep asks again.
      this.save(ref, { openTurn: undefined });
      this.release(ref, owner);
      return;
    }
    const outcome = childOutcome(child);
    // Read again: the child may have reported, or been opted out, while its host answered.
    const record = this.ports.getRecord(ref);
    if (!current() || !record || !outcome) return;
    const turn = child.lastTurnStartedAt ?? record.settlement?.openTurn;
    const { settledTurn, reportedTurn } = record.settlement ?? {};
    if (!turn || turn === settledTurn) this.save(ref, { openTurn: undefined });
    else if (turn === reportedTurn || child.workerManaged)
      this.save(ref, { openTurn: undefined, settledTurn: turn });
    else
      this.save(ref, {
        openTurn: undefined,
        settledTurn: turn,
        wake: {
          commandId: settlementCommandId(ref, turn),
          text: formatSettlementMessage(
            child,
            outcome,
            visibleSessionPrs(record).map(({ url }) => url),
          ),
          at: new Date(this.now()).toISOString(),
        },
      });
    this.release(ref, owner);
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  private async deliver(ref: SessionRef, owner: string, current: () => boolean): Promise<void> {
    const record = this.ports.getRecord(ref);
    const wake = record?.settlement?.wake;
    if (!record || !wake) return;
    const parent = {
      executionNodeId: record.hierarchy?.parentExecutionNodeId ?? 'local',
      sessionId: record.hierarchy?.parentSessionId ?? '',
    };
    const reach =
      this.now() - Date.parse(wake.at) > WAKE_TTL_MS
        ? 'gone'
        : await this.parentReach(parent, owner);
    if (!current() || reach === 'later') return;
    if (reach === 'live') {
      try {
        const receipt = await this.ports.sendToSession(owner, {
          ...parent,
          commandId: wake.commandId,
          text: wake.text,
        });
        // Not taken, by the host's own word. Any other receipt is this command's lasting one.
        if (receipt && typeof receipt === 'object' && 'admitted' in receipt && !receipt.admitted)
          return;
      } catch (error) {
        // The same command goes out again: a host that already has it only repeats its receipt.
        console.warn(`[child-settlement] send failed for ${ref.sessionId}:`, error);
        return;
      }
    }
    // A newer turn may have replaced this message while it was being sent.
    if (this.ports.getRecord(ref)?.settlement?.wake?.commandId === wake.commandId)
      this.save(ref, { wake: undefined });
    this.release(ref, owner);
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
  return child.state === 'idle' && !child.queuedCount ? 'idle' : undefined;
}
