import type { InteractiveCardReceipt } from '@farmslot/protocol';

interface ConversationStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const INTERACTIVE_CARD_RECEIPTS_KEY = '@farmslot:interactive-card-receipts:v1';
const INTERACTIVE_CARD_RECEIPTS_MAX_ENTRIES = 200;

function isPersistedCardReceipt(value: unknown): value is InteractiveCardReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!('phase' in value)) return false;
  if (value.phase === 'dismissed') return true;
  if (
    value.phase === 'queued' &&
    'commandId' in value &&
    typeof value.commandId === 'string' &&
    'summary' in value &&
    typeof value.summary === 'string'
  ) {
    return true;
  }
  if (value.phase === 'submitted' && 'summary' in value && typeof value.summary === 'string') {
    return true;
  }
  if (value.phase === 'dispatching' && 'summary' in value && typeof value.summary === 'string') {
    return true;
  }
  if (
    value.phase === 'dispatched' &&
    'runId' in value &&
    typeof value.runId === 'string' &&
    'summary' in value &&
    typeof value.summary === 'string'
  ) {
    return true;
  }
  if (
    value.phase === 'dispatch-uncertain' &&
    'summary' in value &&
    typeof value.summary === 'string' &&
    (!('message' in value) || value.message === undefined || typeof value.message === 'string')
  ) {
    return true;
  }
  return false;
}

export function parsePersistedCardReceipts(
  raw: string | null,
): Record<string, InteractiveCardReceipt> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const receipts: Record<string, InteractiveCardReceipt> = {};
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, receipt] = item;
      if (typeof key === 'string' && key && isPersistedCardReceipt(receipt)) {
        receipts[key] = receipt;
      }
    }
    return receipts;
  } catch {
    return {};
  }
}

