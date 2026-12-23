import type { InteractiveCardReceipt } from '../interactive-cards.js';
import {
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

type Target = Required<NativeSessionCardReceiptsParams>;

interface SessionState {
  stored: SessionCardReceipts;
  /** Sent and not answered yet. */
  pending: Map<string, SettledCardReceipt>;
  started: number;
  applied: number;
}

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
  /** Receipts sent again after a missed write, once each, so two devices never answer each other. */
  private readonly resent = new Set<string>();

  constructor(private readonly host: CardReceiptSyncHost) {}

  /** Reads a session's receipts, then sends the ones only this device has. */
  async sync(target: Target): Promise<void> {
    const stored = await this.call(target, Methods.NATIVE_SESSION_CARD_RECEIPTS_GET, target);
    if (!stored) return;
    const missing: SessionCardReceipts = {};
    for (const [scopedKey, local] of await this.host.localReceipts()) {
      const card = splitScopedCardKey(scopedKey);
      if (!card || scopeOf(card) !== scopeOf(target) || this.resent.has(scopedKey)) continue;
      const receipt = parseSettledCardReceipt(local);
      if (!receipt || stored[card.cardKey]) continue;
      this.resent.add(scopedKey);
      missing[card.cardKey] = receipt;
    }
    if (Object.keys(missing).length) await this.send(target, missing);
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

  private async send(
    { executionNodeId, sessionId }: Target,
    receipts: SessionCardReceipts,
  ): Promise<void> {
    const target = { executionNodeId, sessionId };
    const { pending } = this.stateOf(target);
    for (const [key, receipt] of Object.entries(receipts)) pending.set(key, receipt);
    this.publish();
    await this.call(
      target,
      Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE,
      { ...target, receipts },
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
  ): Promise<SessionCardReceipts | undefined> {
    const state = this.stateOf(target);
    const order = ++state.started;
    let stored: SessionCardReceipts | undefined;
    try {
      stored = (await this.host.request(method, params)).cardReceipts;
    } catch (error) {
      if (!isUnsupported(error)) this.host.failed(error);
    }
    settled?.();
    // A call that started later already answered; the change event re-reads anything it missed.
    if (stored && order > state.applied) {
      state.applied = order;
      state.stored = stored;
    }
    this.publish();
    return stored;
  }

  private stateOf(target: Target): SessionState {
    const scope = scopeOf(target);
    let state = this.sessions.get(scope);
    if (!state) {
      state = { stored: {}, pending: new Map(), started: 0, applied: 0 };
      this.sessions.set(scope, state);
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
