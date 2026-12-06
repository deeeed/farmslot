import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  invalidateStableStoreCharge,
  publishBundleDirectory,
  readBundleRecord,
  recordBundleBytes,
  writeAvailabilityRecord,
} from './charge-cache.js';
import { atomicJson, physicalBytes, readOptional, syncPath } from './io.js';
import { withBundleLock } from './locks.js';
import { copyStoreTree, verifyRetainedBundle } from './migration.js';
import { invalidateManifestCache, readRetainedManifest } from './reader.js';
import { assertStorePairing } from './store.js';
import {
  BUNDLE_DIGEST,
  bundleDirectory,
  type CaptureIntent,
  captureIntentsDirectory,
  hasCode,
  runBundleRecordPaths,
  type RunBundleSpoolFlushRequest,
  type RunBundleSpoolFlushResult,
  type RunBundleSpoolUsage,
  type RunBundleStore,
  STORE_LOCK,
} from './types.js';

async function spoolDigests(spool: RunBundleStore): Promise<string[]> {
  if (spool.tier !== 'spool') throw new Error('Not a run bundle spool.');
  const names = await readdir(path.join(spool.root, 'sha256')).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  });
  return names.filter((name) => BUNDLE_DIGEST.test(name)).sort();
}

/** One small record read per spooled bundle; the spool is bounded by its own byte cap. */
export async function runBundleSpoolUsage(spool: RunBundleStore): Promise<RunBundleSpoolUsage> {
  const digests = await spoolDigests(spool);
  let bytes = 0;
  for (const digest of digests) bytes += (await readBundleRecord(spool, digest)) ?? 0;
  return { bundles: digests.length, bytes };
}

async function cleanupSpoolIntents(spool: RunBundleStore, digest: string): Promise<void> {
  // Cleanup runs unlocked; an interrupted delete or stale spool intent is recovered on retry.
  const intents = captureIntentsDirectory(spool);
  for (const name of await readdir(intents).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  })) {
    if (!name.endsWith('.json')) continue;
    const raw = await readOptional(path.join(intents, name));
    if (raw && (JSON.parse(raw) as CaptureIntent).bundleDigest === digest)
      await rm(path.join(intents, name), { force: true });
  }
}

async function flushSingleSpoolBundle(
  request: RunBundleSpoolFlushRequest,
  digest: string,
  flushed: string,
  assertColdBinding: () => Promise<void>,
): Promise<boolean> {
  const { spool, cold } = request;
  const { directory, manifest } = await readRetainedManifest(spool, digest);
  if (!request.flushable(manifest)) return false;
  const destination = bundleDirectory(cold, digest);
  const published = () => existsSync(path.join(destination, 'manifest.json'));
  const stage = path.join(cold.root, 'staging', `spool-${digest}`);
  // Every payload hash and byte walk happens here, outside the store lock that captures in
  // both tiers share. The lock below only publishes, records and renames.
  let stagedBytes = 0;
  if (!published()) {
    await verifyRetainedBundle(spool, digest, 'Run bundle spool');
    await request.assertColdWriteRoom?.(cold.root, await physicalBytes(directory));
    await assertColdBinding();
    await copyStoreTree(directory, stage);
    await verifyRetainedBundle(spool, digest, 'Run bundle spool copy', stage);
    stagedBytes = await physicalBytes(stage);
  } else await verifyRetainedBundle(cold, digest, 'Run bundle spool flush');
  const trash = path.join(flushed, `${digest}-${randomUUID()}`);
  const moved = await withBundleLock(
    cold,
    STORE_LOCK,
    { label: `spool flush of bundle ${digest}` },
    async () => {
      // A run can come back to life between selection and this turn; its bundle stays.
      if (!request.flushable(manifest)) return false;
      await assertColdBinding();
      if (!published()) {
        await recordBundleBytes(cold, digest, stagedBytes);
        await mkdir(path.dirname(destination), { recursive: true });
        await publishBundleDirectory(cold, digest, stage, destination);
      }
      await readRetainedManifest(cold, digest);
      const availability = await readOptional(
        path.join(spool.root, 'availability', `${digest}.json`),
      );
      const coldAvailability = path.join(cold.root, 'availability', `${digest}.json`);
      if (availability && !existsSync(coldAvailability))
        await writeAvailabilityRecord(cold, coldAvailability, JSON.parse(availability));
      const debrief = await readOptional(path.join(spool.root, 'task-debrief', `${digest}.json`));
      const coldDebrief = path.join(cold.root, 'task-debrief', `${digest}.json`);
      if (debrief && !existsSync(coldDebrief)) await atomicJson(coldDebrief, JSON.parse(debrief));
      await assertColdBinding();
      // One rename takes the copy out of every reader's and the next pass's view at once.
      await mkdir(flushed, { recursive: true });
      await rename(directory, trash);
      await syncPath(path.dirname(directory));
      for (const record of runBundleRecordPaths(spool.root, digest))
        await rm(record, { force: true });
      invalidateManifestCache(spool, digest);
      invalidateStableStoreCharge(spool);
      return true;
    },
  );
  if (!moved) return false;
  await cleanupSpoolIntents(spool, digest);
  await rm(trash, { recursive: true, force: true });
  await rm(stage, { recursive: true, force: true });
  return true;
}

/**
 * Moves settled spool bundles into the paired store. Each copy is staged and verified outside
 * the store lock, then published, verified again in place and only then removed from the
 * spool. A failure at any point, the cold volume dropping included, leaves the spool copy
 * intact; the next flush reuses identical staged files and continues.
 */
export async function flushRunBundleSpool(
  request: RunBundleSpoolFlushRequest,
): Promise<RunBundleSpoolFlushResult> {
  const { spool, cold } = request;
  if (spool.tier !== 'spool' || cold.tier || spool.id !== cold.id || spool.runsDir !== cold.runsDir)
    throw new Error('Run bundle spool does not belong to this paired store.');
  await assertStorePairing(cold);
  await assertStorePairing(spool);
  // Staging, publication and the spool copy's retirement are bound to the volume and owner
  // verified here: a different disk mounted at the same path mid-pass refuses the handoff.
  const coldDevice = (await stat(cold.root)).dev;
  const assertColdBinding = async () => {
    if ((await stat(cold.root)).dev !== coldDevice)
      throw new Error(`Cold run bundle store volume changed during the flush: ${cold.root}`);
    const owner = await readOptional(path.join(cold.root, 'store.json'));
    if (!owner || JSON.stringify(JSON.parse(owner)) !== JSON.stringify(cold))
      throw new Error(`Cold run bundle store owner changed during the flush: ${cold.root}`);
  };
  // Copies an earlier pass already moved out of the spool namespace, but did not finish deleting.
  const flushed = path.join(spool.root, 'flushed');
  for (const name of await readdir(flushed).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }))
    await rm(path.join(flushed, name), { recursive: true, force: true });
  const result: RunBundleSpoolFlushResult = { archivedDigests: [], pendingDigests: [] };
  for (const digest of await spoolDigests(spool)) {
    const moved = await flushSingleSpoolBundle(request, digest, flushed, assertColdBinding);
    if (moved) result.archivedDigests.push(digest);
    else result.pendingDigests.push(digest);
  }
  return result;
}
