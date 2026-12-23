// Settled decision-card receipts of one native session, kept by the gateway so a card answered or
// dismissed on one device closes on the others. Queued and dispatching receipts stay on the device.
import type { InteractiveCardReceipt } from '../interactive-cards.js';

import { isNativeSessionId } from './native-session-links.js';

export type SettledCardReceipt = Exclude<
  InteractiveCardReceipt,
  { phase: 'queued' | 'dispatching' }
>;

/** Keyed by `interactiveCardKeys`, the same on every client of a session. */
export type SessionCardReceipts = Record<string, SettledCardReceipt>;

export interface NativeSessionCardReceiptsParams {
  sessionId: string;
  executionNodeId?: string;
}

export interface NativeSessionCardReceiptsUpdateParams extends NativeSessionCardReceiptsParams {
  receipts: SessionCardReceipts;
  /** A late resend: keeps what another device settled since, unless this is a dispatch lock. */
  onlyMissing?: boolean;
}

export interface NativeSessionCardReceiptsResult {
  sessionId: string;
  executionNodeId: string;
  cardReceipts: SessionCardReceipts;
}

/** Push event payload; clients re-read with `native.session.cardReceipts.get`. */
export interface NativeSessionCardReceiptsChangedPayload {
  sessionId: string;
  executionNodeId: string;
}
export const NATIVE_SESSION_CARD_RECEIPTS_CHANGED = 'native.session.cardReceipts.changed';

/** Receipts kept per session; the first recorded go first, dispatch locks last. */
export const SESSION_CARD_RECEIPT_CAP = 200;
const TEXT_MAX = 500;
const CARD_KEY_RE = /^[0-9a-f]{14}:\d{1,4}$/;
const SCOPED_KEY_RE = /^(.+):([^:]+):([0-9a-f]{14}:\d{1,4})$/;

const clip = (value: string) => value.slice(0, TEXT_MAX);

/** The settled receipt in `value` with its text bounded; undefined for any other phase or shape. */
export function parseSettledCardReceipt(value: unknown): SettledCardReceipt | undefined {
  if (!value || typeof value !== 'object' || !('phase' in value)) return undefined;
  if (value.phase === 'dismissed') return { phase: 'dismissed' };
  if (!('summary' in value) || typeof value.summary !== 'string') return undefined;
  const summary = clip(value.summary);
  if (value.phase === 'submitted') return { phase: 'submitted', summary };
  if (value.phase === 'dispatched')
    return 'runId' in value &&
      typeof value.runId === 'string' &&
      value.runId &&
      value.runId.length <= TEXT_MAX
      ? { phase: 'dispatched', runId: value.runId, summary }
      : undefined;
  if (value.phase !== 'dispatch-uncertain') return undefined;
  const message = 'message' in value ? value.message : undefined;
  if (message !== undefined && typeof message !== 'string') return undefined;
  return { phase: 'dispatch-uncertain', summary, ...(message ? { message: clip(message) } : {}) };
}

/** Every entry of a receipt map, or why it is not one. */
export function parseSessionCardReceipts(
  value: unknown,
): { ok: true; value: SessionCardReceipts } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: 'receipts must be an object keyed by card' };
  const entries = Object.entries(value);
  if (entries.length > SESSION_CARD_RECEIPT_CAP)
    return { ok: false, error: `receipts holds at most ${SESSION_CARD_RECEIPT_CAP} cards` };
  const receipts: SessionCardReceipts = {};
  for (const [key, raw] of entries) {
    if (!CARD_KEY_RE.test(key))
      return { ok: false, error: 'a card key is "<card hash>:<place among identical cards>"' };
    const receipt = parseSettledCardReceipt(raw);
    if (!receipt) return { ok: false, error: `receipt ${key} is not a settled card receipt` };
    receipts[key] = receipt;
  }
  return { ok: true, value: receipts };
}

/** Splits a client's `<node>:<session>:<card key>`; undefined for any other key. */
export function splitScopedCardKey(
  scopedKey: string,
): { executionNodeId: string; sessionId: string; cardKey: string } | undefined {
  const [, executionNodeId, sessionId, cardKey] = SCOPED_KEY_RE.exec(scopedKey) ?? [];
  if (!executionNodeId || !cardKey || !isNativeSessionId(sessionId)) return undefined;
  return { executionNodeId, sessionId, cardKey };
}

const isDispatchLock = ({ phase }: SettledCardReceipt) =>
  phase === 'dispatched' || phase === 'dispatch-uncertain';

/** A started run is final, and only a confirmed run settles an uncertain one. */
function replaces(next: SettledCardReceipt, current: SettledCardReceipt | undefined): boolean {
  if (!current || !isDispatchLock(current)) return true;
  return current.phase === 'dispatch-uncertain' && isDispatchLock(next);
}

/** Whether a late resend of `receipt` still adds something to what the gateway holds. */
export function isMissingCardReceipt(
  receipt: SettledCardReceipt,
  current: SettledCardReceipt | undefined,
): boolean {
  return !current || (isDispatchLock(receipt) && replaces(receipt, current));
}

const sameReceipt = (a: SettledCardReceipt | undefined, b: SettledCardReceipt) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * `current` with `next` applied and capped, in the order recorded. Returns `current` itself when
 * nothing changed. A late resend counts as the oldest, so one already evicted changes nothing.
 */
export function mergeSessionCardReceipts(
  current: SessionCardReceipts,
  next: SessionCardReceipts,
  onlyMissing = false,
): SessionCardReceipts {
  const merged = new Map(Object.entries(current));
  const late = new Map<string, SettledCardReceipt>();
  for (const [key, receipt] of Object.entries(next)) {
    const held = merged.get(key);
    if (sameReceipt(held, receipt)) continue;
    if (onlyMissing) {
      if (isMissingCardReceipt(receipt, held)) (held ? merged : late).set(key, receipt);
    } else if (replaces(receipt, held)) {
      merged.delete(key);
      merged.set(key, receipt);
    }
  }
  const kept = new Map([...late, ...merged]);
  while (kept.size > SESSION_CARD_RECEIPT_CAP) {
    const keys = [...kept.keys()];
    kept.delete(keys.find((key) => !isDispatchLock(kept.get(key)!)) ?? keys[0]!);
  }
  const unchanged =
    kept.size === Object.keys(current).length &&
    [...kept].every(([key, receipt]) => sameReceipt(current[key], receipt));
  return unchanged ? current : Object.fromEntries(kept);
}
