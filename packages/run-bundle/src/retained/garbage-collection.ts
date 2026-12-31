import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { acquisitionBytes } from './acquisition-scan.js';
import { invalidateStableStoreCharge, readBundleRecord } from './charge-cache.js';
import { runBundleHousekeepingInventory } from './housekeeping.js';
import { physicalBytes } from './io.js';
import { withBundleLock } from './locks.js';
import { archiveRunBundleMediaLocked } from './media-archive.js';
import { invalidateManifestCache } from './reader.js';
import { assertStorePairing } from './store.js';
import {
  assertPolicy,
  bundleDirectory,
  DEFAULT_RUN_BUNDLE_RETENTION,
  type RunBundleHousekeepingPath,
  type RunBundleMediaArchiveRequest,
  runBundleRecordPaths,
  type RunBundleStore,
  STORE_LOCK,
} from './types.js';

async function reclaimUnreferencedBundles(
  store: RunBundleStore,
  referenced: Set<string>,
  pinned: Set<string>,
  committedIntents: Map<string, string[]>,
  archivable: RunBundleHousekeepingPath[],
  only?: ReadonlySet<string>,
): Promise<number> {
  let reclaimedBytes = 0;
  const digestRoot = path.join(store.root, 'sha256');
  await mkdir(digestRoot, { recursive: true });
  for (const digest of await readdir(digestRoot)) {
    // A named collection never looks at the rest, such as a bundle retention is still moving out.
    if (only && !only.has(digest)) continue;
    const directory = bundleDirectory(store, digest);
    if (pinned.has(digest) || referenced.has(digest)) continue;
    reclaimedBytes += (await readBundleRecord(store, digest)) ?? (await physicalBytes(directory));
    await rm(directory, { recursive: true });
    for (const record of runBundleRecordPaths(store.root, digest)) {
      if (path.basename(path.dirname(record)) === 'task-debrief' && existsSync(record))
        reclaimedBytes += await physicalBytes(record);
      await rm(record, { force: true });
    }
    invalidateStableStoreCharge(store);
    // A reclaimed payload cannot satisfy its old retry intent. Future explicit
    // acquisition of these bytes starts a new capture instead of a lost stage.
    for (const intent of committedIntents.get(digest) ?? []) await rm(intent);
    invalidateManifestCache(store, digest);
  }
  for (const entry of only ? [] : archivable) {
    if (
      entry.store !== 'bundle-records' ||
      !(
        entry.path.startsWith(path.join(store.root, 'sidecars', 'task-debrief') + path.sep) ||
        path.dirname(entry.path) === path.join(store.root, 'task-debrief')
      ) ||
      !existsSync(entry.path)
    )
      continue;
    reclaimedBytes += await physicalBytes(entry.path);
    await rm(entry.path, { recursive: true, force: true });
    invalidateStableStoreCharge(store);
  }
  return reclaimedBytes;
}

/**
 * Permanently remove bundles no run references. With `only`, nothing but those digests is looked
 * at: other unreferenced bundles and abandoned staging stay for housekeeping, which archives them.
 */
export async function collectRunBundleGarbage(
  store: RunBundleStore,
  policy = DEFAULT_RUN_BUNDLE_RETENTION,
  now = Date.now(),
  archive?: Pick<
    RunBundleMediaArchiveRequest,
    'archiveRoot' | 'farmslotRoot' | 'assertArchiveWriteRoom'
  >,
  only?: ReadonlySet<string>,
): Promise<{ reclaimedBytes: number; prunedPaths: string[] }> {
  await assertStorePairing(store);
  assertPolicy(policy);
  const acquisition = archive ? (await acquisitionBytes(archive.farmslotRoot)).bytes : 0;
  return withBundleLock(store, STORE_LOCK, { label: 'bundle garbage collection' }, async () => {
    const { cleanup, archivable, referenced, pinned, committedIntents } =
      await runBundleHousekeepingInventory(store, now);
    let reclaimedBytes = 0;
    for (const entry of only ? [] : cleanup) {
      if (entry.store === 'bundle-staging') reclaimedBytes += await physicalBytes(entry.path);
      await rm(entry.path, { recursive: true, force: true });
    }
    reclaimedBytes += await reclaimUnreferencedBundles(
      store,
      referenced,
      pinned,
      committedIntents,
      archivable,
      only,
    );
    if (archive) {
      const moved = await archiveRunBundleMediaLocked(
        {
          store,
          archiveRoot: archive.archiveRoot,
          assertArchiveWriteRoom: archive.assertArchiveWriteRoom,
          farmslotRoot: archive.farmslotRoot,
          policy,
          now,
        },
        acquisition,
      );
      reclaimedBytes += moved.reclaimedBytes;
    }
    return { reclaimedBytes, prunedPaths: [] };
  });
}