export function createInteractiveCardReceiptStore(
  storage: ConversationStorage,
  maxEntries = INTERACTIVE_CARD_RECEIPTS_MAX_ENTRIES,
) {
  let queue: Promise<void> = Promise.resolve();
  return {
    async load(): Promise<Record<string, InteractiveCardReceipt>> {
      try {
        await queue;
        return parsePersistedCardReceipts(await storage.getItem(INTERACTIVE_CARD_RECEIPTS_KEY));
      } catch {
        return {};
      }
    },
    save(cardKey: string, receipt: InteractiveCardReceipt): Promise<void> {
      if (!cardKey || !isPersistedCardReceipt(receipt)) return Promise.resolve();
      const next = queue.then(async () => {
        try {
          const current = parsePersistedCardReceipts(
            await storage.getItem(INTERACTIVE_CARD_RECEIPTS_KEY),
          );
          const entries = Object.entries(current).filter(([key]) => key !== cardKey);
          entries.push([cardKey, receipt]);
          const trimmed =
            entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
          await storage.setItem(INTERACTIVE_CARD_RECEIPTS_KEY, JSON.stringify(trimmed));
        } catch {
          // Ignore storage unavailability or quota failures.
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
    remove(cardKey: string): Promise<void> {
      if (!cardKey) return Promise.resolve();
      const next = queue.then(async () => {
        try {
          const current = parsePersistedCardReceipts(
            await storage.getItem(INTERACTIVE_CARD_RECEIPTS_KEY),
          );
          if (!(cardKey in current)) return;
          const entries = Object.entries(current).filter(([key]) => key !== cardKey);
          await storage.setItem(INTERACTIVE_CARD_RECEIPTS_KEY, JSON.stringify(entries));
        } catch {
          // Ignore storage unavailability or quota failures.
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

interface ConversationControlTransition {
  pending: Promise<unknown>;
  writeFailure?: unknown;
}

export const CONVERSATION_DRAFT_DEBOUNCE_MS = 400;

interface DebouncedConversationWrite {
  value: string;
  timer: ReturnType<typeof setTimeout>;
  waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
}

function settleDebouncedWaiters(
  waiters: ReadonlyArray<{ resolve: () => void; reject: (error: unknown) => void }>,
  promise: Promise<void>,
): void {
  void promise.then(
    () => {
      for (const waiter of waiters) waiter.resolve();
    },
    (error: unknown) => {
      for (const waiter of waiters) waiter.reject(error);
    },
  );
}

export function nativeConversationStorageKey(identity: {
  profile: string;
  gatewayUrl: string;
  principalId: string | null;
  node: string;
  sessionId?: string;
  runId?: string;
  contextId?: string;
  leaseId?: string;
}) {
  return `@farmslot:native:${JSON.stringify([
    identity.profile,
    identity.gatewayUrl,
    identity.principalId,
    identity.node,
    identity.sessionId,
    identity.runId,
    identity.contextId,
    identity.leaseId,
  ])}`;
}

/** Share one instance across controllers so reconnects cannot race pending writes. */
export function createNativeConversationStorage(
  storage: ConversationStorage,
  defaultDebounceMs = CONVERSATION_DRAFT_DEBOUNCE_MS,
) {
  const writes = new Map<string, Promise<void>>();
  const controls = new Map<string, ConversationControlTransition>();
  const debounced = new Map<string, DebouncedConversationWrite>();

  function enqueueWrite(key: string, value: string): Promise<void> {
    const write = async () => {
      try {
        await storage.setItem(key, value);
        const control = controls.get(key);
        if (control) delete control.writeFailure;
      } catch (error) {
        const control = controls.get(key);
        if (control) control.writeFailure = error;
        throw error;
      }
    };
    // Each caller receives its failure; a later edit can retry a failed write.
    const pending = (writes.get(key) ?? Promise.resolve()).then(write, write).finally(() => {
      if (writes.get(key) === pending) writes.delete(key);
    });
    writes.set(key, pending);
    return pending;
  }

  function flush(key: string): Promise<void> {
    const pendingDebounce = debounced.get(key);
    if (!pendingDebounce) return writes.get(key) ?? Promise.resolve();
    clearTimeout(pendingDebounce.timer);
    debounced.delete(key);
    const pending = enqueueWrite(key, pendingDebounce.value);
    settleDebouncedWaiters(pendingDebounce.waiters, pending);
    return pending;
  }

  return {
    async read(key: string) {
      for (;;) {
        const control = controls.get(key);
        if (control) {
          // Submitters receive command errors. Remounts read only after the
          // journal has retained an uncertain intent or rolled back an unsent one.
          await Promise.allSettled([control.pending]);
          if ('writeFailure' in control) throw control.writeFailure;
          continue;
        }
        if (debounced.has(key)) {
          await flush(key);
          continue;
        }
        const write = writes.get(key);
        if (write) {
          await write;
          continue;
        }
        return storage.getItem(key);
      }
    },
    transition<T>(key: string, action: () => Promise<T>): Promise<T> {
      if (controls.has(key))
        return Promise.reject(new Error('Conversation controls are still settling. Try again.'));
      const control: ConversationControlTransition = { pending: Promise.resolve() };
      const pending = Promise.resolve()
        .then(action)
        .finally(() => {
          if (controls.get(key) === control) controls.delete(key);
        });
      control.pending = pending;
      controls.set(key, control);
      return pending;
    },
    write(key: string, value: string) {
      const pendingDebounce = debounced.get(key);
      if (pendingDebounce) {
        clearTimeout(pendingDebounce.timer);
        debounced.delete(key);
      }
      const pending = enqueueWrite(key, value);
      if (pendingDebounce) settleDebouncedWaiters(pendingDebounce.waiters, pending);
      return pending;
    },
    writeDebounced(key: string, value: string, delayMs = defaultDebounceMs): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const existing = debounced.get(key);
        if (existing) {
          clearTimeout(existing.timer);
          existing.value = value;
          existing.waiters.push({ resolve, reject });
          existing.timer = setTimeout(() => {
            if (debounced.get(key) !== existing) return;
            debounced.delete(key);
            const pending = enqueueWrite(key, existing.value);
            settleDebouncedWaiters(existing.waiters, pending);
          }, delayMs);
          return;
        }
        const entry: DebouncedConversationWrite = {
          value,
          waiters: [{ resolve, reject }],
          timer: setTimeout(() => {
            if (debounced.get(key) !== entry) return;
            debounced.delete(key);
            const pending = enqueueWrite(key, entry.value);
            settleDebouncedWaiters(entry.waiters, pending);
          }, delayMs),
        };
        debounced.set(key, entry);
      });
    },
    flush,
  };
}
