import { lstat, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type { RunBundleManifest } from '@farmslot/protocol';

import { isRunBundleMedia } from '../copy-tree.js';
import { sha256Text } from '../hashing.js';
import { resolvePathInsideRoot } from '../safe-paths.js';

import { acquisitionBytes } from './acquisition-scan.js';
import {
  chargedStoreBytes,
  recordBundleBytes,
  recordedBundleBytes,
  reservedMetadataBytes,
  writeAvailabilityRecord,
} from './charge-cache.js';
import { runBundleHousekeepingInventory } from './housekeeping.js';
import { copyHashed, physicalBytes, readOptional, syncPath } from './io.js';
import { withRunBundleStoreLock } from './locks.js';
import { readRetainedManifest } from './reader.js';
import { assertStorePairing } from './store.js';
import { timeBundleOp } from './timing.js';
import {
  assertPolicy,
  BUNDLE_DIGEST,
  DEFAULT_RUN_BUNDLE_RETENTION,
  hasCode,
  isUnreadableRetainedManifestError,
  type MaterializeRunBundleRequest,
  RUN_BUNDLE_ARCHIVE_HIGH_RATIO,
  RUN_BUNDLE_ARCHIVE_LOW_RATIO,
  type RunBundleAvailability,
  type RunBundleMediaArchiveRequest,
  type RunBundleMediaArchiveResult,
  type RunBundlePayloadIdentity,
  type RunBundleStore,
} from './types.js';

interface ArchiveCandidate {
  digest: string;
  directory: string;
  manifest: RunBundleManifest;
}

async function readOptionalArchiveIdentity(
  file: string,
  expected: RunBundlePayloadIdentity,
): Promise<boolean> {
  try {
    if ((await realpath(file)) !== file) throw new Error('Run media archive is redirected.');
    const actual = await copyHashed(file, null, expected.bytes);
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)
      throw new Error(`Run media archive differs; source retained: ${file}`);
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function validateArchiveRoot(archiveRoot: string, storeRoot: string): Promise<string> {
  if (
    !path.isAbsolute(archiveRoot) ||
    !(await lstat(archiveRoot)).isDirectory() ||
    archiveRoot === storeRoot ||
    archiveRoot.startsWith(storeRoot + path.sep) ||
    storeRoot.startsWith(archiveRoot + path.sep)
  )
    throw new Error('Run media archive must be an existing, separate absolute directory.');
  const canonical = await realpath(archiveRoot);
  if (
    canonical === storeRoot ||
    canonical.startsWith(storeRoot + path.sep) ||
    storeRoot.startsWith(canonical + path.sep)
  )
    throw new Error('Run media archive overlaps the bundle store.');
  return canonical;
}

async function collectArchiveCandidates(
  store: RunBundleStore,
  pinned: Set<string>,
  referenced: Set<string>,
  capturing?: MaterializeRunBundleRequest,
): Promise<ArchiveCandidate[]> {
  const candidates: ArchiveCandidate[] = [];
  for (const digest of await readdir(path.join(store.root, 'sha256'))) {
    if (!BUNDLE_DIGEST.test(digest) || pinned.has(digest) || !referenced.has(digest)) continue;
    let retained: Awaited<ReturnType<typeof readRetainedManifest>>;
    try {
      retained = await readRetainedManifest(store, digest);
    } catch (error) {
      if (isUnreadableRetainedManifestError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[run-bundle] skipping unreadable retained bundle ${digest} during media archival: ${message}`,
        );
        continue;
      }
      throw error;
    }
    const { directory, manifest } = retained;
    if (
      capturing &&
      (manifest.runs.some(({ originalRunId }) => originalRunId === capturing.run.id) ||
        capturing.taskDir.startsWith(directory + path.sep))
    )
      continue;
    candidates.push({ digest, directory, manifest });
  }
  candidates.sort(
    (a, b) =>
      Date.parse(a.manifest.exportedAt) - Date.parse(b.manifest.exportedAt) ||
      a.digest.localeCompare(b.digest),
  );
  return candidates;
}

async function copyVerifiedMediaToArchive(
  input: RunBundleMediaArchiveRequest,
  archiveRoot: string,
  digest: string,
  key: string,
  source: string,
  meta: RunBundlePayloadIdentity,
): Promise<string> {
  // The bundle equivalent of storage-archive's staged cross-volume move: flush and verify
  // a partial copy, publish it, journal its location, then remove the original. Retries
  // reuse the deterministic destination, including after a crash before journaling it.
  const destination = path.join(
    archiveRoot,
    'run-bundle-media',
    input.store.id,
    digest,
    sha256Text(key),
  );
  const parent = path.dirname(destination);
  if (!(await readOptionalArchiveIdentity(destination, meta))) {
    await input.assertArchiveWriteRoom?.(archiveRoot, meta.bytes);
    await mkdir(parent, { recursive: true });
    if ((await realpath(parent)) !== parent) throw new Error('Run media archive is redirected.');
    const partial = `${destination}.copy`;
    await rm(partial, { force: true });
    // Hash the source during copy and again afterward to detect mutation; hash the copy to verify it.
    const copied = await copyHashed(source, partial, meta.bytes);
    const verified = await copyHashed(partial, null, meta.bytes);
    const unchanged = await copyHashed(source, null, meta.bytes);
    if (
      [copied, verified, unchanged].some(
        ({ sha256, bytes }) => sha256 !== meta.sha256 || bytes !== meta.bytes,
      )
    )
      throw new Error(`Run media archive verification failed; source retained: ${key}`);
    await rename(partial, destination);
  }
  for (let dir = parent; dir !== path.dirname(archiveRoot); dir = path.dirname(dir))
    await syncPath(dir);
  return destination;
}

/** Store lock held throughout selection, verified copy, location journal and source removal. */
async function archiveRunBundleMediaLockedUntimed(
  input: RunBundleMediaArchiveRequest,
  acquisitionSize: number,
  requiredBytes = 0,
  capturing?: MaterializeRunBundleRequest,
): Promise<RunBundleMediaArchiveResult> {
  const { store } = input;
  let archiveRoot = input.archiveRoot;
  const policy = input.policy ?? DEFAULT_RUN_BUNDLE_RETENTION;
  const now = input.now ?? Date.now();
  const stagedCharges = new Map<string, number>();
  const chargedBytesBefore =
    (await chargedStoreBytes(store, stagedCharges)) +
    (await reservedMetadataBytes(store)) +
    acquisitionSize;
  const pressure =
    chargedBytesBefore >= policy.maxStoreBytes * RUN_BUNDLE_ARCHIVE_HIGH_RATIO ||
    chargedBytesBefore + requiredBytes > policy.maxStoreBytes;
  const result: RunBundleMediaArchiveResult = {
    reclaimedBytes: 0,
    archivedPaths: [],
    pressure,
    chargedBytesBefore,
    chargedBytesAfter: chargedBytesBefore,
  };
  // Housekeeping finishes staged archives outside this lock. Only those known
  // immutable paths can disappear; reconcile their charges without walking the store.
  const reconcileCompletedStages = () =>
    Promise.all(
      [...stagedCharges].map(async ([directory, charged]) => {
        try {
          await lstat(directory);
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
          result.chargedBytesAfter -= charged;
          stagedCharges.delete(directory);
        }
      }),
    );
  if (capturing && !pressure) return result;
  const { pinned, referenced } = await runBundleHousekeepingInventory(store, now);
  const candidates = await collectArchiveCandidates(store, pinned, referenced, capturing);
  let checkedRoot = false;
  for (const { digest, directory, manifest } of candidates) {
    const expired = now - Date.parse(manifest.exportedAt) >= policy.mediaRetentionDays * 86_400_000;
    const availabilityFile = path.join(store.root, 'availability', `${digest}.json`);
    const raw = await readOptional(availabilityFile);
    const availability: RunBundleAvailability = raw
      ? JSON.parse(raw)
      : { revision: 0, prunedPaths: [] };
    let availabilityBytes = Buffer.byteLength(raw ?? '');
    let bundleBytes = await recordedBundleBytes(store, digest);
    // A crash after unlink but before accounting leaves an overcharge, never uncharged payload.
    if (availability.archivedPaths) {
      const measured = await physicalBytes(directory);
      await recordBundleBytes(store, digest, measured);
      result.chargedBytesAfter += measured - bundleBytes;
      bundleBytes = measured;
    }
    for (const [key, meta] of Object.entries(manifest.entries)) {
      if (!isRunBundleMedia(key)) continue;
      await reconcileCompletedStages();
      const belowTarget =
        result.chargedBytesAfter <= policy.maxStoreBytes * RUN_BUNDLE_ARCHIVE_LOW_RATIO &&
        result.chargedBytesAfter + requiredBytes <= policy.maxStoreBytes;
      if (!expired && (!pressure || belowTarget)) break;
      const source = resolvePathInsideRoot(directory, key);
      try {
        if (!(await lstat(source)).isFile() || (await realpath(source)) !== source)
          throw new Error('Retained archive source is redirected.');
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue; // Already archived, or never retained.
        throw error;
      }
      if (!checkedRoot) {
        archiveRoot = await validateArchiveRoot(archiveRoot, store.root);
        checkedRoot = true;
      }
      const destination = await copyVerifiedMediaToArchive(
        input,
        archiveRoot,
        digest,
        key,
        source,
        meta,
      );
      availability.archivedPaths = { ...availability.archivedPaths, [key]: destination };
      availability.prunedPaths = availability.prunedPaths.filter((file) => file !== key);
      availability.revision++;
      await writeAvailabilityRecord(store, availabilityFile, availability);
      await rm(source);
      await syncPath(path.dirname(source));
      bundleBytes -= meta.bytes;
      await recordBundleBytes(store, digest, bundleBytes);
      const nextAvailabilityBytes = (await stat(availabilityFile)).size;
      // This lock owns bundle/journal changes; apply this move's delta instead of
      // walking every bundle and availability file again for each archived payload.
      result.chargedBytesAfter += nextAvailabilityBytes - availabilityBytes - meta.bytes;
      availabilityBytes = nextAvailabilityBytes;
      result.reclaimedBytes += meta.bytes;
      result.archivedPaths.push(key);
    }
  }
  await reconcileCompletedStages();
  return result;
}

export function archiveRunBundleMediaLocked(
  input: RunBundleMediaArchiveRequest,
  acquisitionSize: number,
  requiredBytes = 0,
  capturing?: MaterializeRunBundleRequest,
): Promise<RunBundleMediaArchiveResult> {
  return timeBundleOp('mediaArchive', () =>
    archiveRunBundleMediaLockedUntimed(input, acquisitionSize, requiredBytes, capturing),
  );
}

export async function archiveRunBundleMedia(
  input: RunBundleMediaArchiveRequest,
): Promise<RunBundleMediaArchiveResult> {
  await assertStorePairing(input.store);
  assertPolicy(input.policy ?? DEFAULT_RUN_BUNDLE_RETENTION);
  const acquisition = await acquisitionBytes(
    input.farmslotRoot,
    input.acquisitionTaskDirs && { store: input.store, classify: input.acquisitionTaskDirs },
  );
  return withRunBundleStoreLock(
    input.store,
    () => archiveRunBundleMediaLocked(input, acquisition.bytes),
    { label: 'run media archival' },
  );
}

export async function archiveCaptureMedia(
  request: MaterializeRunBundleRequest,
  acquisitionSize: number,
  requiredBytes = 0,
) {
  if (!request.archiveRoot) return;
  const result = await archiveRunBundleMediaLocked(
    {
      store: request.store,
      farmslotRoot: request.farmslotRoot,
      archiveRoot: request.archiveRoot,
      assertArchiveWriteRoom: request.assertArchiveWriteRoom,
      policy: request.policy,
    },
    acquisitionSize,
    requiredBytes,
    request,
  );
  if (result.archivedPaths.length) request.onMediaArchived?.(result);
}
