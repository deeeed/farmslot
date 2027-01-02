// Brings a child's messages to its parent's host, and takes back the ones that only said a child is
// idle once that child is closed.
import type { ChildSettlement, SettlementPorts } from './child-settlement.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

export interface SettlementWake {
  commandId: string;
  text: string;
  at: string;
  /** It only says that the child is idle, which means nothing once the child is closed. */
  idle?: true;
}

export type SentNotice = Pick<SettlementWake, 'commandId' | 'at'>;

const GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);
const LIVE_PARENT = new Set(['idle', 'running', 'waiting']);
const ENDED_PARENT = new Set(['closed', 'closing', 'failed']);
/** A parent out of reach for this long no longer needs to hear about an old turn. */
const WAKE_TTL_MS = 24 * 60 * 60_000;
export const WAKES_MAX = 20;

function codeOf(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' ? code : '';
}

export const isGone = (error: unknown): boolean => GONE_CODES.has(codeOf(error));

const parentRef = ({ hierarchy }: SessionLinksRecord): SessionRef => ({
  executionNodeId: hierarchy?.parentExecutionNodeId ?? 'local',
  sessionId: hierarchy?.parentSessionId ?? '',
});

interface ParentReach {
  reach: 'live' | 'later' | 'gone';
  queued: number;
}

export class SettlementDelivery {
  constructor(
    private readonly ports: SettlementPorts,
    private readonly save: (ref: SessionRef, change: Partial<ChildSettlement>) => void,
    private readonly noteInput: (parent: SessionRef) => Promise<void>,
  ) {}

  async deliver(ref: SessionRef, owner: string, current: () => boolean): Promise<void> {
    const record = this.ports.getRecord(ref);
    const wakes = record?.settlement?.wakes;
    if (!record || !wakes?.length) return;
    const parent = parentRef(record);
    const { reach, queued } = await this.parentReach(parent, owner);
    // With an empty queue, the parent has read all that was sent before.
    if (!queued && reach === 'live') this.save(ref, { sent: undefined });
    for (const wake of wakes) {
      if (!current()) return;
      // The child may have been closed meanwhile.
      if (!this.settlement(ref).wakes?.some(({ commandId }) => commandId === wake.commandId))
        continue;
      const deliverable = reach !== 'gone' && !this.expired(wake);
      if (deliverable && (reach === 'later' || !(await this.send(parent, owner, wake)))) return;
      this.forget(ref, wake, deliverable);
    }
  }

  /** Takes back what a closed child's parent has not read. Reports and failures stay. */
  async withdraw(ref: SessionRef, owner: string): Promise<void> {
    const record = this.ports.getRecord(ref);
    if (!record?.settlement?.closed) return;
    const sent = (record.settlement.sent ?? []).filter((notice) => !this.expired(notice));
    if (sent.length) {
      const parent = parentRef(record);
      const { reach, queued } = await this.parentReach(parent, owner);
      if (reach === 'later') return;
      if (reach === 'live' && queued)
        for (const { commandId } of sent)
          if (!(await this.cancel(owner, { ...parent, commandId }))) return;
    }
    this.save(ref, { closed: undefined, sent: undefined });
  }

  /** Whether the parent's host answered: the message is out of the queue, by this or by being read. */
  private async cancel(
    owner: string,
    params: SessionRef & Pick<SettlementWake, 'commandId'>,
  ): Promise<boolean> {
    try {
      await this.ports.cancelQueued(owner, params);
      return true;
    } catch (error) {
      // The host refuses a message that it already gave to the runner.
      if (codeOf(error) === 'NATIVE_SESSION_ERROR' || isGone(error)) return true;
      console.warn(`[child-settlement] withdrawing from ${params.sessionId} failed:`, error);
      return false;
    }
  }

  /** Whether the parent's host has the message now. */
  private async send(parent: SessionRef, owner: string, wake: SettlementWake): Promise<boolean> {
    try {
      const { commandId, text } = wake;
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

  private forget(ref: SessionRef, { commandId, at, idle }: SettlementWake, sent: boolean): void {
    const { wakes, sent: before = [] } = this.settlement(ref);
    const left = wakes?.filter((wake) => wake.commandId !== commandId);
    this.save(ref, {
      wakes: left?.length ? left : undefined,
      ...(sent && idle ? { sent: [...before, { commandId, at }].slice(-WAKES_MAX) } : {}),
    });
  }

  private async parentReach(parent: SessionRef, owner: string): Promise<ParentReach> {
    const record = this.ports.getRecord(parent);
    if (record && record.ownerPrincipalId !== owner) return { reach: 'gone', queued: 0 };
    try {
      const { session } = await this.ports.readSession(
        owner,
        parent.executionNodeId,
        parent.sessionId,
      );
      const queued = session.queuedCount ?? 0;
      if (session.workerManaged || session.ownerPrincipalId !== owner)
        return { reach: 'gone', queued };
      if (LIVE_PARENT.has(session.state)) return { reach: 'live', queued };
      // A parent its host's restart cut off comes back with its next message.
      const ended = ENDED_PARENT.has(session.state) && !session.resumesOnInput;
      return { reach: ended ? 'gone' : 'later', queued };
    } catch (error) {
      return { reach: isGone(error) ? 'gone' : 'later', queued: 0 };
    }
  }

  private settlement(ref: SessionRef): ChildSettlement {
    return this.ports.getRecord(ref)?.settlement ?? {};
  }

  private expired({ at }: SentNotice): boolean {
    return (this.ports.now?.() ?? Date.now()) - Date.parse(at) > WAKE_TTL_MS;
  }
}
