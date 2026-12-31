import type { RunArchivePurge } from '@farmslot/protocol';
import { runBundleRetentionSettings } from '@farmslot/run-bundle';

import { reclaimReviewWorkspaceStorage } from '../../review-workspaces/storage-use.js';
import { runBundleHome } from '../../run-completion/retained-artifacts.js';
import {
  DAY_MS,
  type RunRetentionContext,
  type RunRetentionRoots,
  runStorageIdentities,
  storageIdentity,
} from '../../runs/retention.js';
import type { ArchivedStorageEntry } from '../../runs/storage-archive.js';
import {
  type ArchiveHolds,
  isArchivedRunDeleted,
  purgeStorageArchives,
} from '../../runs/storage-archive-purge.js';
import {
  getAllRuns,
  getAllRunsWithArchived,
  getCachedRunWithArchived,
  getRunWithArchived,
  shouldUseIsolatedRunsDir,
} from '../../runs/store.js';

import {
  currentRetentionHold,
  gatewayRetentionRoots,
  indexActiveSources,
  retentionContext,
  RUN_RETENTION_DEPS,
  type RunRetentionDeps,
} from './retention.js';

export interface ArchivePurgeDeps extends Pick<
  RunRetentionDeps,
  'holdsSlot' | 'openPrs' | 'projectRepo' | 'retentionDays' | 'withBundleLock'
> {
  /** Days archived storage is kept; 0 keeps it forever. */
  archiveRetentionDays: () => number;
}

export const ARCHIVE_PURGE_DEPS: ArchivePurgeDeps = {
  ...RUN_RETENTION_DEPS,
  archiveRetentionDays: () => runBundleRetentionSettings(runBundleHome()).archiveRetentionDays,
};

/**
 * Remove run storage archived longer than `archiveRetentionDays` ago (ADR-039 Amendment 13). The
 * rules that keep a run's storage in place keep its archive too: not ended, `keep` tag, open or
 * unknown PR, read by an unsettled run, or holding its slot. An archive whose run this store does
 * not know stays too, unless the run was deleted here: the store may be the wrong one.
 */
export async function purgeRunArchives(
  options: { dryRun: boolean; now?: number; roots?: RunRetentionRoots },
  deps: ArchivePurgeDeps = ARCHIVE_PURGE_DEPS,
): Promise<RunArchivePurge> {
  const none = { purged: [], held: {}, failed: [] };
  // A sandbox gateway reads the owning gateway's stores and never removes from them.
  if (process.env.FARMSLOT_SANDBOX_HOME)
    return { ...none, skipped: 'Sandbox gateways do not purge archives' };
  // The run store is a test's own, but the default archive root would be the machine's real one.
  if (!options.roots && shouldUseIsolatedRunsDir(process.env, process.argv))
    return { ...none, skipped: 'Isolated run stores do not purge the default archive' };
  const days = deps.archiveRetentionDays();
  if (days === 0) return { ...none, skipped: 'archiveRetentionDays is 0: archives are kept' };
  const roots = options.roots ?? (await gatewayRetentionRoots());
  // Read once, and only when something has expired: it lists every repository's open PRs.
  let pass: Promise<ReaderIndex> | undefined;
  return purgeStorageArchives({
    archiveRoot: roots.archiveRoot,
    maxAgeMs: days * DAY_MS,
    now: options.now,
    dryRun: options.dryRun,
    // The same admission locks a retention move takes, one archive at a time.
    fence: (operation) =>
      deps.withBundleLock(async () => {
        await reclaimReviewWorkspaceStorage(async () => {
          await operation();
          return [];
        });
      }),
    holds: async (runId, entries) =>
      archiveHolds(
        runId,
        entries,
        roots,
        await (pass ??= readerIndex(options.now, roots, deps)),
        deps,
      ),
  });
}

interface ReaderIndex {
  context: RunRetentionContext;
  /** Runs naming each storage identity, by id: their records are read again for every decision. */
  readers: Map<string, Set<string>>;
}

async function readerIndex(
  now: number | undefined,
  roots: RunRetentionRoots,
  deps: ArchivePurgeDeps,
): Promise<ReaderIndex> {
  const runs = await getAllRunsWithArchived();
  const readers: ReaderIndex['readers'] = new Map();
  for (const run of runs)
    for (const identity of runStorageIdentities(run, roots)) {
      const ids = readers.get(identity) ?? new Set();
      readers.set(identity, ids.add(run.id));
    }
  return { context: await retentionContext(runs, now, deps), readers };
}

/**
 * Whether `runId` or any other run naming these entries still needs them. Slot rows are read here;
 * the returned decision reads the runs as they are when it is called. A run that started naming an
 * entry in between has no slot answer yet, so it keeps the storage.
 */
async function archiveHolds(
  runId: string | undefined,
  entries: readonly ArchivedStorageEntry[],
  roots: RunRetentionRoots,
  { context, readers }: ReaderIndex,
  deps: ArchivePurgeDeps,
): Promise<() => ArchiveHolds> {
  const wanted = new Map(
    entries.map((entry) => [entry, storageIdentity(entry.store, entry.source)]),
  );
  const identities = new Set(wanted.values());
  const readersNow = () => {
    const found = new Map([...identities].map((id) => [id, new Set(readers.get(id))]));
    for (const run of getAllRuns())
      for (const identity of runStorageIdentities(run, roots)) found.get(identity)?.add(run.id);
    return found;
  };
  const slotHeld = new Map<string, boolean>();
  for (const id of new Set([
    ...(runId ? [runId] : []),
    ...[...readersNow().values()].flatMap((ids) => [...ids]),
  ])) {
    const run = await getRunWithArchived(id);
    slotHeld.set(id, Boolean(run) && (await deps.holdsSlot(run!)));
  }
  return () => {
    const sources = indexActiveSources(getAllRuns(), context);
    const hold = (id: string): string | undefined => {
      const run = getCachedRunWithArchived(id);
      if (run) {
        const held = currentRetentionHold(run, context, sources);
        if (held) return held;
      }
      return slotHeld.get(id) === false ? undefined : 'holds its slot';
    };
    const own =
      runId === undefined
        ? undefined
        : !getCachedRunWithArchived(runId) && !isArchivedRunDeleted(roots.archiveRoot, runId)
          ? 'no run record in this store'
          : hold(runId);
    const current = readersNow();
    const isRead = (entry: ArchivedStorageEntry) =>
      [...current.get(wanted.get(entry)!)!].some((id) => id !== runId && hold(id));
    return { run: own, referenced: new Set(entries.filter(isRead)) };
  };
}

/** The hourly purge: reports what it removed and never fails the retention turn. */
export async function archivePurgePass(
  purge: () => Promise<RunArchivePurge> = () => purgeRunArchives({ dryRun: false }),
): Promise<void> {
  try {
    const { purged, failed } = await purge();
    const bytes = purged.reduce((total, entry) => total + entry.bytes, 0);
    if (purged.length)
      console.log(
        `[run-retention] purged ${purged.length} expired archive(s) (${(bytes / 1e9).toFixed(2)} GB)`,
      );
    for (const failure of failed)
      console.error(`[run-retention] archive purge failed; retried next pass: ${failure}`);
  } catch (error) {
    console.error(`[run-retention] archive purge pass failed: ${(error as Error).message}`);
  }
}
