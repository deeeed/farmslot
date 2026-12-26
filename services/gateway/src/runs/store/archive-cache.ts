import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { parseRunRecordFile } from '@farmslot/run-bundle';

import { coolFinishedRun } from './cold-values.js';
import { normalizePersistedRun } from './normalize.js';
import { archivedRunsDirectory, quarantineDirectory, runRecordPath } from './paths.js';
import { getAllRuns, getRun } from './state.js';

/**
 * Archived runs leave the live map but stay durable on disk, so any projection
 * that claims historical lineage must read them too — archiving is exactly the
 * "outside the current page" case. Cached because roadmap delivery reads this per
 * request; every archive write (`archiveRun`, a retained mutation, `deleteArchivedRun`) updates
 * its one record.
 * `deleteRun` unlinks from `runsDirectory()` and never touches the archive directory.
 */
let archivedRunsCache: Run[] | null = null;
const archivedRunsById = new Map<string, Run>();
/**
 * Bumped on every archive write so a union of live and archived runs that awaited across one
 * retries, instead of missing a run that moved between the two halves meanwhile.
 */
let archivedRunsGeneration = 0;
/** The one scan of the archive directory in flight; concurrent cold readers share it. */
let archivedRunsScan: Promise<Run[]> | null = null;
/**
 * Archive records written while a scan is in flight (null: deleted). The scan may have read a
 * file before or after its write, so the scan's result takes these on top when it lands.
 */
const archivedRunWrites = new Map<string, Run | null>();

/** An archive file's record as every reader sees it: parsed, then the live load's migrations. */
function archivedRunRecord(file: string, raw: string): Run | null {
  const archived = parseRunRecordFile(file, raw);
  // Same migrations as the live load. Without them a pre-backfill archive keeps
  // a missing familyId and every such run groups under one undefined family,
  // merging lineage across unrelated backlog items.
  if (archived) {
    normalizePersistedRun(archived);
    coolFinishedRun(archived);
  }
  return archived;
}

function withArchivedRunWrite(cached: Run[], id: string, record: Run | null): Run[] {
  const kept = cached.filter((run) => run.id !== id);
  return record ? [...kept, record] : kept;
}

/**
 * One archive file was written (its exact JSON) or deleted (null). The cache takes that one
 * record instead of being dropped: the next read does not parse the whole archive again.
 */
export function recordArchivedRunWrite(id: string, raw: string | null): void {
  // A file that is not a run record is skipped by a scan, so it has no entry here either.
  const record = raw === null ? null : archivedRunRecord(`${id}.json`, raw);
  archivedRunsGeneration++;
  if (archivedRunsCache) {
    archivedRunsCache = withArchivedRunWrite(archivedRunsCache, id, record);
    if (record) archivedRunsById.set(id, record);
    else archivedRunsById.delete(id);
  } else if (archivedRunsScan) archivedRunWrites.set(id, record);
  // With neither a cache nor a scan, the next scan reads the file itself.
}

/** One archive file was deleted: drop only that run, so no reader rescans the archive. */
export function evictArchivedRun(id: string): void {
  recordArchivedRunWrite(id, null);
}

/**
 * Forget the cached archive so the next read scans the directory again. The store updates its
 * cache on its own writes; this is for an archive directory changed by something else.
 */
export function forgetArchivedRuns(): void {
  archivedRunsGeneration++;
  archivedRunsCache = null;
  archivedRunsById.clear();
  // A scan already in flight may predate the outside change: let it finish for its waiters,
  // but do not let it become the cache.
  archivedRunsScan = null;
  archivedRunWrites.clear();
}

