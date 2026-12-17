import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { ArtifactRef, RunBundleManifest, RunBundleRetentionPolicy } from '@farmslot/protocol';

import {
  isRunBundleMedia,
  shouldSkipBundleFile,
  shouldSkipBundleFilesystemEntry,
} from '../copy-tree.js';
import { assertSafeBundleRelativePath, resolvePathInsideRoot } from '../safe-paths.js';

import { chargedCaptureBytes } from './admission.js';
import { copyHashed } from './io.js';
import { archiveCaptureMedia } from './media-archive.js';
import {
  hasCode,
  type MaterializeRunBundleRequest,
  OPTIONAL_RECEIPT_UNAVAILABLE,
  recordExpectedArtifact,
  RunBundleCapacityError,
} from './types.js';

export interface StageBudgetState {
  bundleBytes: number;
  stagedBytes: number;
  storeBytes: number;
}

export interface ArtifactStageContext {
  request: MaterializeRunBundleRequest;
  stage: string;
  taskKey: string;
  taskRoot: string;
  gatewayRoot: string | undefined;
  gatewayPaths: Set<string>;
  manifest: RunBundleManifest;
  policy: RunBundleRetentionPolicy;
  acquisitionSize: number;
  manifestReserve: number;
  budget: StageBudgetState;
  missingData: string[];
}

async function stageOptionalReceipt(
  ctx: ArtifactStageContext,
  artifact: ArtifactRef,
  receipt: Buffer,
): Promise<void> {
  const { request, stage, taskKey, manifest, policy, manifestReserve, budget, missingData } = ctx;
  if (
    receipt.byteLength >
    Math.min(
      policy.maxBundleBytes - budget.bundleBytes - manifestReserve,
      policy.maxStoreBytes - budget.storeBytes - manifestReserve,
    )
  )
    return;
  const key = `tasks/${taskKey}/${artifact.path}`;
  const destination = path.join(stage, key);
  // Stage outside the bundle so a partial optional payload cannot become
  // visible even when the failure also prevents removing it immediately.
  const temporary = `${stage}.receipt-${randomUUID()}`;
  try {
    await mkdir(temporary);
    const staged = path.join(temporary, 'receipt');
    await writeFile(staged, receipt, { mode: 0o400, flush: true });
    await mkdir(path.dirname(destination), { recursive: true });
    await rename(staged, destination);
  } catch (error) {
    // A failed optional receipt reduces debrief coverage only.
    missingData.push(`${OPTIONAL_RECEIPT_UNAVAILABLE}:${artifact.path}`);
    console.warn(
      `[run-bundle] optional receipt refused for ${request.run.id}: ${(error as Error).name}`,
    );
    return;
  } finally {
    try {
      await rm(temporary, { recursive: true, force: true });
    } catch (error) {
      // Bundle housekeeping reclaims abandoned staging directories.
      console.warn(
        `[run-bundle] optional receipt staging cleanup deferred: ${(error as Error).name}`,
      );
    }
  }
  manifest.entries[key] = {
    path: key,
    sha256: artifact.sha256!,
    bytes: receipt.byteLength,
  };
  budget.bundleBytes += receipt.byteLength;
  budget.stagedBytes += receipt.byteLength;
  budget.storeBytes += receipt.byteLength;
}

async function resolveArtifactSourceSize(
  ctx: ArtifactStageContext,
  artifact: ArtifactRef,
): Promise<{ source: string; size: number } | undefined> {
  const { request, taskKey, taskRoot, gatewayRoot, gatewayPaths, manifest, missingData } = ctx;
  const source = resolvePathInsideRoot(
    gatewayRoot && gatewayPaths.has(artifact.path) ? gatewayRoot : taskRoot,
    artifact.path,
  );
  // Payload completion fetches identified media through acquireMedia, never from this tree,
  // so the manifest pairs the digest with the acquired size even when a stale staging copy
  // of another size is still here.
  if (
    request.acquireMedia &&
    isRunBundleMedia(artifact.path) &&
    artifact.sha256 &&
    artifact.sizeBytes !== undefined
  )
    return { source, size: artifact.sizeBytes };
  try {
    if ((await realpath(source)) !== source || !(await lstat(source)).isFile())
      throw new Error(`Artifact is redirected: ${artifact.path}`);
    return { source, size: (await stat(source)).size };
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    recordExpectedArtifact(manifest, taskKey, artifact);
    missingData.push(`missing:${artifact.path}`);
    return undefined;
  }
}

