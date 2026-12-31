import {
  Events,
  isCompletionPrerequisiteFailure,
  isTerminalRunStatus,
  type Run,
  type RunArtifactBundleRef,
  type RunBulkDeleteParams,
  type RunBulkDeleteResult,
  type RunBundleCollection,
  type RunDeleteParams,
  type RunDeleteResult,
} from '@farmslot/protocol';
import {
  collectRunBundleGarbage,
  resolveRetainedRunBundleRef,
  runBundleRefs,
  type RunBundleStore,
} from '@farmslot/run-bundle';

import { runBundleStoreFor } from '../../run-completion/retained-artifacts.js';
import { runArchiveRoot } from '../../runs/storage-archive.js';
import { markArchivedRunDeleted } from '../../runs/storage-archive-purge.js';
import { deleteRun as storeDeleteRun, getRun } from '../../runs/store.js';

import {
  ARCHIVE_SLOT_RELEASE,
  type ArchiveSlotRelease,
  cleanupReviewWorkspaceBeforeEviction,
  reconcileDeletedRun,
  withTerminalRunSlotReleased,
} from './admin.js';

type Emit = (event: string, payload: unknown) => void;

async function deleteRunEvict(runId: string): Promise<boolean> {
  const current = getRun(runId);
  if (current && isTerminalRunStatus(current.status) && !isCompletionPrerequisiteFailure(current))
    await cleanupReviewWorkspaceBeforeEviction(runId);
  const deleted = await storeDeleteRun(runId);
  // The run is gone either way; without the note its archive is only kept longer.
  if (deleted)
    await markArchivedRunDeleted(runArchiveRoot(), runId).catch((error: Error) =>
      console.warn(`[run] archive of deleted run ${runId} not marked: ${error.message}`),
    );
  return deleted;
}

/** The bundles a run references, read before its record goes. */
const bundleRefs = (run: Run | undefined): RunArtifactBundleRef[] =>
  run ? runBundleRefs(run).map(({ ref }) => resolveRetainedRunBundleRef(run, ref)) : [];

/**
 * Remove the bundles deleted runs referenced, unless another run references or pins them. The runs
 * are gone by now, so a store that is offline is reported, not thrown: hourly housekeeping archives
 * whatever stays unreferenced.
 */
async function collectDeletedRunBundles(
  refs: readonly RunArtifactBundleRef[],
): Promise<RunBundleCollection> {
  const stores = new Map<string, { store: RunBundleStore; digests: Set<string> }>();
  let reclaimedBytes = 0;
  const errors = new Set<string>();
  for (const ref of refs) {
    try {
      const store = await runBundleStoreFor(ref);
      const entry = stores.get(store.root) ?? { store, digests: new Set<string>() };
      stores.set(store.root, entry);
      if (store.id === ref.storeId) entry.digests.add(ref.bundleDigest);
    } catch (error) {
      errors.add((error as Error).message);
    }
  }
  for (const { store, digests } of stores.values()) {
    try {
      const collected = await collectRunBundleGarbage(
        store,
        undefined,
        Date.now(),
        undefined,
        digests,
      );
      reclaimedBytes += collected.reclaimedBytes;
    } catch (error) {
      errors.add((error as Error).message);
    }
  }
  return { reclaimedBytes, ...(errors.size ? { error: [...errors].join('; ') } : {}) };
}

export async function runDelete(
  params: RunDeleteParams,
  emit: Emit,
  slot: ArchiveSlotRelease = ARCHIVE_SLOT_RELEASE,
): Promise<RunDeleteResult> {
  const run = getRun(params.runId);
  const refs = params.collectBundles ? bundleRefs(run) : [];
  const ok = await withTerminalRunSlotReleased(run, emit, slot, () => deleteRunEvict(params.runId));
  if (!ok) throw new Error(`Run not found: ${params.runId}`);
  await reconcileDeletedRun(params.runId);
  emit(Events.RUN_DELETED, { runId: params.runId });
  return {
    ok: true,
    ...(params.collectBundles ? { bundles: await collectDeletedRunBundles(refs) } : {}),
  };
}

export async function runBulkDelete(
  params: RunBulkDeleteParams,
  emit: Emit,
): Promise<RunBulkDeleteResult> {
  const deletedRunIds: string[] = [];
  const skipped: { runId: string; reason: string }[] = [];
  const refs: RunArtifactBundleRef[] = [];
  for (const id of params.runIds) {
    let evicted = false;
    try {
      const run = getRun(id);
      const runRefs = params.collectBundles ? bundleRefs(run) : [];
      evicted = await withTerminalRunSlotReleased(run, emit, ARCHIVE_SLOT_RELEASE, () =>
        deleteRunEvict(id),
      );
      if (!evicted) {
        skipped.push({ runId: id, reason: `Run not found: ${id}` });
        continue;
      }
      refs.push(...runRefs);
      deletedRunIds.push(id);
      await reconcileDeletedRun(id);
    } catch (err) {
      // Bulk deletion is intentionally best-effort: one run may still be
      // reconciling its backlog link, while independent selected runs remain
      // safe to delete and must not be stranded behind it.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[run] bulk delete ${evicted ? 'left links of' : 'skipped'} ${id}: ${reason}`);
      // Once evicted the run is gone, whatever became of its backlog link: clients must drop it.
      if (!evicted) {
        skipped.push({ runId: id, reason });
        continue;
      }
    }
    emit(Events.RUN_DELETED, { runId: id });
  }
  return {
    deleted: deletedRunIds.length,
    deletedRunIds,
    skipped,
    ...(params.collectBundles ? { bundles: await collectDeletedRunBundles(refs) } : {}),
  };
}
