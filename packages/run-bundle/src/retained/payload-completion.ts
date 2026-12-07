import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type {
  Run,
  RunArtifactBundleRef,
  RunBundleManifest,
  RunBundleRetentionPolicy,
} from '@farmslot/protocol';

import { isRunBundleMedia } from '../copy-tree.js';
import { resolvePathInsideRoot } from '../safe-paths.js';

import { chargedCaptureBytes } from './admission.js';
import { recordBundleBytes, recordedBundleBytes, writeAvailabilityRecord } from './charge-cache.js';
import { copyHashed, readOptional, syncPath } from './io.js';
import { withBundleLock, withRunBundleCleanupLock, withRunBundleStoreLock } from './locks.js';
import { archiveCaptureMedia } from './media-archive.js';
import {
  readRetainedManifest,
  readRetainedRunBundle,
  readRunBundleAvailability,
} from './reader.js';
import { timeBundleOp } from './timing.js';
import {
  DEFAULT_RUN_BUNDLE_RETENTION,
  hasCode,
  type MaterializeRunBundleRequest,
  parseRunBundleMissingData,
  payloadKey,
  resolveRetainedRunBundleRef,
  type RunBundleAvailability,
  RunBundleCapacityError,
  type RunBundlePayloadIdentity,
  runBundleRefs,
  type RunBundleStore,
  STORE_LOCK,
} from './types.js';

type ManifestEntryTuple = [string, RunBundleManifest['entries'][string]];

/**
 * Payloads the run's other bundles already hold, by content. A recapture's media is
 * usually byte-identical to the previous capture's, so it is cloned from the store
 * instead of fetched from the slot again. Read from manifests; no directory walk.
 */
async function retainedPayloadsByContent(
  store: RunBundleStore,
  run: Run,
  exceptDigest: string,
): Promise<Map<string, string[]>> {
  const payloads = new Map<string, string[]>();
  const digests = new Set<string>();
  for (const { ref } of runBundleRefs(run)) {
    const { storeId, bundleDigest } = resolveRetainedRunBundleRef(run, ref);
    if (storeId === store.id && bundleDigest !== exceptDigest) digests.add(bundleDigest);
  }
  for (const digest of digests) {
    let retained: Awaited<ReturnType<typeof readRetainedManifest>>;
    try {
      retained = await readRetainedManifest(store, digest);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue; // archived: the slot copy remains the source
      throw error;
    }
    const { directory, manifest } = retained;
    const availabilityRaw = await readOptional(
      path.join(store.root, 'availability', `${digest}.json`),
    );
    const availability: RunBundleAvailability | undefined = availabilityRaw
      ? JSON.parse(availabilityRaw)
      : undefined;
    // A deferred payload may be listed without being stored (or stored by a later repair):
    // every listed entry is a candidate, and cloning skips one that isn't on disk.
    for (const [key, meta] of Object.entries(manifest.entries)) {
      const candidates = payloads.get(payloadKey(meta)) ?? [];
      candidates.push(resolvePathInsideRoot(directory, key));
      if (availability?.archivedPaths?.[key]) candidates.push(availability.archivedPaths[key]);
      payloads.set(payloadKey(meta), candidates);
    }
  }
  return payloads;
}

/** Clones the first candidate still on disk (copy-on-write where the volume allows it). */
async function cloneRetainedPayload(
  candidates: string[],
  destination: string,
  maxBytes: number,
): Promise<RunBundlePayloadIdentity | undefined> {
  for (const source of candidates) {
    try {
      // Not on disk (deferred, or archived since the lookup), or not the size it claims.
      if ((await stat(source)).size !== maxBytes) continue;
      await copyFile(source, destination, constants.COPYFILE_FICLONE);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue;
      throw error;
    }
    return copyHashed(destination, null, maxBytes);
  }
  return undefined;
}

