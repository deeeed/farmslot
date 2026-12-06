import path from 'node:path';

import { assertSafeBundleSegment } from '../safe-paths.js';

import { ACQUISITION_ADMISSION_TIMEOUT_MS, acquisitionBytes } from './acquisition-scan.js';
import { chargedStoreBytes, reservedMetadataBytes } from './charge-cache.js';
import { atomicJson, readOptional } from './io.js';
import { withBundleLock, withRunBundleStoreLock } from './locks.js';
import { assertStorePairing } from './store.js';
import {
  type AcquisitionTaskDirClassifier,
  assertPolicy,
  DEFAULT_RUN_BUNDLE_RETENTION,
  type MaterializeRunBundleRequest,
  type RunBundleAdmissionUsage,
  RunBundleCapacityError,
  type RunBundleStore,
  STORE_LOCK,
} from './types.js';

export async function chargedCaptureBytes(
  request: MaterializeRunBundleRequest,
  acquisitionSize: number,
): Promise<number> {
  return (
    (await chargedStoreBytes(request.store)) +
    (await reservedMetadataBytes(request.store, request.run.id)) +
    acquisitionSize +
    (request.stagingBytes ?? 0)
  );
}

/** What capture admission charges against `maxStoreBytes`, split by what holds it. */
export async function runBundleAdmissionUsage(
  store: RunBundleStore,
  farmslotRoot: string,
  taskDirs?: AcquisitionTaskDirClassifier,
): Promise<RunBundleAdmissionUsage> {
  // Store accounting can record a legacy bundle's bytes, which only ever happens under the lock.
  const { stored, reservations } = await withRunBundleStoreLock(store, async () => ({
    stored: await chargedStoreBytes(store),
    reservations: await reservedMetadataBytes(store),
  }));
  const acquisition = (
    await acquisitionBytes(farmslotRoot, taskDirs && { store, classify: taskDirs })
  ).bytes;
  return { store: stored, reservations, acquisition, total: stored + reservations + acquisition };
}

export async function reserveRunBundleMetadata(
  store: RunBundleStore,
  runId: string,
  policy = DEFAULT_RUN_BUNDLE_RETENTION,
  farmslotRoot?: string,
  taskDirs?: AcquisitionTaskDirClassifier,
): Promise<void> {
  await assertStorePairing(store);
  assertSafeBundleSegment(runId, 'run id');
  assertPolicy(policy);
  const file = path.join(store.root, 'reservations', `${runId}.json`);
  // Replay/resume does not admit new work. Do not rescan historical task inputs for it.
  if (await readOptional(file)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const acquisitionSize = farmslotRoot
    ? await Promise.race([
        acquisitionBytes(farmslotRoot, taskDirs && { store, classify: taskDirs }).then(
          (scan) => scan.bytes,
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Retention admission acquisition scan timed out after ${ACQUISITION_ADMISSION_TIMEOUT_MS}ms for run ${runId}`,
                ),
              ),
            ACQUISITION_ADMISSION_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(timer))
    : 0;
  // Only the read-only scan is raced. A timed-out scan cannot later reserve or start work.
  return withBundleLock(store, STORE_LOCK, { label: `admission of run ${runId}` }, async () => {
    if (await readOptional(file)) return;
    const bytes = Math.min(1024 ** 2, policy.metadataReserveBytes);
    const reserved = await reservedMetadataBytes(store);
    if (
      bytes === 0 ||
      reserved + bytes > policy.metadataReserveBytes ||
      (await chargedStoreBytes(store)) + reserved + bytes + acquisitionSize > policy.maxStoreBytes
    )
      throw new RunBundleCapacityError(
        'Retained report metadata capacity is exhausted; free storage before starting work.',
      );
    await atomicJson(file, { runId, bytes, createdAt: new Date().toISOString() });
  });
}
