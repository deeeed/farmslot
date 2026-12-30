// Undelivered recordings in this browser's IndexedDB, so a reload or a crash does not lose one.
import type { VoiceClipRecord } from './voice-clip.js';

export interface VoiceClipRecords {
  /** The recordings no open tab holds. This tab holds them from now on. */
  load(): Promise<VoiceClipRecord[]>;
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

/** Holds a recording for this tab until it closes. False while another tab has it. */
function hold(id: string): Promise<boolean> {
  if (held.has(id)) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(lockName(id), { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(false);
        return new Promise<void>((release) => {
          held.set(id, release);
          resolve(true);
        });
      })
      .catch(reject);
  });
}

export const voiceClipRecords: VoiceClipRecords = {
  async load() {
    const ids = await run('readonly', (store) => store.getAllKeys());
    const records: VoiceClipRecord[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || held.has(id) || !(await hold(id))) continue;
      // Read after it is held: the tab that had it may have delivered it meanwhile.
      const record = await run<VoiceClipRecord | undefined>('readonly', (store) => store.get(id));
      if (record) records.push(record);
      else release(id);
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
