import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run, RunArchivePurge } from '@farmslot/protocol';
import { runBundleRetentionSettings, type RunBundleStore } from '@farmslot/run-bundle';

import { readSlotRunIds } from '../../core/index.js';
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
  runsDirectory,
  shouldUseIsolatedRunsDir,
} from '../../runs/store.js';
import { realStoragePath } from '../../runs/task-dir-paths.js';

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
  'openPrs' | 'projectRepo' | 'retentionDays' | 'withBundleLock'
> {
  /** Days archived storage is kept; 0 keeps it forever. */
  archiveRetentionDays: () => number;
  /** Every run any slot names now, whichever slot the run itself records. */
  slotRunIds: () => Promise<ReadonlySet<string>>;
}

export const ARCHIVE_PURGE_DEPS: ArchivePurgeDeps = {
  ...RUN_RETENTION_DEPS,
  archiveRetentionDays: () => runBundleRetentionSettings(runBundleHome()).archiveRetentionDays,
  slotRunIds: async () => {
    const ids = await readSlotRunIds();
    // Unlike a move, the purge cannot be undone, so unknown slot ownership keeps every archive.
    if (!ids) throw new Error('no slot status file, so slot ownership is unknown');
    return ids;
  },
};

/**
 * This gateway's roots. Opening the bundle store can create the local spool or finish an interrupted
 * migration, so a dry run reads the recorded pairing instead.
 */
export async function archivePurgeRoots(dryRun: boolean): Promise<RunRetentionRoots> {
  return dryRun ? gatewayRetentionRoots(readBundlePairing()) : gatewayRetentionRoots();
}

async function readBundlePairing(): Promise<RunBundleStore> {
  const file = path.join(runsDirectory(), 'bundle-store.json');
  const pairing: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!isBundlePairing(pairing)) throw new Error(`${file} is not a run bundle store pairing`);
  return pairing;
}

const isBundlePairing = (value: unknown): value is RunBundleStore =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  value.version === 1 &&
  'id' in value &&
  typeof value.id === 'string' &&
  'runsDir' in value &&
  typeof value.runsDir === 'string' &&
  'root' in value &&
  typeof value.root === 'string';

/**
 * Remove run storage archived longer than `archiveRetentionDays` ago (ADR-039 Amendment 13). The
 * rules that keep a run's storage in place keep its archive too: not ended, `keep` tag, open or
 * unknown PR, read by an unsettled run, or holding its slot. An archive whose run this store does
 * not know stays too, unless the run was deleted here: the store may be the wrong one.
 */
export async function purgeRunArchives(
  options: {
    dryRun: boolean;
    /** Preview this age instead of the configured one. */
    previewDays?: number;
    now?: number;
    roots?: RunRetentionRoots;
  },
  deps: ArchivePurgeDeps = ARCHIVE_PURGE_DEPS,
): Promise<RunArchivePurge> {
  const none = { purged: [], held: {}, failed: [] };
  // A sandbox gateway reads the owning gateway's stores and never removes from them.
  if (process.env.FARMSLOT_SANDBOX_HOME)
    return { ...none, skipped: 'Sandbox gateways do not purge archives' };
  // The run store is a test's own, but the default archive root would be the machine's real one.
  if (!options.roots && shouldUseIsolatedRunsDir(process.env, process.argv))
    return { ...none, skipped: 'Isolated run stores do not purge the default archive' };
  const days = (options.dryRun && options.previewDays) || deps.archiveRetentionDays();
  if (days === 0) return { ...none, skipped: 'archiveRetentionDays is 0: archives are kept' };
  const roots = options.roots ?? (await archivePurgeRoots(options.dryRun));
  // Read once, and only when something has expired: it lists every repository's open PRs.
  let pass: Promise<RunRetentionContext> | undefined;
  // Each recorded path is resolved once a pass, however many archives ask.
  const realPaths = new Map<string, string>();
  const real = (file: string): string => {
    const known = realPaths.get(file) ?? realStoragePath(file);
    realPaths.set(file, known);
    return known;
  };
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
      // One read per decision, before the runs: a claim that lands later is caught by the second one.
      const slotRunIds = await deps.slotRunIds();
      const archived = await getArchivedRuns();
      // The store replaces this list on every archive write, so a run archived since is read too.
      if (readers?.archived !== archived)
        readers = { archived, byIdentity: indexReaders(archived, roots, real) };
      return archiveHolds(runId, entries, roots, {
        context,
        archived: readers.byIdentity,
        slotRunIds,
        real,
      });
    },
  });
}

type ReaderIndex = Map<string, Set<string>>;

/** The ids of `runs` naming each storage identity. */
function indexReaders(
  runs: readonly Run[],
  roots: RunRetentionRoots,
  real: (file: string) => string,
  wanted?: ReadonlySet<string>,
): ReaderIndex {
  const readers: ReaderIndex = new Map();
  for (const run of runs)
    for (const identity of runStorageIdentities(run, roots, real)) {
      if (wanted && !wanted.has(identity)) continue;
      const ids = readers.get(identity) ?? new Set();
      readers.set(identity, ids.add(run.id));
    }
  return readers;
}

/**
 * Whether `runId` or any other run naming these entries still needs them. The returned decision
 * reads the runs as they are when it is called.
 */
function archiveHolds(
  runId: string | undefined,
  entries: readonly ArchivedStorageEntry[],
  roots: RunRetentionRoots,
  {
    context,
    archived,
    slotRunIds,
    real,
  }: {
    context: RunRetentionContext;
    archived: ReaderIndex;
    slotRunIds: ReadonlySet<string>;
    real: (file: string) => string;
  },
): () => ArchiveHolds {
  const identityOf = (entry: ArchivedStorageEntry) =>
    storageIdentity(entry.store, entry.source, real);
  const wanted = new Set(entries.map(identityOf));
  const live = indexReaders(getAllRuns(), roots, real, wanted);
  // `live` stays in use below: one of these runs may be archived before the decision.
  const known = (identity: string) => [
    ...(archived.get(identity) ?? []),
    ...(live.get(identity) ?? []),
  ];
  return () => {
    const liveNow = getAllRuns();
    const sources = indexActiveSources(liveNow, context);
    const hold = (id: string): string | undefined => {
      const run = getCachedRunWithArchived(id);
      if (run) {
        const held = currentRetentionHold(run, context, sources);
        if (held) return held;
      }
      return slotRunIds.has(id) ? 'holds its slot' : undefined;
    };
    const own = (id: string): string | undefined => {
      if (getCachedRunWithArchived(id) || slotRunIds.has(id)) return hold(id);
      const deleted = readRunDeletion(roots.archiveRoot, id);
      if (!deleted) return 'no run record in this store';
      // Its record is gone, but a run that still reads it names it or its family.
      return (
        sources.reviewPriors.get(id) ??
        (sources.followUps.has(deleted.familyId)
          ? 'inherited by an unsettled follow-up'
          : undefined)
      );
    };
    const readersNow = indexReaders(liveNow, roots, real, wanted);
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
