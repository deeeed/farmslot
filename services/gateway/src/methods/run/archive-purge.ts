import type { RunArchivePurge } from '@farmslot/protocol';
import { runBundleRetentionSettings } from '@farmslot/run-bundle';

import { runBundleHome } from '../../run-completion/retained-artifacts.js';
import {
  DAY_MS,
  type RunRetentionContext,
  type RunRetentionRoots,
  runStorageIdentities,
  storageIdentity,
} from '../../runs/retention.js';
import { isArchivedRunDeleted, purgeStorageArchives } from '../../runs/storage-archive-purge.js';
import {
  getAllRunsWithArchived,
  getRunWithArchived,
  shouldUseIsolatedRunsDir,
} from '../../runs/store.js';

import {
  currentRetentionHold,
  gatewayRetentionRoots,
  retentionContext,
  RUN_RETENTION_DEPS,
  type RunRetentionDeps,
} from './retention.js';

export interface ArchivePurgeDeps extends Pick<
  RunRetentionDeps,
  'holdsSlot' | 'openPrs' | 'projectRepo' | 'retentionDays'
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
  let pass: Promise<{ context: RunRetentionContext; referenced: Set<string> }> | undefined;
  const state = () =>
    (pass ??= (async () => {
      const runs = await getAllRunsWithArchived();
      const context = await retentionContext(runs, options.now, deps);
      const held = runs.filter((run) => currentRetentionHold(run, context));
      return {
        context,
        referenced: new Set(held.flatMap((run) => runStorageIdentities(run, roots))),
      };
    })());
  return purgeStorageArchives({
    archiveRoot: roots.archiveRoot,
    maxAgeMs: days * DAY_MS,
    now: options.now,
    dryRun: options.dryRun,
    holdRun: async (runId) => {
      const { context } = await state();
      const run = await getRunWithArchived(runId);
      if (!run)
        return isArchivedRunDeleted(roots.archiveRoot, runId)
          ? undefined
          : 'no run record in this store';
      return (
        currentRetentionHold(run, context) ??
        ((await deps.holdsSlot(run)) ? 'holds its slot' : undefined)
      );
    },
    isReferenced: async ({ store, source }) =>
      (await state()).referenced.has(storageIdentity(store, source)),
  });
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
