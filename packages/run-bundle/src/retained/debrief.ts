import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import {
  type RunArtifactBundleRef,
  type RunBundleRetentionPolicy,
  TASK_DIRECTORY_LAYOUT,
  type TaskDebrief,
} from '@farmslot/protocol';

import {
  adjustStableStoreCharge,
  chargedStoreBytes,
  readBundleRecord,
  reservedMetadataBytes,
  storeStamps,
} from './charge-cache.js';
import { atomicJson, physicalBytes, readOptional } from './io.js';
import { withRunBundleStoreLock } from './locks.js';
import { readRetainedManifest } from './reader.js';
import { assertStorePairing } from './store.js';
import {
  assertPolicy,
  BUNDLE_DIGEST,
  bundleDirectory,
  hasCode,
  RunBundleCapacityError,
  runBundleDebriefDirectory,
  type RunBundleStore,
} from './types.js';

function runBundleDebriefPath(root: string, runId: string, digest: string): string {
  if (!BUNDLE_DIGEST.test(digest)) throw new Error('Invalid debrief bundle digest.');
  const file = path.join(root, 'task-debrief', `${digest}.json`);
  return existsSync(file)
    ? file
    : path.join(
        runBundleDebriefDirectory(root, runId, digest),
        TASK_DIRECTORY_LAYOUT.debrief.relativePath,
      );
}

export function readRunBundleDebrief(
  root: string,
  runId: string,
  digest: string,
): { file: string; bytes: Buffer } | undefined {
  const file = runBundleDebriefPath(root, runId, digest);
  try {
    const info = lstatSync(file);
    if (
      !info.isFile() ||
      info.size > 4 * 1024 * 1024 ||
      realpathSync(file) !== path.join(realpathSync(root), path.relative(root, file))
    )
      throw new Error('Retained debrief lies outside its bundle or exceeds its size limit.');
    return { file, bytes: readFileSync(file) };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

/** Seal the optional sidecar under the same lock and capacity accounting as its bundle. */
export async function retainRunBundleDebrief(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  record: TaskDebrief,
  policy: RunBundleRetentionPolicy,
  assertCurrent: () => void,
): Promise<void> {
  await assertStorePairing(store);
  assertPolicy(policy);
  await withRunBundleStoreLock(store, async () => {
    const runId = record.identity.runId;
    if (!runId || ref.storeId !== store.id || !BUNDLE_DIGEST.test(ref.bundleDigest))
      throw new Error('Invalid retained debrief identity.');
    const { manifest } = await readRetainedManifest(store, ref.bundleDigest);
    if (!manifest.runs.some(({ originalRunId }) => originalRunId === runId))
      throw new Error('Debrief does not belong to this retained bundle.');
    const file = path.join(store.root, 'task-debrief', `${ref.bundleDigest}.json`);
    const raw = `${JSON.stringify(record, null, 2)}\n`;
    const existing = await readOptional(file);
    if (existing !== undefined) {
      if (existing !== raw) throw new Error('Retained debrief already has different bytes.');
      return;
    }
    const bytes = Buffer.byteLength(raw);
    const bundleBytes =
      (await readBundleRecord(store, ref.bundleDigest)) ??
      (await physicalBytes(bundleDirectory(store, ref.bundleDigest)));
    // The accepted capture already passed acquisition admission. Charge the new
    // retained bytes here without rescanning the farm's task trees.
    const charged = (await chargedStoreBytes(store)) + (await reservedMetadataBytes(store));
    if (bytes + bundleBytes > policy.maxBundleBytes || bytes + charged > policy.maxStoreBytes)
      throw new RunBundleCapacityError('Run bundle capacity exhausted while retaining debrief.');
    const stamps = await storeStamps(store);
    assertCurrent();
    await atomicJson(file, record);
    await adjustStableStoreCharge(store, 'task-debrief', stamps, bytes);
  });
}
