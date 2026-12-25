import {
  nativeAttachmentKindForMime,
  normalizeNativeAttachmentMime,
  sanitizeNativeAttachmentFilename,
} from '@farmslot/protocol';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../utils/storage.js';

import type { DraftNativeAttachment } from './native-attachments.js';

const STORE = 'files';
const listKey = (key: string) => `${key}:files`;
const fileKey = (key: string, id: string) => `${key}|${id}`;

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('farmslot-composer-files', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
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

/** Lists the files at once, so a reload knows their places before it has read them back. */
export function saveDraftFiles(
  key: string,
  previous: readonly DraftNativeAttachment[],
  next: readonly DraftNativeAttachment[],
): void {
  if (typeof indexedDB === 'undefined') return;
  const isFile = (item: DraftNativeAttachment) => item.pastedText === undefined;
  const prevFiles = previous.filter(isFile);
  const files = next.filter(isFile);
  // A paste-only update has no file changes and must not clear files held in storage mid-handoff.
  if (!prevFiles.length && !files.length) return;
  const list = files.map(({ attachmentId, filename, mimeType, byteLength }) => ({
    attachmentId,
    filename,
    mimeType,
    byteLength,
  }));
  if (list.length) safeLsSet(listKey(key), JSON.stringify(list));
  else safeLsRemove(listKey(key));

  const before = new Map(prevFiles.map((item) => [item.attachmentId, item.file]));
  const writes: Promise<unknown>[] = [];
  for (const { attachmentId, file, stored } of files) {
    if (!stored && before.get(attachmentId) !== file)
      writes.push(run('readwrite', (store) => store.put(file, fileKey(key, attachmentId))));
    before.delete(attachmentId);
  }
  for (const id of before.keys())
    writes.push(run('readwrite', (store) => store.delete(fileKey(key, id))));
  // The page still holds the file; only a reload would miss it, and its chip then says so.
  void Promise.all(writes).catch((cause: unknown) =>
    console.warn('[composer] could not store an attached file:', cause),
  );
}

/**
 * Persists `items` under `key` in one IndexedDB transaction and records its `:files` list only
 * after the transaction commits, so callers can safely retire a previous copy afterward.
 */
export async function commitDraftFiles(
  key: string,
  items: readonly DraftNativeAttachment[],
): Promise<boolean> {
  if (!key || typeof indexedDB === 'undefined') return true;
  const files = items.filter((item) => item.pastedText === undefined && !item.stored);
  if (!files.length) return true;
  try {
    const transaction = (await openDatabase()).transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    for (const { attachmentId, file } of files) store.put(file, fileKey(key, attachmentId));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } catch (cause: unknown) {
    console.warn('[composer] could not commit attached files:', cause);
    return false;
  }
  const list = files.map(({ attachmentId, filename, mimeType, byteLength }) => ({
    attachmentId,
    filename,
    mimeType,
    byteLength,
  }));
  return safeLsSet(listKey(key), JSON.stringify(list));
}

/** The files a reload left behind, each waiting for `readDraftFile`. */
export function loadDraftFiles(key: string): DraftNativeAttachment[] {
  const raw = typeof indexedDB === 'undefined' ? null : safeLsGet(listKey(key));
  if (!raw) return [];
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    // Not written by saveDraftFiles: it names no file to bring back.
    safeLsRemove(listKey(key));
    return [];
  }
  if (!Array.isArray(saved)) return [];
  return saved.flatMap((item: unknown): DraftNativeAttachment[] => {
    if (!item || typeof item !== 'object') return [];
    const attachmentId: unknown = Reflect.get(item, 'attachmentId');
    const name: unknown = Reflect.get(item, 'filename');
    const mime: unknown = Reflect.get(item, 'mimeType');
    const byteLength: unknown = Reflect.get(item, 'byteLength');
    if (typeof attachmentId !== 'string' || typeof name !== 'string') return [];
    const mimeType = normalizeNativeAttachmentMime(typeof mime === 'string' ? mime : '', name);
    if (!mimeType) return [];
    const filename = sanitizeNativeAttachmentFilename(name, mimeType);
    return [
      {
        attachmentId,
        file: new File([], filename, { type: mimeType }),
        filename,
        mimeType,
        kind: nativeAttachmentKindForMime(mimeType),
        byteLength: typeof byteLength === 'number' ? byteLength : 0,
        status: 'uploading',
        progress: 0,
        stored: 'restoring',
      },
    ];
  });
}

/** What replaces a restoring item: its file, or the reason it cannot be sent. */
export async function readDraftFile(
  key: string,
  item: DraftNativeAttachment,
): Promise<Partial<DraftNativeAttachment>> {
  let cause = 'Not kept through the reload. Remove it and attach it again.';
  try {
    const file: unknown = await run('readonly', (store) =>
      store.get(fileKey(key, item.attachmentId)),
    );
    if (file instanceof File) {
      return {
        file,
        byteLength: file.size,
        previewUrl: item.kind === 'image' ? URL.createObjectURL(file) : undefined,
        status: 'pending',
        stored: undefined,
      };
    }
  } catch (error) {
    cause = `Could not be read back: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { status: 'error', error: cause, stored: 'lost' };
}
