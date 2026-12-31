import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RunArchivePurge } from '@farmslot/protocol';

import { diskBytes } from './retention.js';
import {
  type ArchivedStorageEntry,
  archiveFinishes,
  assertArchiveRoot,
  isArchiveEntry,
  saveManifest,
  serializeArchiveOperation,
  type StorageArchiveManifest,
  storageArchiveManifest,
} from './storage-archive.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLOT_SCAFFOLDING = /^slot-scaffolding-[A-Za-z0-9_-]+$/;

const RUN_DELETED_MARKER = 'run-deleted';

const runDeletedMarker = (root: string, runId: string) =>
  path.join(path.dirname(storageArchiveManifest(root, runId)), RUN_DELETED_MARKER);

/**
 * Note in a run's archive that its record was deleted on purpose. Only then may a purge treat the
 * missing record as "nobody needs this": without the note it can also mean a wrong run store.
 */
export async function markArchivedRunDeleted(root: string, runId: string): Promise<void> {
  if (existsSync(storageArchiveManifest(root, runId)))
    await writeFile(runDeletedMarker(root, runId), `${new Date().toISOString()}\n`);
}

export const isArchivedRunDeleted = (root: string, runId: string): boolean =>
  existsSync(runDeletedMarker(root, runId));

export interface ArchivePurgeOptions {
  archiveRoot: string;
  /** Archived storage older than this is removed. */
  maxAgeMs: number;
  now?: number;
  dryRun: boolean;
  /**
   * Why a run's archived storage stays, or undefined. Asked with one run id, then again right
   * before its bytes go, so a run that came back into use since keeps them.
   */
  holdRun: (runId: string) => Promise<string | undefined>;
  /** Whether a run that is itself held names this storage, archived under another run. */
  isReferenced: (entry: Pick<ArchivedStorageEntry, 'store' | 'source'>) => Promise<boolean>;
}

/**
 * The directory `stageStoragePaths` made for one archived path: `<root>/<key>/<generation>`. It is
 * built from the root in use, never from the recorded prefix, which can name a volume the archive
 * has since moved off.
 */
function generationDirectory(
  root: string,
  key: string,
  entry: ArchivedStorageEntry,
): string | undefined {
  const parts = entry.destination.split(path.sep);
  const at = parts.findIndex((part, index) => part === key && UUID.test(parts[index + 1] ?? ''));
  return at < 0 ? undefined : path.join(root, key, parts[at + 1]!);
}

async function isDirectory(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

interface ExpiredEntry {
  entry: ArchivedStorageEntry;
  directory: string;
}

async function expiredEntries(
  options: ArchivePurgeOptions,
  key: string,
  now: number,
): Promise<ExpiredEntry[]> {
  const file = storageArchiveManifest(options.archiveRoot, key);
  if (!existsSync(file)) return [];
  const manifest: StorageArchiveManifest = JSON.parse(await readFile(file, 'utf8'));
  const expired: ExpiredEntry[] = [];
  for (const entry of manifest.entries) {
    if (!isArchiveEntry(entry) || !entry.completedAt) continue;
    // An unreadable time compares false, so its storage stays.
    if (!(now - Date.parse(entry.completedAt) >= options.maxAgeMs)) continue;
    const directory = generationDirectory(options.archiveRoot, key, entry);
    // Already purged, or restored by an operator.
    if (directory && (await isDirectory(directory))) expired.push({ entry, directory });
  }
  return expired;
}

async function purgeKey(
  options: ArchivePurgeOptions,
  key: string,
  now: number,
): Promise<{ purged?: RunArchivePurge['purged'][number]; held?: string }> {
  const hold = async () => (SLOT_SCAFFOLDING.test(key) ? undefined : options.holdRun(key));
  const expired = await expiredEntries(options, key, now);
  if (!expired.length) return {};
  const held = await hold();
  if (held) return { held };
  let entries = 0;
  let bytes = 0;
  let referenced = false;
  for (const { entry, directory } of expired) {
    if (await options.isReferenced(entry)) {
      referenced = true;
      continue;
    }
    const size = await diskBytes(directory);
    if (!options.dryRun) {
      const heldNow = await hold();
      if (heldNow)
        return { held: heldNow, ...(entries ? { purged: { key, entries, bytes } } : {}) };
      // Recorded first: a purge cut short leaves the directory, and the next pass finishes it.
      await saveManifest(storageArchiveManifest(options.archiveRoot, key), {
        runId: key,
        entries: [{ ...entry, state: 'purged', purgedAt: new Date(now).toISOString() }],
      });
      await rm(directory, { recursive: true, force: true });
    }
    entries++;
    bytes += size;
  }
  return {
    ...(entries ? { purged: { key, entries, bytes } } : {}),
    ...(referenced ? { held: 'referenced by another run' } : {}),
  };
}

/** Whether `key` holds archived paths of its own, read without opening its manifest. */
async function hasGenerations(root: string, key: string): Promise<boolean> {
  return (await readdir(path.join(root, key))).some((name) => UUID.test(name));
}

/**
 * Remove archived run storage and orphan slot scaffolding older than `maxAgeMs`. The manifest stays
 * with each purged entry marked, so a run's `Storage archive` link still says what happened. Other
 * tenants of the root (bundle media and records retained bundles still read) are never touched.
 */
export async function purgeStorageArchives(options: ArchivePurgeOptions): Promise<RunArchivePurge> {
  const now = options.now ?? Date.now();
  const result: RunArchivePurge = { purged: [], held: {}, failed: [] };
  if (!(await isDirectory(options.archiveRoot)))
    return { ...result, skipped: `No run archive at ${options.archiveRoot}` };
  if (!options.dryRun) await assertArchiveRoot(options.archiveRoot);
  for (const entry of await readdir(options.archiveRoot, { withFileTypes: true })) {
    const key = entry.name;
    if (!entry.isDirectory() || !(UUID.test(key) || SLOT_SCAFFOLDING.test(key))) continue;
    try {
      if (!(await hasGenerations(options.archiveRoot, key))) continue;
      await serializeArchiveOperation(
        archiveFinishes,
        storageArchiveManifest(options.archiveRoot, key),
        async () => {
          const { purged, held } = await purgeKey(options, key, now);
          if (purged) result.purged.push(purged);
          if (held) result.held[held] = (result.held[held] ?? 0) + 1;
        },
      );
    } catch (error) {
      result.failed.push(`${key}: ${(error as Error).message}`);
    }
  }
  return result;
}
