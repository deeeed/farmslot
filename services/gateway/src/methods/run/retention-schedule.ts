import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { reportGatewayWarning } from '../../chat/copilot-observer.js';
import {
  nodeJournalRetentionDeps,
  nodeJournalRetentionPass,
} from '../../host-services/node-native-journals.js';
import {
  NODE_PIN_RETENTION_DEPS,
  nodeTaskPinRetentionPass,
} from '../../host-services/node-task-pins.js';
import { cleanupReviewWorkspaceCaches } from '../../review-workspaces/cache-cleanup.js';
import { parkedWorkRetentionPass } from '../../run-lifecycle/parked-work-retention.js';
import { nativeSessionManager } from '../../runners/native/manager.js';
import { journalRetentionFile } from '../../runs/native-journal-retention.js';
import {
  archiveOrphanSlotScaffolding,
  type OrphanScaffoldingResult,
} from '../../runs/orphan-scaffolding.js';
import { DAY_MS, retentionStoreAction, type RunRetentionPlan } from '../../runs/retention.js';
import { assertArchiveRoot, runArchiveRoot } from '../../runs/storage-archive.js';
import { getAllRunsWithArchived, runsDirectory } from '../../runs/store.js';

import { archivePurgePass } from './archive-purge.js';
import { RUN_RETENTION_DEPS, runRetentionPass } from './retention.js';

type Emit = (event: string, payload: unknown) => void;
const RUN_RETENTION_FIRST_PASS_MS = 10 * 60 * 1000;
const RUN_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** The review execution caches, as `run.cleanup` and the hourly pass both clean them. */
export function cleanGatewayReviewCaches(dryRun: boolean): Promise<string[]> {
  const paths = currentFarmPaths('gateway');
  return cleanupReviewWorkspaceCaches(dryRun, {
    runs: getAllRunsWithArchived,
    runsDir: runsDirectory(),
    ...(paths.layout === 2 ? { supportRoot: paths.state.reviewWorkspaceSupport } : {}),
    nativeRoot: nativeSessionManager.root,
  });
}

export interface SharedStoreRetentionDeps {
  cleanReviewCaches: () => Promise<string[]>;
  archiveScaffolding: () => Promise<OrphanScaffoldingResult>;
  warn: (type: string, summary: string) => void;
}

export const SHARED_STORE_RETENTION_DEPS: SharedStoreRetentionDeps = {
  cleanReviewCaches: () => cleanGatewayReviewCaches(false),
  archiveScaffolding: async () =>
    archiveOrphanSlotScaffolding({
      scaffoldingRoot: path.join(runsDirectory(), 'slot-scaffolding'),
      archiveRoot: runArchiveRoot(),
      maxAgeMs: RUN_RETENTION_DEPS.retentionDays() * DAY_MS,
    }),
  warn: reportGatewayWarning,
};

/**
 * ADR-039 Amendment 9: stores no run owns. Each step runs whatever the other or the run pass
 * did; an unavailable archive root skips the scaffolding move and reports it.
 */
export async function sharedStoreRetentionPass(
  deps: SharedStoreRetentionDeps = SHARED_STORE_RETENTION_DEPS,
): Promise<{ reviewCaches?: string[]; scaffolding?: OrphanScaffoldingResult }> {
  const result: { reviewCaches?: string[]; scaffolding?: OrphanScaffoldingResult } = {};
  try {
    result.reviewCaches = await deps.cleanReviewCaches();
    if (result.reviewCaches.length)
      console.log(`[run-retention] removed ${result.reviewCaches.length} review cache dir(s)`);
  } catch (error) {
    console.error(`[run-retention] review cache cleanup failed: ${(error as Error).message}`);
  }
  try {
    const scaffolding = await deps.archiveScaffolding();
    result.scaffolding = scaffolding;
    const bytes = scaffolding.archived.reduce((total, entry) => total + entry.bytes, 0);
    if (scaffolding.archived.length)
      console.log(
        `[run-retention] archived ${scaffolding.archived.length} orphan scaffolding collection(s) (${(bytes / 1e9).toFixed(2)} GB)`,
      );
    if (scaffolding.skipped)
      deps.warn(
        'run-retention.scaffolding-archive-skipped',
        `${scaffolding.pending} orphan slot scaffolding collection(s) stay on local disk: ${scaffolding.skipped}`,
      );
    for (const failure of scaffolding.failed)
      console.error(`[run-retention] scaffolding archive failed; source retained: ${failure}`);
  } catch (error) {
    console.error(`[run-retention] orphan scaffolding pass failed: ${(error as Error).message}`);
  }
  return result;
}

export function formatRunRetention(plan: RunRetentionPlan): string {
  const stores = Object.entries(plan.stores)
    .map(
      ([store, { entries, bytes }]) =>
        `${store} ${retentionStoreAction(store)} ${entries} (${(bytes / 1e9).toFixed(2)} GB)`,
    )
    .join(', ');
  return `${plan.runs.length} run(s): ${stores}`;
}

/** One hourly turn: the run pass, then the stores no run owns and the archive, whatever it did. */
export async function retentionTurn(
  runPass: () => Promise<void>,
  sharedPass: () => Promise<unknown> = async () => {
    await sharedStoreRetentionPass();
    await archivePurgePass();
  },
): Promise<void> {
  try {
    await runPass();
  } catch (err) {
    console.error(
      `[run-retention] ARCHIVE FAILED; source storage retained: ${(err as Error).stack}`,
    );
  }
  await sharedPass();
}

/** The gateway itself checks its archive access, including removable-volume privacy, before every pass. */
export function startRunRetention(emit: Emit): void {
  if (process.env.FARMSLOT_SANDBOX_HOME) return;
  let running = false;
  const pass = () => {
    if (running) return;
    running = true;
    void retentionTurn(async () => {
      const plan = await runRetentionPass({
        apply: true,
        emit,
        nodeJournals: (released, held) =>
          nodeJournalRetentionPass(
            released,
            held,
            nodeJournalRetentionDeps(journalRetentionFile(runArchiveRoot())),
          ),
        nodeTaskPins: (now, ageMs, split) =>
          nodeTaskPinRetentionPass(now, ageMs, { ...NODE_PIN_RETENTION_DEPS, split }),
      });

      await parkedWorkRetentionPass();
      if (plan.runs.length) console.log(`[run-retention] ${formatRunRetention(plan)}`);
    }).finally(() => {
      running = false;
    });
  };
  assertArchiveRoot(runArchiveRoot())
    .then(() => console.log(`[run-retention] gateway archive root writable: ${runArchiveRoot()}`))
    .catch((err) =>
      console.error(`[run-retention] ARCHIVE ROOT UNAVAILABLE: ${(err as Error).stack}`),
    );
  setTimeout(pass, RUN_RETENTION_FIRST_PASS_MS).unref();
  setInterval(pass, RUN_RETENTION_INTERVAL_MS).unref();
}
