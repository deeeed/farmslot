import { existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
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

/** The archive root or a run's directory in it must not lead somewhere else. */
const isRealArchive = (root: string, runId: string): boolean =>
  path.isAbsolute(root) &&
  // Resolved: with a trailing slash, lstat follows a link.
  [path.resolve(root), path.join(root, runId)].every((directory) =>
    lstatSync(directory, { throwIfNoEntry: false })?.isDirectory(),
  );

/** What a purge still needs to know about a run whose record is gone. */
export interface RunDeletionNote {
  deletedAt: string;
  familyId: string;
}

/**
 * Note in a run's archive that its record was deleted on purpose. Only then may a purge treat the
 * missing record as "nobody needs this": without the note it can also mean a wrong run store.
 */
export async function markArchivedRunDeleted(
  root: string,
  runId: string,
  familyId: string,
): Promise<void> {
  if (!isRealArchive(root, runId) || readRunDeletion(root, runId)) return;
  const note: RunDeletionNote = { deletedAt: new Date().toISOString(), familyId };
  await writeFile(runDeletedMarker(root, runId), JSON.stringify(note), { flag: 'wx' });
}

function isRunDeletionNote(value: unknown): value is RunDeletionNote {
  if (typeof value !== 'object' || value === null) return false;
  const { deletedAt, familyId }: { deletedAt?: unknown; familyId?: unknown } = value;
  return (
    typeof deletedAt === 'string' &&
    !Number.isNaN(Date.parse(deletedAt)) &&
    typeof familyId === 'string' &&
    familyId !== ''
  );
}

/** The note `markArchivedRunDeleted` left, or undefined. One that is not a valid note throws. */
export function readRunDeletion(root: string, runId: string): RunDeletionNote | undefined {
  const marker = runDeletedMarker(root, runId);
  if (!isRealArchive(root, runId) || !lstatSync(marker, { throwIfNoEntry: false })?.isFile())
    return undefined;
  const note: unknown = JSON.parse(readFileSync(marker, 'utf8'));
  if (!isRunDeletionNote(note)) throw new Error(`${marker} is not a run deletion note`);
  return note;
}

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
  /**
   * Keeps runs from being admitted while a decision is made and carried out. False when an
   * admission was already under way, so `operation` did not run.
   */
  fence: (operation: () => Promise<void>) => Promise<boolean>;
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
  /** Set when an interrupted purge left it detached: only a dry run, which cannot restore it, sees one. */
  detached?: true;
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
    if (!directory) continue;
    if (await isDirectory(directory)) expired.push({ entry, directory });
    // The next purge restores an undecided generation and decides it again, so it is named here.
    else if (entry.state !== 'purged' && (await isDirectory(detachedPath(directory))))
      expired.push({ entry, directory, detached: true });
  }
  return expired;
}

const detachedPath = (directory: string) =>
  path.join(path.dirname(directory), `${PURGING}${path.basename(directory)}`);

/** Record the detached entries as purged, then delete them. */
async function removeDetached(
  root: string,
  key: string,
  detached: readonly ExpiredEntry[],
  now: number,
): Promise<void> {
  if (!detached.length) return;
  await saveManifest(storageArchiveManifest(root, key), {
    runId: key,
    entries: detached.map(({ entry }) => ({
      ...entry,
      state: 'purged',
      purgedAt: entry.purgedAt ?? new Date(now).toISOString(),
    })),
  });
  for (const { directory } of detached)
    await rm(detachedPath(directory), { recursive: true, force: true });
}

/** Put back whatever is detached of `entries`. */
function restoreDetached(entries: readonly ExpiredEntry[]): void {
  for (const { directory } of entries)
    if (existsSync(detachedPath(directory))) renameSync(detachedPath(directory), directory);
}

/** Settle what a stopped gateway left detached: recorded as purged goes, the rest goes back. */
async function recoverDetached(root: string, key: string, now: number): Promise<void> {
  const recorded: ExpiredEntry[] = [];
  for (const entry of await readEntries(root, key)) {
    const directory = generationDirectory(root, key, entry);
    if (!directory || !(await isDirectory(detachedPath(directory)))) continue;
    if (entry.state === 'purged') recorded.push({ entry, directory });
    else renameSync(detachedPath(directory), directory);
  }
  await removeDetached(root, key, recorded, now);
}

async function purgeKey(
  options: ArchivePurgeOptions,
  key: string,
  now: number,
): Promise<{ purged?: RunArchivePurge['purged'][number]; held?: string }> {
  const { archiveRoot } = options;
  if (!options.dryRun) await recoverDetached(archiveRoot, key, now);
  const expired = await expiredEntries(options, key, now);
  if (!expired.length) return {};
  const sizes = new Map<ExpiredEntry, number>();
  for (const item of expired)
    sizes.set(item, await diskBytes(item.detached ? detachedPath(item.directory) : item.directory));
  let gone = expired;
  let held: string | undefined;
  /** Ask again about what is left in `gone`; `settle` acts on the answer before anything awaits. */
  const decide = async (settle: (kept: ExpiredEntry[]) => void = () => {}) => {
    const holds = await options.holds(
      SLOT_SCAFFOLDING.test(key) ? undefined : key,
      gone.map(({ entry }) => entry),
    );
    const { run, referenced } = holds();
    const kept = gone.filter(({ entry }) => run || referenced.has(entry));
    gone = gone.filter((item) => !kept.includes(item));
    held ??= run ?? (referenced.size ? 'referenced by another run' : undefined);
    settle(kept);
  };
  if (options.dryRun) await decide();
  else {
    /** A purge that fails before its decision is final leaves nothing detached. */
    const undoOnError = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        restoreDetached(expired);
        throw error;
      }
    };
    // Undone inside the fence, before a run can be admitted, and again if the fence itself fails.
    const entered = await undoOnError(() =>
      options.fence(() =>
        undoOnError(async () => {
          await decide(() => {
            for (const { directory } of gone) renameSync(directory, detachedPath(directory));
          });
          // Slot rows were read before the renames. Read them again: a run that took a slot by then
          // gets its storage back, and one that takes it later comes after the purge.
          if (gone.length) await decide(restoreDetached);
        }),
      ),
    );
    if (!entered) return { held: 'a review workspace is being admitted' };
    await removeDetached(archiveRoot, key, gone, now);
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
export async function purgeStorageArchives(request: ArchivePurgeOptions): Promise<RunArchivePurge> {
  if (!path.isAbsolute(request.archiveRoot))
    throw new Error(`Run archive root must be an absolute directory: '${request.archiveRoot}'`);
  const options = { ...request, archiveRoot: path.resolve(request.archiveRoot) };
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