async function ensureStageCapacity(
  ctx: ArtifactStageContext,
  artifact: ArtifactRef,
  size: number,
  media: boolean,
): Promise<number> {
  const { request, policy, acquisitionSize, manifestReserve, budget } = ctx;
  // Keep manifest overhead and the protected report/metadata reserve ahead of media.
  let available = Math.min(
    policy.maxBundleBytes - budget.bundleBytes - manifestReserve,
    policy.maxStoreBytes -
      budget.storeBytes -
      manifestReserve -
      (media ? policy.metadataReserveBytes : 0),
  );
  if (media && size > available && request.archiveRoot) {
    const before = await chargedCaptureBytes(request, acquisitionSize);
    await archiveCaptureMedia(
      request,
      acquisitionSize,
      budget.storeBytes - before + size + manifestReserve + policy.metadataReserveBytes,
    );
    budget.storeBytes += (await chargedCaptureBytes(request, acquisitionSize)) - before;
    available = Math.min(
      policy.maxBundleBytes - budget.bundleBytes - manifestReserve,
      policy.maxStoreBytes - budget.storeBytes - manifestReserve - policy.metadataReserveBytes,
    );
    if (size > available)
      throw new RunBundleCapacityError(
        `Cannot retain media-capacity:${artifact.path}; pinned media or metadata still occupies capacity. Source retained; retry after freeing capacity.`,
      );
  }
  return available;
}

export async function stageSingleArtifact(
  ctx: ArtifactStageContext,
  artifact: ArtifactRef,
): Promise<void> {
  const { request, stage, taskKey, manifest, budget, missingData } = ctx;
  assertSafeBundleRelativePath(artifact.path);
  if (
    shouldSkipBundleFile(path.posix.basename(artifact.path)) ||
    path.posix
      .dirname(artifact.path)
      .split('/')
      .some((segment) => shouldSkipBundleFilesystemEntry(segment, false))
  ) {
    missingData.push(`excluded:${artifact.path}`);
    return;
  }
  const receipt = request.optionalReceipts?.get(artifact.path);
  if (receipt) {
    await stageOptionalReceipt(ctx, artifact, receipt);
    return;
  }
  const located = await resolveArtifactSourceSize(ctx, artifact);
  if (!located) return;
  const { source, size } = located;
  const media = isRunBundleMedia(artifact.path);
  const expected =
    media && !artifact.sha256
      ? { ...artifact, sha256: (await copyHashed(source, null, size)).sha256 }
      : artifact;
  const available = await ensureStageCapacity(ctx, artifact, size, media);
  if (size > available) {
    if (!media)
      throw new Error(
        'Run bundle metadata capacity exhausted; free storage or raise gateway retention limits.',
      );
    recordExpectedArtifact(manifest, taskKey, expected, size);
    missingData.push(`media-capacity:${artifact.path}`);
    return;
  }
  if (media) {
    recordExpectedArtifact(manifest, taskKey, expected, size);
    budget.bundleBytes += size;
    budget.storeBytes += size;
    return;
  }
  const key = `tasks/${taskKey}/${artifact.path}`;
  const copied = await copyHashed(source, path.join(stage, key), Math.min(size, available));
  if (artifact.sha256 && copied.sha256 !== artifact.sha256.replace(/^sha256:/u, '')) {
    if (!request.allowChanged)
      throw new Error(`Captured artifact changed while retaining: ${artifact.path}`);
    missingData.push(`changed:${artifact.path}`);
  }
  manifest.entries[key] = { path: key, ...copied };
  budget.bundleBytes += copied.bytes;
  budget.stagedBytes += copied.bytes;
  budget.storeBytes += copied.bytes;
}
