import type { InteractiveCardReceipt } from '../interactive-cards.js';
import {
  isMissingCardReceipt,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsParams,
  type NativeSessionCardReceiptsResult,
  type NativeSessionCardReceiptsUpdateParams,
  parseSettledCardReceipt,
  type SessionCardReceipts,
  type SettledCardReceipt,
  splitScopedCardKey,
} from '../rpc/native-session-card-receipts.js';
import { Methods } from '../rpc/registry.js';

type LocalReceipts = Iterable<readonly [string, InteractiveCardReceipt]>;

export interface CardReceiptSyncHost {
  request(
    method:
      | typeof Methods.NATIVE_SESSION_CARD_RECEIPTS_GET
      | typeof Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE,
    params: NativeSessionCardReceiptsParams | NativeSessionCardReceiptsUpdateParams,
  ): Promise<NativeSessionCardReceiptsResult>;
  /** What this device stored itself, by scoped card key. */
  localReceipts(): LocalReceipts | Promise<LocalReceipts>;
  /** `synced` is a new map. */
  changed(): void;
  /** A read or write failed; the device's own receipts still show and are sent again later. */
  failed(error: unknown): void;
}

/** `unsupported`: the gateway predates synced receipts. */
type Outcome = 'stored' | 'unsupported' | 'failed';
type Target = Required<NativeSessionCardReceiptsParams>;

interface SessionState {
  stored: SessionCardReceipts;
  /** Sent and not answered yet. */
  pending: Map<string, SettledCardReceipt>;
  /** Cards sent again after a missed write, once each, so an evicted one is not sent forever. */
  resent: Set<string>;
  /** Conversation subscriptions already read for, newest last. */
  subscriptions: Set<string>;
  started: number;
  applied: number;
}

/** Sessions kept, least recently used first out; showing a dropped one reads it again. */
const SESSION_CAP = 64;
const SUBSCRIPTION_CAP = 8;

const scopeOf = ({ executionNodeId, sessionId }: Target) => `${executionNodeId}:${sessionId}`;

/** An unknown method means the gateway predates synced receipts; they stay on this device. */
function isUnsupported(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'METHOD_NOT_FOUND' || code === 'UNKNOWN_METHOD') return true;
  return /unknown method|method not found/i.test(error instanceof Error ? error.message : '');
}

/**
 * The settled card receipts the gateway holds for the sessions this client shows. Command Center
 * and Companion lay `synced` over their own receipts, so a card closed on one closes on the other.
 */
