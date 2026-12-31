// Single-use tickets that authenticate one WebSocket each (ADR-087). In memory: after a restart a
// client asks for a new one.
import { randomBytes } from 'node:crypto';

import type { AuthenticationRef, GatewayAuthClientKind } from '@farmslot/protocol';

import { sha256Base64Url } from './dpop-proof.js';
import { type MonotonicClock, monotonicNow } from './dpop-replay.js';

export const WS_TICKET_LIFETIME_MS = 30_000;
export const MAX_WS_TICKETS = 1_024;
export const MAX_WS_TICKETS_PER_SESSION = 16;

export type PersonSessionRef = Extract<AuthenticationRef, { kind: 'person-session' }>;

export interface WsTicketGrant {
  authentication: PersonSessionRef;
  jkt: string;
  clientKind: Exclude<GatewayAuthClientKind, 'node'>;
}

interface WsTicketEntry extends WsTicketGrant {
  expiresAt: number;
}

export class WsTicketStore {
  /** By the ticket's hash. Every ticket lives equally long, so insertion order is expiry order. */
  private readonly entries = new Map<string, WsTicketEntry>();
  private readonly perSession = new Map<string, number>();

  constructor(private readonly now: MonotonicClock = monotonicNow) {}

  hasRoom(sessionId: string): boolean {
    this.expire();
    return (
      this.entries.size < MAX_WS_TICKETS &&
      (this.perSession.get(sessionId) ?? 0) < MAX_WS_TICKETS_PER_SESSION
    );
  }

  /** Null at a limit. A live ticket is never dropped for a new one. */
  issue(grant: WsTicketGrant): string | null {
    const { sessionId } = grant.authentication;
    if (!this.hasRoom(sessionId)) return null;
    const ticket = `fst_${randomBytes(32).toString('base64url')}`;
    this.entries.set(sha256Base64Url(ticket), {
      ...grant,
      expiresAt: this.now() + WS_TICKET_LIFETIME_MS,
    });
    this.perSession.set(sessionId, (this.perSession.get(sessionId) ?? 0) + 1);
    return ticket;
  }

  /**
   * Finds, checks and deletes a ticket in one synchronous turn, so of two sockets only one gets it.
   * `check` throws to refuse, which leaves the ticket: someone who only saw it cannot burn it.
   * Used, expired and unknown tickets all return null.
   */
  redeem(ticket: string, check: (grant: WsTicketGrant) => void): WsTicketGrant | null {
    this.expire();
    const id = sha256Base64Url(ticket);
    const entry = this.entries.get(id);
    if (!entry) return null;
    check(entry);
    this.remove(id, entry);
    return entry;
  }

  private expire(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt > now) return;
      this.remove(id, entry);
    }
  }

  private remove(id: string, { authentication: { sessionId } }: WsTicketEntry): void {
    this.entries.delete(id);
    const left = (this.perSession.get(sessionId) ?? 1) - 1;
    if (left > 0) this.perSession.set(sessionId, left);
    else this.perSession.delete(sessionId);
  }
}
