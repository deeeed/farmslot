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

import { resolveFamilyIdentity } from '../../family-observability/context.js';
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
    await markArchivedRunDeleted(
      runArchiveRoot(),
      runId,
      current && resolveFamilyIdentity(current).familyId,
    ).catch((error: Error) =>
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

/**
 * Settle a deleted run's backlog item and work graph. The run is gone, so a failure is reported
 * with the deletion instead of replacing it: a caller told "failed" would retry a missing run.
 */
async function settleDeletedRun(runId: string, emit: Emit): Promise<string | undefined> {
  let linkError: string | undefined;
  try {
    await reconcileDeletedRun(runId);
  } catch (error) {
    linkError = error instanceof Error ? error.message : String(error);
    console.warn(`[run] deleted ${runId} but not its links: ${linkError}`);
  }
  emit(Events.RUN_DELETED, { runId });
  return linkError;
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
  const linkError = await settleDeletedRun(params.runId, emit);
  return {
    ok: true,
    ...(linkError ? { linkError } : {}),
    ...(params.collectBundles ? { bundles: await collectDeletedRunBundles(refs) } : {}),
  };
}

export async function runBulkDelete(
  params: RunBulkDeleteParams,
  emit: Emit,
): Promise<RunBulkDeleteResult> {
  const deletedRunIds: string[] = [];
  const linkErrors: { runId: string; reason: string }[] = [];
  const skipped: { runId: string; reason: string }[] = [];
  const refs: RunArtifactBundleRef[] = [];
  for (const runId of params.runIds) {
    try {
      const run = getRun(runId);
      const runRefs = params.collectBundles ? bundleRefs(run) : [];
      const evicted = await withTerminalRunSlotReleased(run, emit, ARCHIVE_SLOT_RELEASE, () =>
        deleteRunEvict(runId),
      );
      if (!evicted) {
        skipped.push({ runId, reason: `Run not found: ${runId}` });
        continue;
      }
      refs.push(...runRefs);
    } catch (err) {
      // Bulk deletion is intentionally best-effort: one run that cannot be deleted
      // must not strand the independent selected runs behind it.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[run] bulk delete skipped ${runId}: ${reason}`);
      skipped.push({ runId, reason });
      continue;
    }
    deletedRunIds.push(runId);
    const linkError = await settleDeletedRun(runId, emit);
    if (linkError) linkErrors.push({ runId, reason: linkError });
  }
  return {
    deleted: deletedRunIds.length,
    deletedRunIds,
    ...(linkErrors.length ? { linkErrors } : {}),
    skipped,
    ...(params.collectBundles ? { bundles: await collectDeletedRunBundles(refs) } : {}),
  };
}