export class CardReceiptSync {
  /** Gateway receipts and the ones on their way there, by scoped card key. */
  synced: ReadonlyMap<string, SettledCardReceipt> = new Map();
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly host: CardReceiptSyncHost) {}

  /**
   * Reads a shown session once per admitted conversation subscription. The gateway announces later
   * changes to that subscription, so none falls between the read and the events.
   */
  follow(target: Target, subscriptionId: string): void {
    const { subscriptions } = this.stateOf(target);
    if (subscriptions.has(subscriptionId)) return;
    subscriptions.add(subscriptionId);
    for (const oldest of subscriptions) {
      if (subscriptions.size <= SUBSCRIPTION_CAP) break;
      subscriptions.delete(oldest);
    }
    void this.sync(target);
  }

  /** Reads now, before acting on a card. False when the gateway could not be asked. */
  async refresh(target: Target): Promise<boolean> {
    return (await this.read(target)) !== 'failed';
  }

  /** Reads a session's receipts, then sends the ones only this device has. */
  async sync(target: Target): Promise<void> {
    if ((await this.read(target)) !== 'stored') return;
    const local = await this.host.localReceipts();
    // Compared after the last await: another device may have settled a card meanwhile.
    const { stored, pending, resent } = this.stateOf(target);
    const missing: SessionCardReceipts = {};
    for (const [scopedKey, value] of local) {
      const card = splitScopedCardKey(scopedKey);
      if (!card || scopeOf(card) !== scopeOf(target)) continue;
      const { cardKey } = card;
      const receipt = parseSettledCardReceipt(value);
      if (!receipt || resent.has(cardKey) || pending.has(cardKey)) continue;
      if (isMissingCardReceipt(receipt, stored[cardKey])) missing[cardKey] = receipt;
    }
    const cards = Object.keys(missing);
    if (!cards.length || (await this.send(target, missing, true)) !== 'stored') return;
    for (const cardKey of cards) resent.add(cardKey);
  }

  /** Sends a receipt this device just settled. Other phases and unscoped keys stay local. */
  async push(scopedKey: string, value: InteractiveCardReceipt): Promise<void> {
    const card = splitScopedCardKey(scopedKey);
    const receipt = parseSettledCardReceipt(value);
    if (card && receipt) await this.send(card, { [card.cardKey]: receipt });
  }

  /** `native.session.cardReceipts.changed`. */
  receive(payload: NativeSessionCardReceiptsChangedPayload | undefined): void {
    if (payload?.sessionId && payload.executionNodeId)
      void this.sync({ sessionId: payload.sessionId, executionNodeId: payload.executionNodeId });
  }

  private read({ executionNodeId, sessionId }: Target): Promise<Outcome> {
    const target = { executionNodeId, sessionId };
    return this.call(target, Methods.NATIVE_SESSION_CARD_RECEIPTS_GET, target);
  }

  private async send(
    { executionNodeId, sessionId }: Target,
    receipts: SessionCardReceipts,
    onlyMissing = false,
  ): Promise<Outcome> {
    const target = { executionNodeId, sessionId };
    const { pending } = this.stateOf(target);
    for (const [key, receipt] of Object.entries(receipts)) pending.set(key, receipt);
    this.publish();
    return this.call(
      target,
      Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE,
      { ...target, receipts, ...(onlyMissing ? { onlyMissing } : {}) },
      () => {
        for (const [key, receipt] of Object.entries(receipts))
          if (pending.get(key) === receipt) pending.delete(key);
      },
    );
  }

  private async call(
    target: Target,
    method: Parameters<CardReceiptSyncHost['request']>[0],
    params: NativeSessionCardReceiptsParams | NativeSessionCardReceiptsUpdateParams,
    settled?: () => void,
  ): Promise<Outcome> {
    const state = this.stateOf(target);
    const order = ++state.started;
    let outcome: Outcome = 'stored';
    try {
      const { cardReceipts } = await this.host.request(method, params);
      // A call that started later already answered; the change event re-reads anything it missed.
      if (order > state.applied) {
        state.applied = order;
        state.stored = cardReceipts;
      }
    } catch (error) {
      outcome = isUnsupported(error) ? 'unsupported' : 'failed';
      if (outcome === 'failed') this.host.failed(error);
    }
    settled?.();
    this.publish();
    return outcome;
  }

  private stateOf(target: Target): SessionState {
    const scope = scopeOf(target);
    const state = this.sessions.get(scope) ?? {
      stored: {},
      pending: new Map(),
      resent: new Set(),
      subscriptions: new Set(),
      started: 0,
      applied: 0,
    };
    this.sessions.delete(scope);
    this.sessions.set(scope, state);
    for (const [oldest, { pending }] of this.sessions) {
      if (this.sessions.size <= SESSION_CAP) break;
      if (oldest !== scope && !pending.size) this.sessions.delete(oldest);
    }
    return state;
  }

  private publish(): void {
    const next = new Map<string, SettledCardReceipt>();
    for (const [scope, { stored, pending }] of this.sessions) {
      for (const [key, receipt] of Object.entries(stored)) next.set(`${scope}:${key}`, receipt);
      for (const [key, receipt] of pending) next.set(`${scope}:${key}`, receipt);
    }
    const same =
      next.size === this.synced.size &&
      [...next].every(
        ([key, receipt]) => JSON.stringify(this.synced.get(key)) === JSON.stringify(receipt),
      );
    if (same) return;
    this.synced = next;
    this.host.changed();
  }
}
