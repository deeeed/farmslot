import { existsSync, lstatSync, renameSync } from 'node:fs';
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
/** A run id: a uuid, or the `ref-` id a reference-only bundle import gives its run. */
const RUN_KEY = new RegExp(`${UUID.source}|^ref-[A-Za-z0-9_-]{1,8}-[0-9a-f]{12}$`);
const SLOT_SCAFFOLDING = /^slot-scaffolding-[A-Za-z0-9_-]+$/;
/** A generation taken out of the archive and not yet deleted. */
const PURGING = '.purging-';

const RUN_DELETED_MARKER = 'run-deleted';

const runDeletedMarker = (root: string, runId: string) =>
  path.join(path.dirname(storageArchiveManifest(root, runId)), RUN_DELETED_MARKER);

/**
 * Note in a run's archive that its record was deleted on purpose. Only then may a purge treat the
 * missing record as "nobody needs this": without the note it can also mean a wrong run store.
 */
export async function markArchivedRunDeleted(root: string, runId: string): Promise<void> {
  const marker = runDeletedMarker(root, runId);
  // Neither the archive directory nor the note may lead somewhere else.
  if (!(await isDirectory(path.dirname(marker))) || isArchivedRunDeleted(root, runId)) return;
  await writeFile(marker, `${new Date().toISOString()}\n`, { flag: 'wx' });
}

export const isArchivedRunDeleted = (root: string, runId: string): boolean =>
  Boolean(lstatSync(runDeletedMarker(root, runId), { throwIfNoEntry: false })?.isFile());

/** Why a run's archive stays as a whole, or which of its entries another run still needs. */
export interface ArchiveHolds {
  run?: string;
  referenced: ReadonlySet<ArchivedStorageEntry>;
}

export interface ArchivePurgeOptions {
  archiveRoot: string;
  /** Archived storage older than this is removed. */
  maxAgeMs: number;
  now?: number;
  dryRun: boolean;
  /** Keeps runs from being admitted while a decision is made and carried out. */
  fence: (operation: () => Promise<void>) => Promise<void>;
  /**
   * Reads what needs awaiting for these entries, and returns the decision itself: synchronous and
   * made from the runs as they are when it is called, so nothing can change before the storage goes.
   */
  holds: (
    runId: string | undefined,
    entries: readonly ArchivedStorageEntry[],
  ) => Promise<() => ArchiveHolds>;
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

async function readEntries(root: string, key: string): Promise<ArchivedStorageEntry[]> {
  const file = storageArchiveManifest(root, key);
  if (!existsSync(file)) return [];
  const manifest: StorageArchiveManifest = JSON.parse(await readFile(file, 'utf8'));
  return manifest.entries.filter(isArchiveEntry);
}

async function expiredEntries(
  options: ArchivePurgeOptions,
  key: string,
  now: number,
): Promise<ExpiredEntry[]> {
  const expired: ExpiredEntry[] = [];
  for (const entry of await readEntries(options.archiveRoot, key)) {
    // An unreadable time compares false, so its storage stays.
    if (!entry.completedAt || !(now - Date.parse(entry.completedAt) >= options.maxAgeMs)) continue;
    const directory = generationDirectory(options.archiveRoot, key, entry);
    // Already purged, or restored by an operator.
    if (directory && (await isDirectory(directory))) expired.push({ entry, directory });
  }
  return expired;
}

/** Delete what a decision already took out of the archive, now or before the gateway stopped. */
async function removeDetached(root: string, key: string, now: number): Promise<void> {
  const detached = (await readdir(path.join(root, key))).filter(
    (name) => name.startsWith(PURGING) && UUID.test(name.slice(PURGING.length)),
  );
  if (!detached.length) return;
  const generations = new Set(detached.map((name) => name.slice(PURGING.length)));
  const entries = (await readEntries(root, key)).filter((entry) => {
    const directory = generationDirectory(root, key, entry);
    return directory !== undefined && generations.has(path.basename(directory));
  });
  await saveManifest(storageArchiveManifest(root, key), {
    runId: key,
    entries: entries.map((entry) => ({
      ...entry,
      state: 'purged',
      purgedAt: entry.purgedAt ?? new Date(now).toISOString(),
    })),
  });
  for (const name of detached)
    await rm(path.join(root, key, name), { recursive: true, force: true });
}

async function purgeKey(
  options: ArchivePurgeOptions,
  key: string,
  now: number,
): Promise<{ purged?: RunArchivePurge['purged'][number]; held?: string }> {
  const { archiveRoot } = options;
  if (!options.dryRun) await removeDetached(archiveRoot, key, now);
  const expired = await expiredEntries(options, key, now);
  if (!expired.length) return {};
  const sizes = new Map<ExpiredEntry, number>();
  for (const item of expired) sizes.set(item, await diskBytes(item.directory));
  let gone: ExpiredEntry[] = [];
  let held: string | undefined;
  const decide = async (remove: boolean) => {
    const holds = await options.holds(
      SLOT_SCAFFOLDING.test(key) ? undefined : key,
      expired.map(({ entry }) => entry),
    );
    // From here to the last rename nothing awaits, so no run can come back into use in between.
    const { run, referenced } = holds();
    gone = run ? [] : expired.filter(({ entry }) => !referenced.has(entry));
    held = run ?? (referenced.size ? 'referenced by another run' : undefined);
    if (remove)
      for (const { directory } of gone)
        renameSync(
          directory,
          path.join(path.dirname(directory), `${PURGING}${path.basename(directory)}`),
        );
  };
  if (options.dryRun) await decide(false);
  else {
    await options.fence(() => decide(true));
    await removeDetached(archiveRoot, key, now);
  }
  const bytes = gone.reduce((total, item) => total + sizes.get(item)!, 0);
  return {
    ...(gone.length ? { purged: { key, entries: gone.length, bytes } } : {}),
    ...(held ? { held } : {}),
  };
}

/** Whether `key` holds archived paths of its own, read without opening its manifest. */
async function hasGenerations(root: string, key: string): Promise<boolean> {
  return (await readdir(path.join(root, key))).some(
    (name) => UUID.test(name) || name.startsWith(PURGING),
  );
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
    if (!entry.isDirectory() || !(RUN_KEY.test(key) || SLOT_SCAFFOLDING.test(key))) continue;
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
