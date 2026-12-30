// Undelivered recordings in this browser's IndexedDB, so a reload or a crash does not lose one.
import type { VoiceClipRecord } from './voice-clip.js';

export interface VoiceClipRecords {
  /**
   * The recordings of one composer that no open tab holds. This tab holds them from now on.
   * Until `signal` aborts, `onReleased` gets one that another tab holds, if that tab closes
   * without delivering it.
   */
  load(
    scope: string,
    onReleased: (record: VoiceClipRecord) => void,
    signal: AbortSignal,
  ): Promise<VoiceClipRecord[]>;
  save(record: VoiceClipRecord): Promise<void>;
  remove(id: string): Promise<void>;
}

const DATABASE = 'farmslot-voice-clips';
const STORE = 'clips';
const lockName = (id: string) => `${DATABASE}:${id}`;

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((cause: unknown) => {
    database = undefined; // The next use tries again.
    throw cause;
  });
  return database;
}

async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const transaction = (await openDatabase()).transaction(STORE, mode);
  const request = action(transaction.objectStore(STORE));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** Lets go of the lock each held recording has, by its id. */
const held = new Map<string, () => void>();

function release(id: string): void {
  held.get(id)?.();
  held.delete(id);
}

/**
 * Holds a recording for this tab until it closes. While another tab has it, waits until `signal`
 * aborts, or is false without one.
 */
function hold(id: string, signal?: AbortSignal): Promise<boolean> {
  if (held.has(id)) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(lockName(id), signal ? { signal } : { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(false);
        return new Promise<void>((release) => {
          held.set(id, release);
          resolve(true);
        });
      })
      .catch(reject);
  });
}

/** Read after it is held: the tab that had it may have delivered it meanwhile. */
async function readHeld(id: string): Promise<VoiceClipRecord | undefined> {
  const record = await run<VoiceClipRecord | undefined>('readonly', (store) => store.get(id));
  if (!record) release(id);
  return record;
}

async function awaitRelease(
  id: string,
  onReleased: (record: VoiceClipRecord) => void,
  signal: AbortSignal,
): Promise<void> {
  try {
    await hold(id, signal);
    // The user went elsewhere: leave it to a tab that shows its conversation.
    if (signal.aborted) return release(id);
    const record = await readHeld(id);
    if (record) onReleased(record);
  } catch (cause) {
    if (!signal.aborted)
      console.warn('[voice] Could not take over a recording of another tab:', cause);
  }
}

export const voiceClipRecords: VoiceClipRecords = {
  async load(scope, onReleased, signal) {
    const saved = await run<VoiceClipRecord[]>('readonly', (store) => store.getAll());
    const records: VoiceClipRecord[] = [];
    for (const { id } of saved.filter((record) => record.scope === scope)) {
      if (held.has(id)) continue;
      if (!(await hold(id))) {
        void awaitRelease(id, onReleased, signal);
        continue;
      }
      const record = await readHeld(id);
      if (record) records.push(record);
    }
    return records;
  },
  async save(record) {
    await hold(record.id);
    await run('readwrite', (store) => store.put(record));
  },
  async remove(id) {
    await run('readwrite', (store) => store.delete(id));
    release(id);
  },
};