async function collectPendingPayloads(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  directory: string,
  manifest: RunBundleManifest,
  availability: RunBundleAvailability,
  prefix: string,
): Promise<{ pending: ManifestEntryTuple[]; localKeys: Set<string> }> {
  const pending: ManifestEntryTuple[] = [];
  const localKeys = new Set<string>();
  for (const [key, meta] of Object.entries(manifest.entries)) {
    if (!key.startsWith(prefix)) continue;
    const target = resolvePathInsideRoot(directory, key);
    try {
      await stat(target);
      localKeys.add(key);
      continue;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    if (availability.archivedPaths?.[key]) {
      // Replaying a capture uses its verified archive instead of downloading it again.
      const retained = await readRetainedRunBundle(request.store, ref, request.run.id);
      await retained.resolveEntry(key.slice(prefix.length));
      continue;
    }
    pending.push([key, meta]);
  }
  return { pending, localKeys };
}

async function admitPendingPayloads(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  directory: string,
  manifest: RunBundleManifest,
  policy: RunBundleRetentionPolicy,
  acquisitionSize: number,
  prefix: string,
  pending: ManifestEntryTuple[],
  localKeys: Set<string>,
  reservation: string,
  missing: string[],
): Promise<{ selected: ManifestEntryTuple[]; remaining: number }> {
  const admission = { label: `media admission of run ${request.run.id}` };
  return withBundleLock(request.store, STORE_LOCK, admission, async () => {
    const selected: ManifestEntryTuple[] = [];
    if (!pending.length) return { selected, remaining: 0 };
    // The presence check above already says which manifest entries are on disk, so the
    // bundle's bytes follow from the manifest; this also corrects a record a crash left stale.
    let present = (await stat(path.join(directory, 'manifest.json'))).size;
    for (const [key, meta] of Object.entries(manifest.entries))
      if (!key.startsWith(prefix) || localKeys.has(key)) present += meta.bytes;
    await recordBundleBytes(request.store, ref.bundleDigest, present);
    await archiveCaptureMedia(
      request,
      acquisitionSize,
      pending.reduce((bytes, [, meta]) => bytes + meta.bytes, 0) + policy.metadataReserveBytes,
    );
    let storeAvailable =
      policy.maxStoreBytes - (await chargedCaptureBytes(request, acquisitionSize));
    let bundleAvailable = policy.maxBundleBytes - present;
    let remaining = 0;
    for (const [key, meta] of pending) {
      const relative = key.slice(prefix.length);
      const reserve = isRunBundleMedia(relative) ? policy.metadataReserveBytes : 0;
      if (meta.bytes > Math.min(storeAvailable - reserve, bundleAvailable)) {
        if (request.archiveRoot)
          throw new RunBundleCapacityError(
            `Cannot retain media-capacity:${relative}; pinned media or metadata still occupies capacity. Source retained; retry after freeing capacity.`,
          );
        missing.push(`media-capacity:${relative}`);
        continue;
      }
      selected.push([key, meta]);
      storeAvailable -= meta.bytes;
      bundleAvailable -= meta.bytes;
      remaining += meta.bytes;
    }
    if (selected.length) {
      // Reserve the complete transfer once, including its partially written bytes.
      const handle = await open(reservation, 'wx', 0o600);
      try {
        await handle.truncate(remaining);
      } finally {
        await handle.close();
      }
    }
    return { selected, remaining };
  });
}

async function fetchPayloadToTemp(
  request: MaterializeRunBundleRequest,
  relative: string,
  meta: RunBundleManifest['entries'][string],
  temp: string,
  retainedElsewhere: Map<string, string[]>,
): Promise<RunBundlePayloadIdentity> {
  const retained = isRunBundleMedia(relative) ? retainedElsewhere.get(payloadKey(meta)) : undefined;
  // Verified against the manifest below like any other source.
  const fromStore = retained && (await cloneRetainedPayload(retained, temp, meta.bytes));
  if (fromStore) return fromStore;
  if (request.acquireMedia && isRunBundleMedia(relative)) {
    return request.acquireMedia(
      { path: relative, purpose: 'artifact', sha256: meta.sha256, sizeBytes: meta.bytes },
      temp,
      meta.bytes,
    );
  }
  const root = request.gatewayFiles?.paths.includes(relative)
    ? request.gatewayFiles.taskDir
    : request.taskDir;
  const source = resolvePathInsideRoot(await realpath(root), relative);
  if ((await realpath(source)) !== source) throw new Error('Retained repair source is redirected.');
  return copyHashed(source, temp, meta.bytes);
}

async function transferAdmittedPayload(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  directory: string,
  repairStage: string,
  prefix: string,
  entry: ManifestEntryTuple,
  retainedElsewhere: Map<string, string[]>,
  consumeReservation: (bytes: number) => Promise<void>,
  missing: string[],
  restored: Set<string>,
): Promise<void> {
  const [key, meta] = entry;
  const relative = key.slice(prefix.length);
  const target = resolvePathInsideRoot(directory, key);
  const temp = path.join(repairStage, `${randomUUID()}.tmp`);
  try {
    const copied = await fetchPayloadToTemp(request, relative, meta, temp, retainedElsewhere);
    await withRunBundleStoreLock(request.store, async () => {
      if (copied.sha256 !== meta.sha256 || copied.bytes !== meta.bytes) {
        missing.push(`changed:${relative}`);
        await rm(temp, { force: true });
      } else {
        await chmod(temp, 0o400);
        await syncPath(temp);
        await mkdir(path.dirname(target), { recursive: true });
        // Charged before it is visible: a crash or failed rename over-counts until
        // the next repair admission re-derives the record, never under-counts.
        await recordBundleBytes(
          request.store,
          ref.bundleDigest,
          (await recordedBundleBytes(request.store, ref.bundleDigest)) + meta.bytes,
        );
        await rename(temp, target);
        await syncPath(path.dirname(target));
        restored.add(key);
      }
      await consumeReservation(meta.bytes);
    });
  } catch (error) {
    await withRunBundleCleanupLock(request.store, async () => {
      await rm(temp, { force: true });
      await consumeReservation(meta.bytes);
    });
    if (hasCode(error, 'ENOENT')) missing.push(`missing:${relative}`);
    // A source that grew past its captured size has changed since capture.
    else if (hasCode(error, 'EFBIG')) missing.push(`changed:${relative}`);
    else throw error;
  }
}

async function completeRetainedPayloadsUntimed(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  directory: string,
  manifest: RunBundleManifest,
  acquisitionSize: number,
): Promise<string[]> {
  const policy = request.policy ?? DEFAULT_RUN_BUNDLE_RETENTION;
  // The capture-scoped lock excludes another repair. Global admission remains free during IO.
  const repairStage = path.join(request.store.root, 'staging', ref.bundleDigest);
  await withRunBundleStoreLock(request.store, async () => {
    await rm(repairStage, { recursive: true, force: true });
    await mkdir(repairStage, { recursive: true });
  });
  const reservation = path.join(repairStage, '.reservation');
  const prefix = `tasks/${ref.taskKey}/`;
  const missing = (manifest.missingData ?? []).filter((entry) => {
    const { reason, path: relative } = parseRunBundleMissingData(entry);
    return (
      (reason !== 'missing' && reason !== 'media-capacity') ||
      !manifest.entries[`${prefix}${relative}`]
    );
  });
  const restored = new Set<string>();
  const availability = await readRunBundleAvailability(request.store, ref, request.run.id);
  try {
    const { pending, localKeys } = await collectPendingPayloads(
      request,
      ref,
      directory,
      manifest,
      availability,
      prefix,
    );
    const { selected: admitted, remaining: initialRemaining } = await admitPendingPayloads(
      request,
      ref,
      directory,
      manifest,
      policy,
      acquisitionSize,
      prefix,
      pending,
      localKeys,
      reservation,
      missing,
    );
    let remaining = initialRemaining;
    // Called under the store lock with the payload commit or failed-transfer cleanup.
    const consumeReservation = async (bytes: number) => {
      const next = remaining - bytes;
      if (!next) await rm(reservation, { force: true });
      else {
        const handle = await open(reservation, 'r+');
        try {
          await handle.truncate(next);
        } finally {
          await handle.close();
        }
      }
      remaining = next;
    };
    const retainedElsewhere = admitted.length
      ? await retainedPayloadsByContent(request.store, request.run, ref.bundleDigest)
      : new Map<string, string[]>();
    for (const entry of admitted) {
      await transferAdmittedPayload(
        request,
        ref,
        directory,
        repairStage,
        prefix,
        entry,
        retainedElsewhere,
        consumeReservation,
        missing,
        restored,
      );
    }
    await withRunBundleStoreLock(request.store, async () => {
      if (!restored.size) return;
      await readRetainedRunBundle(request.store, ref, request.run.id);
      const file = path.join(request.store.root, 'availability', `${ref.bundleDigest}.json`);
      const prior = await readOptional(file);
      const current: RunBundleAvailability = prior
        ? JSON.parse(prior)
        : { revision: 0, prunedPaths: [] };
      await writeAvailabilityRecord(request.store, file, {
        ...current,
        revision: current.revision + 1,
        prunedPaths: current.prunedPaths.filter((key) => !restored.has(key)),
      });
    });
    return missing;
  } finally {
    await withRunBundleCleanupLock(request.store, () =>
      rm(repairStage, { recursive: true, force: true }),
    );
  }
}

export function completeRetainedPayloads(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  directory: string,
  manifest: RunBundleManifest,
  acquisitionSize: number,
): Promise<string[]> {
  return timeBundleOp('payloadCompletion', () =>
    completeRetainedPayloadsUntimed(request, ref, directory, manifest, acquisitionSize),
  );
}

export async function commitRetainedPayloads(
  request: MaterializeRunBundleRequest,
  ref: RunArtifactBundleRef,
  manifest: RunBundleManifest,
): Promise<string[]> {
  const retained = await readRetainedRunBundle(request.store, ref, request.run.id);
  const availability = await readRunBundleAvailability(request.store, ref, request.run.id);
  const prefix = `tasks/${ref.taskKey}/`;
  const unavailable = [...(manifest.missingData ?? [])];
  for (const key of Object.keys(manifest.entries)) {
    if (!key.startsWith(prefix)) continue;
    try {
      await stat(
        availability.archivedPaths?.[key] ?? resolvePathInsideRoot(retained.directory, key),
      );
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      unavailable.push(`missing:${key.slice(prefix.length)}`);
    }
  }
  // The report has a durable, readable identity before any bulk transport starts.
  await request.commit(ref, [...new Set(unavailable)]);
  return [...new Set(unavailable)];
}
