import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  RUN_BUNDLE_VERSION,
  type RunArtifactBundleRef,
  type RunBundleManifest,
  type RunBundleRetentionPolicy,
} from '@farmslot/protocol';
import { strictTaskRelativePathFromFarmslotRoot } from '@farmslot/protocol/runs/portable-bundle';

import { isRunBundleMedia } from '../copy-tree.js';
import { decisionHistoryFile } from '../decision-history.js';
import { sha256Text } from '../hashing.js';
import { assertSafeBundleSegment } from '../safe-paths.js';

import { acquisitionBytes } from './acquisition-scan.js';
import { chargedCaptureBytes } from './admission.js';
import { loadOrCreateCaptureIntent, resumeExistingCapture } from './capture-intent.js';
import {
  type ArtifactStageContext,
  type StageBudgetState,
  stageSingleArtifact,
} from './capture-staging.js';
import {
  chargedStoreBytes,
  publishBundleDirectory,
  recordBundleBytes,
  reservedMetadataBytes,
} from './charge-cache.js';
import { atomicJson, copyHashed, syncPath } from './io.js';
import { withBundleLock } from './locks.js';
import { archiveCaptureMedia } from './media-archive.js';
import { commitRetainedPayloads, completeRetainedPayloads } from './payload-completion.js';
import { readRetainedRunBundle } from './reader.js';
import { assertStorePairing } from './store.js';
import {
  assertPolicy,
  bundleDirectory,
  type CaptureIntent,
  captureIntentsDirectory,
  DEFAULT_RUN_BUNDLE_RETENTION,
  hasCode,
  type MaterializedRunBundle,
  type MaterializeRunBundleRequest,
  REPAIR_LOCK_HOLD_LIMIT_MS,
  repairLockName,
  RUN_BUNDLE_ARCHIVE_HIGH_RATIO,
  STORE_LOCK,
} from './types.js';

