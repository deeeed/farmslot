import type { InteractiveCardReceipt } from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from './storage.js';

const INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY = 'farmslot:interactive-card-receipts:v1';
const MAX_PERSISTED_CARD_RECEIPTS = 200;

export const DISPATCH_UNCERTAIN_MESSAGE = 'Dispatch status unknown — check Runs before retrying';

export const activeDispatchReceipts = new Map<string, InteractiveCardReceipt>();
const cardReceiptListeners = new Set<() => void>();
let cachedReceipts: ReadonlyMap<string, InteractiveCardReceipt> | undefined;
let storageWatched = false;
/** Settled receipts the gateway holds, from this and other devices; they win over stored ones. */
let syncedReceipts: ReadonlyMap<string, InteractiveCardReceipt> = new Map();

export function setSyncedCardReceipts(receipts: ReadonlyMap<string, InteractiveCardReceipt>): void {
  syncedReceipts = receipts;
  notifyCardReceiptListeners();
}

/** What the gateway holds for one card. */
export const syncedCardReceipt = (key: string) => syncedReceipts.get(key);

function watchOtherTabs(): void {
  if (storageWatched || typeof window === 'undefined') return;
  storageWatched = true;
  // A receipt written in another tab (Dismiss, Send) changes what this tab must show.
  window.addEventListener('storage', (event) => {
    if (event.key === INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY || event.key === null)
      notifyCardReceiptListeners();
  });
}

export function subscribeCardReceiptListeners(listener: () => void): () => void {
  watchOtherTabs();
  cardReceiptListeners.add(listener);
  return () => {
    cardReceiptListeners.delete(listener);
  };
}

export function notifyCardReceiptListeners(): void {
  cachedReceipts = undefined;
  for (const listener of cardReceiptListeners) {
    listener();
  }
}

/**
 * The receipts `loadPersistedCardReceipts` returns, read from storage once and kept until a write
 * or a listener notification changes them, so callers on every streamed chunk never re-parse it.
 * The same map is returned until then, which lets callers memoize on its identity.
 */
export function cachedPersistedCardReceipts(): ReadonlyMap<string, InteractiveCardReceipt> {
  return (cachedReceipts ??= loadPersistedCardReceipts());
}

const CONFIRMED_PRE_ADMISSION_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'UNSUPPORTED',
  'CONFLICT',
  'RUN_ALREADY_ACTIVE',
  'VALIDATION_ERROR',
]);

export function isConfirmedPreAdmissionRejection(cause: unknown): boolean {
  if (!(cause instanceof Error) || cause.name !== 'GatewayRequestError') return false;
  if (
    'code' in cause &&
    typeof cause.code === 'string' &&
    CONFIRMED_PRE_ADMISSION_ERROR_CODES.has(cause.code)
  ) {
    return true;
  }
  for (const field of ['data', 'details'] as const) {
    if (field in cause) {
      const payload: unknown = Reflect.get(cause, field);
      if (
        payload &&
        typeof payload === 'object' &&
        'admitted' in payload &&
        Reflect.get(payload, 'admitted') === false
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasStringField(record: object, field: string): boolean {
  return field in record && typeof Reflect.get(record, field) === 'string';
}

export function isPersistedCardReceipt(value: unknown): value is InteractiveCardReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const phase: unknown = 'phase' in value ? Reflect.get(value, 'phase') : undefined;
  switch (phase) {
    case 'dismissed':
      return true;
    case 'submitted':
    case 'dispatching':
      return hasStringField(value, 'summary');
    case 'queued':
      return hasStringField(value, 'commandId') && hasStringField(value, 'summary');
    case 'dispatched':
      return hasStringField(value, 'runId') && hasStringField(value, 'summary');
    case 'dispatch-uncertain': {
      const message: unknown = 'message' in value ? Reflect.get(value, 'message') : undefined;
      return (
        hasStringField(value, 'summary') && (message === undefined || typeof message === 'string')
      );
    }
    default:
      return false;
  }
}

function readRawPersistedCardReceipts(): Map<string, InteractiveCardReceipt> {
  const out = new Map<string, InteractiveCardReceipt>();
  try {
    const raw = safeLsGet(INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY);
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, receipt] = item;
      if (typeof key === 'string' && isPersistedCardReceipt(receipt)) {
        out.set(key, receipt);
      }
    }
    return out;
  } catch {
    // Storage unavailable or malformed: degrade cleanly to empty in-memory map.
    return out;
  }
}

/** Only what this browser stored, without the gateway's receipts or an interrupted dispatch's upgrade. */
export function ownPersistedCardReceipts(): ReadonlyMap<string, InteractiveCardReceipt> {
  return readRawPersistedCardReceipts();
}

export function loadPersistedCardReceipts(): Map<string, InteractiveCardReceipt> {
  const out = readRawPersistedCardReceipts();
  for (const [key, receipt] of syncedReceipts) out.set(key, receipt);
  for (const [key, receipt] of out) {
    // If a full page reload occurred while `run.create` was in flight, no live promise remains in
    // `activeDispatchReceipts`; upgrade to locked uncertain status instead of hanging or reopening.
    if (receipt.phase === 'dispatching' && !activeDispatchReceipts.has(key)) {
      out.set(key, {
        phase: 'dispatch-uncertain',
        summary: receipt.summary,
        message: DISPATCH_UNCERTAIN_MESSAGE,
      });
    }
  }
  for (const [key, receipt] of activeDispatchReceipts) {
    out.set(key, receipt);
  }
  return out;
}

function isPinnedDispatchLock(receipt: InteractiveCardReceipt): boolean {
  return receipt.phase === 'dispatching' || receipt.phase === 'dispatch-uncertain';
}

function writePersistedCardReceipts(persisted: Map<string, InteractiveCardReceipt>): boolean {
  cachedReceipts = undefined;
  if (typeof localStorage === 'undefined') return true;
  try {
    if (persisted.size > MAX_PERSISTED_CARD_RECEIPTS) {
      for (const [entryKey, receipt] of persisted) {
        if (persisted.size <= MAX_PERSISTED_CARD_RECEIPTS) break;
        if (isPinnedDispatchLock(receipt)) continue;
        persisted.delete(entryKey);
      }
    }
    return safeLsSet(
      INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY,
      JSON.stringify([...persisted.entries()]),
    );
  } catch {
    return false;
  }
}

export function savePersistedCardReceipt(key: string, receipt: InteractiveCardReceipt): boolean {
  if (!key || !isPersistedCardReceipt(receipt)) return false;
  const persisted = readRawPersistedCardReceipts();
  persisted.delete(key);
  persisted.set(key, receipt);
  return writePersistedCardReceipts(persisted);
}

export function deletePersistedCardReceipt(key: string): void {
  if (!key) return;
  const persisted = readRawPersistedCardReceipts();
  if (!persisted.delete(key)) return;
  writePersistedCardReceipts(persisted);
}