async function scanArchivedRuns(): Promise<Run[]> {
  let files: string[];
  try {
    files = await readdir(archivedRunsDirectory());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const loaded: Run[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const filePath = path.join(archivedRunsDirectory(), file);
    try {
      const archived = archivedRunRecord(file, await readFile(filePath, 'utf-8'));
      if (!archived) {
        console.warn(`[run-store] skipping non-run archive file ${file}`);
        continue;
      }
      loaded.push(archived);
    } catch (err) {
      // One unreadable archive record must not blind every lineage read. Skipping
      // it is explicit recovery: the file stays on disk for inspection. A file deleted
      // between the listing and its read lands here too.
      console.warn(
        `[run-store] skipping unreadable archived run ${file}: ${(err as Error).message.slice(0, 200)}`,
      );
    }
  }
  return loaded;
}

/**
 * The first call after startup reads and parses every file in the archive directory, once:
 * concurrent callers share that scan. Later calls are served from the cache.
 */
export async function getArchivedRuns(): Promise<Run[]> {
  if (archivedRunsCache) return archivedRunsCache;
  if (archivedRunsScan) return archivedRunsScan;
  const scan: Promise<Run[]> = scanArchivedRuns().then(
    (loaded) => {
      // A scan the store has since forgotten answers its waiters but is not the cache.
      if (archivedRunsScan !== scan) return loaded;
      let cached = loaded;
      for (const [id, record] of archivedRunWrites)
        cached = withArchivedRunWrite(cached, id, record);
      archivedRunWrites.clear();
      archivedRunsScan = null;
      for (const run of cached) archivedRunsById.set(run.id, run);
      archivedRunsCache = cached;
      return cached;
    },
    (error: unknown) => {
      // A failed scan caches nothing; the next reader scans again and sees the same failure.
      if (archivedRunsScan === scan) {
        archivedRunWrites.clear();
        archivedRunsScan = null;
      }
      throw error;
    },
  );
  archivedRunsScan = scan;
  return scan;
}

/**
 * Live runs unioned with archived ones, deduped by id with the live record winning.
 * A background persist racing `archiveRun` can recreate `runs/<id>.json` after the
 * archive copy is written, so after a restart the same id loads from both directories.
 * Concatenating without dedup double-counts run families and clears `archivedOnly`.
 */
export async function getAllRunsWithArchived(): Promise<Run[]> {
  for (;;) {
    const generation = archivedRunsGeneration;
    const byId = new Map<string, Run>();
    for (const run of await getArchivedRuns()) byId.set(run.id, run);
    for (const run of getAllRuns()) byId.set(run.id, run);
    if (generation !== archivedRunsGeneration) continue;
    return [...byId.values()];
  }
}

/** Synchronous admission checks fail closed until an archived record has been loaded. */
export function getCachedRunWithArchived(id: string): Run | undefined {
  return getRun(id) ?? archivedRunsById.get(id);
}

/** Quarantined run ids (`<id>-<ms>.json`), rebuilt only when the directory changes. */
let quarantinedIds: { mtimeMs: number; ids: Set<string> } | undefined;

/** Undefined when the quarantine directory cannot be read: nothing can then be shown absent. */
async function quarantinedRunIds(): Promise<ReadonlySet<string> | undefined> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(quarantineDirectory())).mtimeMs;
  } catch (error) {
    // No quarantine directory means nothing was ever quarantined.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    return undefined;
  }
  if (quarantinedIds?.mtimeMs !== mtimeMs) {
    let files: string[];
    try {
      files = await readdir(quarantineDirectory());
    } catch {
      // An unreadable listing proves nothing; the caller keeps the record possibly present.
      return undefined;
    }
    const ids = new Set(files.flatMap((file) => /^(.+)-\d+\.json$/.exec(file)?.slice(1) ?? []));
    quarantinedIds = { mtimeMs, ids };
  }
  return quarantinedIds.ids;
}

/**
 * Whether no record of `id` exists: not live, and no live, archived or quarantined file. A
 * lookup miss alone is not absence, since an archive scan skips records it cannot read.
 */
export async function runRecordAbsent(id: string): Promise<boolean> {
  if (getRun(id)) return false;
  for (const file of [runRecordPath(id), path.join(archivedRunsDirectory(), `${id}.json`)]) {
    try {
      await stat(file);
      return false;
    } catch (error) {
      // Only a missing file shows absence; any other failure leaves the record possibly present.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  const quarantined = await quarantinedRunIds();
  return quarantined !== undefined && !quarantined.has(id) && !getRun(id);
}

/** Read historical authority without making archived runs eligible for execution. */
export async function getRunWithArchived(id: string): Promise<Run | undefined> {
  const live = getRun(id);
  if (live) return live;
  const loaded = await getArchivedRuns();
  // The cache is indexed by id; only a scan the store has since forgotten needs a search.
  const archived =
    loaded === archivedRunsCache ? archivedRunsById.get(id) : loaded.find((run) => run.id === id);
  return getRun(id) ?? archived;
}