async function maybeHousekeepBeforeCapture(
  request: MaterializeRunBundleRequest,
  policy: RunBundleRetentionPolicy,
  acquisitionSize: number,
): Promise<void> {
  if (!request.housekeepBeforeCapture) return;
  const { store, run } = request;
  // The archiver's own pressure test (archiveRunBundleMediaLocked), with this capture's
  // declared bytes and its manifest reserve as the required room. Read under the store lock
  // and released before housekeeping, which takes it itself; admission checks again under it.
  // The run record, its decision history and the manifest are charged too. The history is
  // the whole journal, an upper bound of the prefix the capture freezes under its lock. An
  // artifact without a declared size cannot be bounded, so it always tidies first.
  let historySize = 0;
  for (const directory of [store.runsDir, path.join(store.runsDir, 'archive')]) {
    try {
      historySize = (await stat(decisionHistoryFile(path.join(directory, `${run.id}.json`)))).size;
      break;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }
  const declared =
    request.artifacts.reduce((total, artifact) => total + (artifact.sizeBytes ?? 0), 0) +
    // As the bundle stores them: the run record pretty-printed and its decision history.
    Buffer.byteLength(JSON.stringify(request.run, null, 2)) +
    historySize +
    Buffer.byteLength(JSON.stringify(request.artifacts)) +
    request.artifacts.length * 300 +
    4096 +
    policy.metadataReserveBytes;
  // Under the lock: a cold charge walks the store and can record a legacy bundle's bytes.
  const charged =
    acquisitionSize +
    (await withBundleLock(
      store,
      STORE_LOCK,
      { label: `capacity check of run ${run.id}` },
      async () => (await chargedStoreBytes(store)) + (await reservedMetadataBytes(store)),
    ));
  if (
    request.artifacts.some((artifact) => artifact.sizeBytes === undefined) ||
    charged >= policy.maxStoreBytes * RUN_BUNDLE_ARCHIVE_HIGH_RATIO ||
    charged + declared > policy.maxStoreBytes
  )
    await request.housekeepBeforeCapture();
}

function createInitialManifest(
  request: MaterializeRunBundleRequest,
  intent: CaptureIntent,
  runPath: string,
  taskKey: string,
): RunBundleManifest {
  return {
    version: RUN_BUNDLE_VERSION,
    profile: 'reference',
    exportedAt: intent.exportedAt,
    bundleId: intent.bundleId,
    source: { farmslotRoot: request.farmslotRoot, runIds: [request.run.id] },
    remapPolicy: 'preserve-ids',
    runs: [
      {
        originalRunId: request.run.id,
        runPath,
        taskKey,
        taskRelativePath:
          strictTaskRelativePathFromFarmslotRoot(request.farmslotRoot, request.run.taskFile) ??
          undefined,
      },
    ],
    entries: {
      [runPath]: {
        path: runPath,
        sha256: sha256Text(intent.runJson),
        bytes: Buffer.byteLength(intent.runJson),
      },
    },
  };
}

async function publishStagedCapture(
  request: MaterializeRunBundleRequest,
  intent: CaptureIntent,
  intentPath: string,
  stage: string,
  runPath: string,
  taskKey: string,
  manifest: RunBundleManifest,
  policy: RunBundleRetentionPolicy,
  budget: StageBudgetState,
) {
  const { store, run } = request;
  const raw = `${JSON.stringify(manifest, null, 2)}\n`;
  if (
    budget.bundleBytes + Buffer.byteLength(raw) > policy.maxBundleBytes ||
    budget.storeBytes + Buffer.byteLength(raw) > policy.maxStoreBytes
  )
    throw new Error('Run bundle manifest exceeds reserved capacity.');
  await writeFile(path.join(stage, runPath), intent.runJson, { mode: 0o400, flush: true });
  await writeFile(path.join(stage, 'manifest.json'), raw, { mode: 0o400, flush: true });
  await syncPath(path.join(stage, 'runs'));
  await syncPath(stage);
  const bundleDigest = sha256Text(raw);
  const destination = bundleDirectory(store, bundleDigest);
  await mkdir(path.dirname(destination), { recursive: true });
  // Persist identity before publishing, so a crash in the reference commit reuses it.
  intent.bundleDigest = bundleDigest;
  await atomicJson(intentPath, intent);
  await recordBundleBytes(store, bundleDigest, budget.stagedBytes + Buffer.byteLength(raw));
  await publishBundleDirectory(store, bundleDigest, stage, destination);
  const ref: RunArtifactBundleRef = {
    storeId: store.id,
    bundleDigest,
    taskKey,
    manifestDigest: request.manifestDigest,
  };
  const remaining = await commitRetainedPayloads(request, ref, manifest);
  intent.committed = false;
  intent.runJson = '';
  await atomicJson(intentPath, intent);
  await rm(path.join(store.root, 'reservations', `${run.id}.json`), { force: true });
  return { ref, manifest, missingData: remaining };
}

async function captureBundleUnderLock(
  request: MaterializeRunBundleRequest,
  policy: RunBundleRetentionPolicy,
  acquisitionSize: number,
) {
  const { store, run } = request;
  await archiveCaptureMedia(request, acquisitionSize);
  const taskKey = run.id;
  const intentPath = path.join(
    captureIntentsDirectory(store),
    `${sha256Text(`${run.id}:${request.captureKey}`)}.json`,
  );
  const { intent, historyFile } = await loadOrCreateCaptureIntent(request, intentPath);
  if (intent.bundleDigest) return resumeExistingCapture(request, intent, intentPath, taskKey);
  const stage = path.join(store.root, 'staging', intent.bundleId);
  // A crashed pre-publication copy has no committed reference and can be restarted.
  await rm(stage, { recursive: true, force: true });
  await mkdir(path.join(stage, 'runs'), { recursive: true });
  await mkdir(path.join(stage, 'tasks', taskKey), { recursive: true });
  const runPath = `runs/${run.id}.json`;
  const manifest = createInitialManifest(request, intent, runPath, taskKey);
  const missingData: string[] = [];
  const initialBundleBytes = Buffer.byteLength(intent.runJson) + (intent.decisionHistoryBytes ?? 0);
  const budget: StageBudgetState = {
    bundleBytes: initialBundleBytes,
    stagedBytes: initialBundleBytes,
    storeBytes:
      (await chargedCaptureBytes(request, acquisitionSize)) + (intent.decisionHistoryBytes ?? 0),
  };
  const ordered = [...request.artifacts].sort(
    (a, b) =>
      Number(isRunBundleMedia(a.path)) - Number(isRunBundleMedia(b.path)) ||
      a.path.localeCompare(b.path),
  );
  const manifestReserve = Buffer.byteLength(JSON.stringify(ordered)) + ordered.length * 300 + 4096;
  const stageCtx: ArtifactStageContext = {
    request,
    stage,
    taskKey,
    taskRoot: await realpath(request.taskDir),
    gatewayRoot: request.gatewayFiles && (await realpath(request.gatewayFiles.taskDir)),
    gatewayPaths: new Set(request.gatewayFiles?.paths),
    manifest,
    policy,
    acquisitionSize,
    manifestReserve,
    budget,
    missingData,
  };
  try {
    if (intent.decisionHistoryBytes) {
      if (
        budget.bundleBytes + manifestReserve > policy.maxBundleBytes ||
        budget.storeBytes + manifestReserve > policy.maxStoreBytes
      )
        throw new Error('Run bundle decision history exceeds reserved capacity.');
      const key = decisionHistoryFile(runPath);
      const copied = await copyHashed(
        historyFile,
        path.join(stage, key),
        intent.decisionHistoryBytes,
        true,
      );
      manifest.entries[key] = { path: key, ...copied };
    }
    for (const artifact of [
      ...ordered.filter(({ path: artifactPath }) => !request.optionalReceipts?.has(artifactPath)),
      ...ordered.filter(({ path: artifactPath }) => request.optionalReceipts?.has(artifactPath)),
    ]) {
      await stageSingleArtifact(stageCtx, artifact);
    }
    if (missingData.length) manifest.missingData = missingData;
    return await publishStagedCapture(
      request,
      intent,
      intentPath,
      stage,
      runPath,
      taskKey,
      manifest,
      policy,
      budget,
    );
  } catch (error) {
    // Keep a published capture pinned by its persisted intent until commit/recovery.
    if (!intent.bundleDigest) await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/** Materialize farmrun v1 from one captured inventory, then fence its Run reference under the lock. */
export async function materializeRunBundle(
  request: MaterializeRunBundleRequest,
): Promise<MaterializedRunBundle> {
  const { store, run } = request;
  assertSafeBundleSegment(run.id, 'run id');
  await assertStorePairing(store);
  const policy = request.policy ?? DEFAULT_RUN_BUNDLE_RETENTION;
  assertPolicy(policy);
  const acquisitionScan = await acquisitionBytes(
    request.farmslotRoot,
    request.acquisitionTaskDirs && {
      store: request.store,
      classify: request.acquisitionTaskDirs,
    },
  );
  const acquisitionSize = acquisitionScan.bytes;
  await maybeHousekeepBeforeCapture(request, policy, acquisitionSize);
  const capture = { label: `capture of run ${run.id}` };
  const captured = await withBundleLock(store, STORE_LOCK, capture, () =>
    captureBundleUnderLock(request, policy, acquisitionSize),
  );
  const repair = { label: `repair of run ${run.id}`, holdLimitMs: REPAIR_LOCK_HOLD_LIMIT_MS };
  return withBundleLock(store, repairLockName(captured.ref.bundleDigest), repair, async () => {
    const missingData = await completeRetainedPayloads(
      request,
      captured.ref,
      bundleDirectory(store, captured.ref.bundleDigest),
      captured.manifest,
      acquisitionSize,
    );
    return withBundleLock(store, STORE_LOCK, { label: `commit of run ${run.id}` }, async () => {
      await readRetainedRunBundle(store, captured.ref, run.id);
      await request.commit(captured.ref, missingData);
      const intentPath = path.join(
        captureIntentsDirectory(store),
        `${sha256Text(`${run.id}:${request.captureKey}`)}.json`,
      );
      const intent: CaptureIntent = JSON.parse(await readFile(intentPath, 'utf8'));
      intent.committed = true;
      intent.runJson = '';
      await atomicJson(intentPath, intent);
      return { ...captured, missingData, acquisitionScan };
    });
  });
}
