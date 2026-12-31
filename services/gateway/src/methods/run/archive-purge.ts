import type { Run, RunArchivePurge } from '@farmslot/protocol';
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
  purgeStorageArchives,
  readRunDeletion,
} from '../../runs/storage-archive-purge.js';
import {
  getAllRuns,
  getAllRunsWithArchived,
  getArchivedRuns,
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
  let pass: Promise<RunRetentionContext> | undefined;
  let readers: { archived: readonly Run[]; byIdentity: ReaderIndex } | undefined;
  return purgeStorageArchives({
    archiveRoot: roots.archiveRoot,
    maxAgeMs: days * DAY_MS,
    now: options.now,
    dryRun: options.dryRun,
    // The same admission locks a retention move takes, one archive at a time.
    fence: async (operation) => {
      let entered = false;
      await deps.withBundleLock(async () => {
        // Skips its callback while a review workspace is being admitted.
        await reclaimReviewWorkspaceStorage(async () => {
          entered = true;
          await operation();
          return [];
        });
      });
      return entered;
    },
    holds: async (runId, entries) => {
      const context = await (pass ??= getAllRunsWithArchived().then((runs) =>
        retentionContext(runs, options.now, deps),
      ));
      const archived = await getArchivedRuns();
      // The store replaces this list on every archive write, so a run archived since is read too.
      if (readers?.archived !== archived)
        readers = { archived, byIdentity: indexReaders(archived, roots) };
      return archiveHolds(runId, entries, roots, { context, archived: readers.byIdentity }, deps);
    },
  });
}

type ReaderIndex = Map<string, Set<string>>;

/** The ids of `runs` naming each storage identity. */
function indexReaders(
  runs: readonly Run[],
  roots: RunRetentionRoots,
  wanted?: ReadonlySet<string>,
): ReaderIndex {
  const readers: ReaderIndex = new Map();
  for (const run of runs)
    for (const identity of runStorageIdentities(run, roots)) {
      if (wanted && !wanted.has(identity)) continue;
      const ids = readers.get(identity) ?? new Set();
      readers.set(identity, ids.add(run.id));
    }
  return readers;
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
  { context, archived }: { context: RunRetentionContext; archived: ReaderIndex },
  deps: ArchivePurgeDeps,
): Promise<() => ArchiveHolds> {
  const identityOf = (entry: ArchivedStorageEntry) => storageIdentity(entry.store, entry.source);
  const wanted = new Set(entries.map(identityOf));
  const live = indexReaders(getAllRuns(), roots, wanted);
  // `live` stays in use below: one of these runs may be archived before the decision.
  const known = (identity: string) => [
    ...(archived.get(identity) ?? []),
    ...(live.get(identity) ?? []),
  ];
  const slotHeld = new Map<string, boolean>();
  for (const id of new Set([...(runId ? [runId] : []), ...[...wanted].flatMap(known)])) {
    const run = await getRunWithArchived(id);
    slotHeld.set(id, Boolean(run) && (await deps.holdsSlot(run!)));
  }
  return () => {
    const liveNow = getAllRuns();
    const sources = indexActiveSources(liveNow, context);
    const hold = (id: string): string | undefined => {
      const run = getCachedRunWithArchived(id);
      if (run) {
        const held = currentRetentionHold(run, context, sources);
        if (held) return held;
      }
      return slotHeld.get(id) === false ? undefined : 'holds its slot';
    };
    const own = (id: string): string | undefined => {
      if (getCachedRunWithArchived(id)) return hold(id);
      const deleted = readRunDeletion(roots.archiveRoot, id);
      if (!deleted) return 'no run record in this store';
      // Its record is gone, but a run that still reads it names it or its family.
      return (
        sources.reviewPriors.get(id) ??
        (deleted.familyId && sources.followUps.has(deleted.familyId)
          ? 'inherited by an unsettled follow-up'
          : undefined)
      );
    };
    const readersNow = indexReaders(liveNow, roots, wanted);
    const isRead = (entry: ArchivedStorageEntry) => {
      const identity = identityOf(entry);
      return [...known(identity), ...(readersNow.get(identity) ?? [])].some(
        (id) => id !== runId && hold(id),
      );
    };
    return {
      run: runId === undefined ? undefined : own(runId),
      referenced: new Set(entries.filter(isRead)),
    };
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
