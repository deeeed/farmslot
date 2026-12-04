import { createHash } from 'node:crypto';
import { constants, existsSync, readFileSync, statSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  readRecordedEvidencePackage,
  type RecordedEvidencePackageReadIO,
} from '@farmslot/adapter-sdk';
import {
  type ArtifactRef,
  decisionArtifactBundleRef,
  DEFAULT_BRANCH,
  INHERITED_ACCEPTANCE_INPUT,
  isRecord,
  isTerminalRunStatus,
  type RecipeRunArtifactGroup,
  type Run,
  type RunArtifactBundleRef,
  type RunBundleRetainResult,
  type RunBundleRetentionPolicy,
  sanitizeLatestValidRecipeRunPointer,
  WORKER_TERMINAL_CONTRACT_INPUT,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { strictTaskRelativePathFromFarmslotRoot } from '@farmslot/protocol/runs/portable-bundle';
import { TASK_DIRECTORY_LAYOUT, type TaskActionInputLibrary } from '@farmslot/protocol/task-layout';
import {
  type AcquisitionTaskDirToken,
  archiveRunBundleMedia,
  flushRunBundleSpool,
  forgetAcquisitionFootprints,
  isRunBundleMedia,
  type MaterializedRunBundle,
  materializeRunBundle,
  type MaterializeRunBundleRequest,
  openRunBundleSpool,
  openRunBundleStore,
  parseRunBundleMissingData,
  readRetainedRunBundle,
  readRunBundleAvailability,
  reserveRunBundleMetadata,
  resolveRetainedRunBundleRef as localBundleRef,
  type RetainedRunBundleSnapshot,
  runBundleAdmissionUsage,
  RunBundleCapacityError,
  runBundleHousekeepingPaths,
  type RunBundleMediaArchiveResult,
  runBundleRefs,
  runBundleRetentionSettings,
  type RunBundleSpoolFlushResult,
  runBundleSpoolUsage,
  type RunBundleStore,
  withRunBundleStoreLock,
} from '@farmslot/run-bundle';

import { reportGatewayWarning } from '../chat/copilot-observer.js';
import { GATEWAY_OWNED_DIFF_ARTIFACT_PATHS } from '../core/artifact-copy-policy.js';
import { EVAL_TASK_FLOW, loadProjectVars, loadSlotVars } from '../core/config.js';
import { sha256File } from '../core/file-hash.js';
import {
  assertConfiguredRootPresent,
  assertHeavyWriteRoom,
  assertHeavyWriteRootPresent,
  HeavyWriteRefusedError,
} from '../core/heavy-write-room.js';
import { inferArtifactPurpose } from '../core/index.js';
import { isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  ORCHESTRATOR_LOCALITY,
  type SlotCopyAdmission,
  slotCopyFile,
  slotFileFingerprint,
  type SlotLocality,
} from '../core/slot-io.js';
import {
  assertStorageVolumePresent,
  isSeparateStorageVolume,
  storageVolumeError,
  storageVolumeRoot,
} from '../core/storage-volume.js';
import { loadContextFromArtifactRoot } from '../live-recipe/context.js';
import { farmslotRoot } from '../projects/repo-root.js';
import {
  getAllRunsWithArchived,
  getRun,
  getRunWithArchived,
  isTaskDirectoryAdmitting,
  persistRunNow,
  recordRetainedArtifactBackfill,
  recordRunStorageArchive,
  runsDirectory,
  runTaskDirectories,
  shouldUseIsolatedRunsDir,
} from '../runs/store.js';

import { taskActionInputReferences, taskActionInputsAvailable } from './task-action-inputs.js';

export interface RunArtifactAcquisition {
  readonly media: ArtifactRef[];
  beforeCopy(locality: SlotLocality): SlotCopyAdmission;
  acquireMedia: NonNullable<MaterializeRunBundleRequest['acquireMedia']>;
}

/** Writer-only IO: retain metadata before asking a slot to transfer its media. */
export function createRunArtifactAcquisition(run: Run): RunArtifactAcquisition {
  if (!run.taskFile) throw new Error('Artifact acquisition requires a task directory.');
  const taskFile = run.taskFile;
  const generation = run.engineState?.generation;
  const taskDir = path.dirname(taskFile);
  const media = new Map<string, ArtifactRef>();
  const sources = new Map<string, { locality: SlotLocality; source: string }>();
  const assertCurrent = () => {
    const current = getRun(run.id);
    if (!current || current.taskFile !== taskFile || current.engineState?.generation !== generation)
      throw new Error('Run attempt changed while acquiring retained media.');
  };
  return {
    get media() {
      return [...media.values()];
    },
    beforeCopy: (locality) => async (source, destination) => {
      const relative = path.relative(taskDir, destination).split(path.sep).join('/');
      if (!isRunBundleMedia(relative)) return true;
      if (relative.startsWith('../') || path.isAbsolute(relative))
        throw new Error('Artifact acquisition escapes its task.');
      assertCurrent();
      const identity = await slotFileFingerprint(locality, source);
      const previous = media.get(relative);
      if (previous?.sha256 && previous.sha256 !== identity.sha256)
        throw new Error('Media changed during inventory acquisition.');
      media.set(relative, {
        path: relative,
        purpose: inferArtifactPurpose(relative.replace(/^artifacts\//u, '')),
        sha256: identity.sha256,
        sizeBytes: identity.size,
      });
      sources.set(relative, { locality, source });
      return false;
    },
    acquireMedia: async (artifact, destination, maxBytes) => {
      assertCurrent();
      const source = sources.get(artifact.path) ?? {
        locality: ORCHESTRATOR_LOCALITY,
        source: path.join(taskDir, artifact.path),
      };
      await mkdir(path.dirname(destination), { recursive: true });
      await slotCopyFile(source.locality, source.source, destination, {
        maxBytes,
        phase: 'mirror',
        runId: run.id,
        slotId: run.slotId ?? undefined,
        label: artifact.path,
      });
      const identity = {
        sha256: await sha256File(destination),
        bytes: (await stat(destination)).size,
      };
      assertCurrent();
      return identity;
    },
  };
}

/** The home whose `run-bundles` directory is the gateway's retained bundle store. */
export function runBundleHome(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !process.env.FARMSLOT_HOME &&
    !paths.envOverrides.includes('FARMSLOT_RUNS_DIR') &&
    shouldUseIsolatedRunsDir(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-bundle-home');
  }
  return paths.layout === 2 ||
    process.env.FARMSLOT_HOME ||
    !paths.envOverrides.includes('FARMSLOT_RUNS_DIR')
    ? paths.home
    : path.dirname(paths.data.runBundles);
}

/** The farm's own run-bundles directory: the store root when no `storeRoot` is configured. */
function localRunBundleRoot(home: string): string {
  const paths = currentFarmPaths('gateway');
  return paths.layout === 2 ? paths.data.runBundles : path.join(home, 'run-bundles');
}

/** The retained bundle store root: the configured `storeRoot`, else the farm's run-bundles directory. */
export function runBundleStoreRoot(home = runBundleHome()): string {
  return runBundleRetentionSettings(home).storeRoot ?? localRunBundleRoot(home);
}

/** The hot local spool, beside the farm's own run-bundles directory on the gateway's volume. */
export function runBundleSpoolRoot(home = runBundleHome()): string {
  return path.join(path.dirname(localRunBundleRoot(home)), 'run-bundles-spool');
}

/**
 * A `storeRoot` on another volume is the cold tier: while it cannot take captures, runs
 * retain into the hot local spool instead. A store on the gateway's own volume stays the
 * single store it always was.
 */
export function runBundleTiered(home = runBundleHome()): boolean {
  const configured = runBundleRetentionSettings(home).storeRoot;
  if (configured === undefined) return false;
  if (separateStoreRoots.has(configured)) return true;
  // An unmounted store outside /Volumes reads as the device beneath its mount point, so the
  // identity recorded while it was mounted decides; otherwise detach would drop the tier.
  const separate =
    isSeparateStorageVolume(configured, localRunBundleRoot(home)) ||
    recordedSeparateStoreRoot() === configured;
  if (separate) separateStoreRoots.add(configured);
  return separate;
}

/** Roots this process has seen on their own volume; a detach never makes them local again. */
const separateStoreRoots = new Set<string>();

const separateStoreRecord = () => path.join(runsDirectory(), 'bundle-store-volume.json');

function recordedSeparateStoreRoot(): string | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(separateStoreRecord(), 'utf8'));
    return isRecord(value) && typeof value.root === 'string' ? value.root : undefined;
  } catch (error) {
    // No record yet: the store has never been seen mounted on a separate volume.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Kept beside the pairing once the mounted store is seen on its own volume. */
async function recordSeparateStoreRoot(root: string): Promise<void> {
  if (recordedSeparateStoreRoot() === root) return;
  const file = separateStoreRecord();
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ root })}\n`, { mode: 0o600 });
  await rename(temp, file);
}

interface ColdStoreState {
  offline?: string;
  /** Mounted, but its store.json names another Run store. */
  foreign?: boolean;
}

let ownerCheck: { key: string; paired: boolean } | undefined;

/** Whether the root's marker is this Run store's pairing; re-read only when either file changes. */
function coldOwnerPaired(owner: string, binding: string): boolean | undefined {
  const ownerInfo = statSync(owner, { throwIfNoEntry: false });
  if (!ownerInfo) return undefined;
  const bindingInfo = statSync(binding);
  const key = [ownerInfo, bindingInfo].map((i) => `${i.ino}:${i.mtimeMs}:${i.size}`).join('/');
  if (ownerCheck?.key === key) return ownerCheck.paired;
  const bindingJson = JSON.stringify(JSON.parse(readFileSync(binding, 'utf8')));
  let paired: boolean;
  try {
    paired = JSON.stringify(JSON.parse(readFileSync(owner, 'utf8'))) === bindingJson;
  } catch (error) {
    // If the cold volume detached between statSync and readFileSync, treat it as offline.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      code === 'ENOENT' ||
      code === 'ENXIO' ||
      code === 'EIO' ||
      code === 'ENOTDIR' ||
      code === 'ESTALE'
    ) {
      return undefined;
    }
    // A marker that is not JSON is not this store's pairing either.
    if (!(error instanceof SyntaxError)) throw error;
    paired = false;
  }
  ownerCheck = { key, paired };
  return paired;
}

function coldStoreState(home: string): ColdStoreState {
  if (!runBundleTiered(home)) return {};
  const root = runBundleStoreRoot(home);
  const volume = storageVolumeError(root);
  if (volume) return { offline: volume };
  // Once paired, the root must still hold this store's owner marker. An empty mount point or a
  // blank disk at the same path is offline, and so is a disk owned by another Run store: live
  // capture and reads use the spool, while archival refuses it by name. Before the first
  // pairing a missing root inside an existing parent is created, as before tiering.
  const binding = path.join(runsDirectory(), 'bundle-store.json');
  if (existsSync(binding)) {
    const paired = coldOwnerPaired(path.join(root, 'store.json'), binding);
    if (paired === undefined)
      return {
        offline: `Storage unavailable: ${root} has no store.json; its paired volume is not mounted.`,
      };
    return paired
      ? {}
      : {
          offline: `Storage unavailable: ${root} belongs to a different Run store; it is not the paired archive.`,
          foreign: true,
        };
  }
  return existsSync(root) || existsSync(path.dirname(root))
    ? {}
    : { offline: `Storage unavailable: ${root} and its parent are missing.` };
}

/** Why the tiered cold store cannot be used now; undefined while it is mounted and paired. */
export function coldRunBundleStoreOffline(home = runBundleHome()): string | undefined {
  return coldStoreState(home).offline;
}

function spooledBundle(home: string, digest: string): boolean {
  return (
    /^[a-f0-9]{64}$/u.test(digest) &&
    existsSync(path.join(runBundleSpoolRoot(home), 'sha256', digest, 'manifest.json'))
  );
}

let spoolNotice: string | undefined;

async function runBundleSpool(create: boolean, reason?: string): Promise<RunBundleStore> {
  const home = runBundleHome();
  const root = runBundleSpoolRoot(home);
  if (create) {
    await assertConfiguredRootPresent(home);
    if (!existsSync(path.join(runsDirectory(), 'bundle-store.json')))
      throw new HeavyWriteRefusedError(
        `${reason ?? 'Cold run-bundle store unavailable'}; the hot spool needs the existing bundle-store.json pairing.`,
      );
  }
  assertStorageVolumePresent(root);
  const spool = await openRunBundleSpool({ runsDir: runsDirectory(), root, create });
  if (reason) coldSeenOffline = true;
  if (reason && reason !== spoolNotice) {
    spoolNotice = reason;
    reportGatewayWarning(
      'run-bundle.spool',
      `Cold run-bundle store offline; runs retain into the local spool ${root} and archive once it returns. ${reason}`,
    );
  }
  return spool;
}

export async function runBundleStore(create = false): Promise<RunBundleStore> {
  if (create && process.env.FARMSLOT_SANDBOX_HOME)
    throw new Error('Sandbox gateways may only read the owning gateway retained bundle store.');
  const home = runBundleHome();
  const configured = runBundleRetentionSettings(home).storeRoot;
  const paths = currentFarmPaths('gateway');
  const root = runBundleStoreRoot(home);
  try {
    const offline = coldRunBundleStoreOffline(home);
    // The owning gateway opens the spool as startup does, so reads after a detach never fail
    // only because nothing has spooled yet; sandbox gateways stay read-only.
    if (offline)
      return await runBundleSpool(
        create || (!process.env.FARMSLOT_SANDBOX_HOME && !existsSync(runBundleSpoolRoot(home))),
        offline,
      );
    spoolNotice = undefined;
    if (configured) await assertHeavyWriteRootPresent(root, 'runBundleRetention.storeRoot');
    assertStorageVolumePresent(root);
    assertStorageVolumePresent(runsDirectory());
    const open = () =>
      openRunBundleStore({
        runsDir: runsDirectory(),
        home,
        ...(paths.layout === 2 ? { paths } : {}),
        create: create && !process.env.FARMSLOT_SANDBOX_HOME,
      });
    // Opening for writes creates the home and the runs directory, so both roots are checked first.
    if (create) {
      await Promise.all([
        assertConfiguredRootPresent(home),
        assertConfiguredRootPresent(runsDirectory()),
      ]);
    }
    const store = await open();
    if (create && configured && runBundleTiered(home)) await recordSeparateStoreRoot(configured);
    return store;
  } catch (error) {
    if (error instanceof HeavyWriteRefusedError)
      reportGatewayWarning(
        'run-bundle.capacity',
        `Retained capture paused; runs continue. ${error.message}`,
      );
    throw error;
  }
}

/** Reads resolve the hot spool first, then the paired cold store. */
export function runBundleRootFor(ref: RunArtifactBundleRef, home = runBundleHome()): string {
  return runBundleTiered(home) && spooledBundle(home, ref.bundleDigest)
    ? runBundleSpoolRoot(home)
    : runBundleStoreRoot(home);
}

/**
 * The store holding `ref`: a spooled bundle reads from the spool whether or not the cold
 * volume is mounted. One that already left the spool needs the cold store; while it is
 * offline the read refuses with RUN_ARTIFACTS_OFFLINE so callers can keep the run readable.
 */
export async function runBundleStoreFor(ref: RunArtifactBundleRef): Promise<RunBundleStore> {
  const home = runBundleHome();
  if (runBundleTiered(home) && spooledBundle(home, ref.bundleDigest)) return runBundleSpool(false);
  const offline = coldRunBundleStoreOffline(home);
  if (offline)
    throw new GatewayMethodError(
      'RUN_ARTIFACTS_OFFLINE',
      `Retained artifacts are archived on an offline volume. ${offline}`,
      { userAction: 'Reconnect the run-bundle archive volume to read these artifacts.' },
    );
  return runBundleStore();
}

/**
 * A retained bundle read that survives a concurrent flush: when the spool copy disappears
 * mid-read because it moved to the cold store, the read resolves again from there.
 */
export async function readRetainedBundleFor(
  ref: RunArtifactBundleRef,
  runId: string,
): Promise<RetainedRunBundleSnapshot> {
  const store = await runBundleStoreFor(ref);
  const flushedAway = (error: unknown) =>
    store.tier === 'spool' &&
    error instanceof Error &&
    'code' in error &&
    error.code === 'ENOENT' &&
    !spooledBundle(runBundleHome(), ref.bundleDigest);
  const cold = async () => readRetainedRunBundle(await runBundleStoreFor(ref), ref, runId);
  let snapshot: RetainedRunBundleSnapshot;
  try {
    snapshot = await readRetainedRunBundle(store, ref, runId);
  } catch (error) {
    if (!flushedAway(error)) throw error;
    return cold();
  }
  if (store.tier !== 'spool') return snapshot;
  return {
    ...snapshot,
    resolveEntry: async (file, options) => {
      try {
        return await snapshot.resolveEntry(file, options);
      } catch (error) {
        if (!flushedAway(error)) throw error;
        return (await cold()).resolveEntry(file, options);
      }
    },
    readText: async (file) => {
      try {
        return await snapshot.readText(file);
      } catch (error) {
        if (!flushedAway(error)) throw error;
        return (await cold()).readText(file);
      }
    },
  };
}

/** A run keeps capturing into the tier holding its current bundle until that bundle settles. */
async function runBundleWriteStore(run: Run): Promise<RunBundleStore> {
  const current = run.artifactBundle ?? run.output?.artifactBundle;
  const home = runBundleHome();
  if (
    current &&
    runBundleTiered(home) &&
    spooledBundle(home, localBundleRef(run, current).bundleDigest)
  )
    return runBundleSpool(true);
  return runBundleStore(true);
}

/** The spool admits against its own budget, never more than the paired store's cap. */
export async function retentionPolicyFor(store: RunBundleStore): Promise<RunBundleRetentionPolicy> {
  const policy = await retentionPolicy();
  if (store.tier !== 'spool') return policy;
  const { maxSpoolBytes } = runBundleRetentionSettings(runBundleHome());
  return { ...policy, maxStoreBytes: Math.min(policy.maxStoreBytes, maxSpoolBytes) };
}

let spoolFlush: Promise<RunBundleSpoolFlushResult | undefined> | undefined;

/**
 * Moves settled spooled bundles into the cold store once it is mounted and its existing
 * `bundle-store.json` pairing verifies; it never creates or repairs that pairing. A bundle
 * stays spooled while any run it belongs to is live. Concurrent triggers share one pass.
 */
export async function archiveRunBundleSpool(): Promise<RunBundleSpoolFlushResult | undefined> {
  if (process.env.FARMSLOT_SANDBOX_HOME) return undefined;
  const home = runBundleHome();
  if (!runBundleTiered(home) || !existsSync(path.join(runBundleSpoolRoot(home), 'store.json')))
    return undefined;
  const cold = coldStoreState(home);
  // A foreign disk at the paired path is refused by name; an absent one just waits.
  if (cold.foreign)
    throw new Error(`Run bundle root belongs to a different Run store. ${cold.offline}`);
  if (cold.offline) return undefined;
  spoolFlush ??= (async () => {
    const spool = await runBundleSpool(false);
    const cold = await runBundleStore();
    if (cold.tier) return undefined;
    const result = await flushRunBundleSpool({
      spool,
      cold,
      flushable: (manifest) =>
        manifest.runs.every(({ originalRunId }) => {
          const run = getRun(originalRunId);
          // A debrief still being prepared or answered writes its sidecar beside the bundle.
          const debrief = run?.taskDebrief?.status;
          return (
            !run ||
            (isTerminalRunStatus(run.status) &&
              debrief !== 'preparing' &&
              debrief !== 'prepared' &&
              debrief !== 'submitted')
          );
        }),
      assertColdWriteRoom: assertRunBundleWriteRoom,
    });
    if (result.archivedDigests.length)
      console.info(
        `[run-retention] archived ${result.archivedDigests.length} spooled bundles to ${cold.root}; ${result.pendingDigests.length} stay with live runs`,
      );
    return result;
  })().finally(() => {
    spoolFlush = undefined;
  });
  return spoolFlush;
}

/** Fire-and-forget trigger for run end, the hourly pass, startup and a storage-volume change. */
export function requestRunBundleSpoolFlush(trigger: string): void {
  archiveRunBundleSpool().catch((error: unknown) => {
    // Recoverable by design: the flush removes a spool copy only after its cold copy verified,
    // so a failed pass (volume dropped, pairing refused) keeps every byte and the next trigger retries.
    reportGatewayWarning(
      'run-bundle.spool',
      `Spooled run-bundle archival (${trigger}) failed; spool data is kept and retried. ${(error as Error).message}`,
    );
  });
}

export interface RunBundleSpoolStatus {
  root: string;
  bundles: number;
  bytes: number;
  maxBytes: number;
  coldOffline?: string;
  /** The spool exists but cannot be opened (for example a corrupt store.json). */
  error?: string;
}

/** The hot spool's state, or undefined when the store is single-tier. */
export async function runBundleSpoolStatus(): Promise<RunBundleSpoolStatus | undefined> {
  const home = runBundleHome();
  if (!runBundleTiered(home)) return undefined;
  const root = runBundleSpoolRoot(home);
  const coldOffline = coldRunBundleStoreOffline(home);
  const { maxSpoolBytes } = runBundleRetentionSettings(home);
  const base = { root, maxBytes: maxSpoolBytes, ...(coldOffline ? { coldOffline } : {}) };
  if (!existsSync(path.join(root, 'store.json'))) return { ...base, bundles: 0, bytes: 0 };
  try {
    return { ...base, ...(await runBundleSpoolUsage(await runBundleSpool(false))) };
  } catch (error) {
    // Doctor reports a spool it cannot open as a failed check instead of failing its section.
    return { ...base, bundles: 0, bytes: 0, error: (error as Error).message };
  }
}

/** A disconnected store pauses capture without preventing the gateway from running. */
export async function initializeRunBundleStore(): Promise<void> {
  if (process.env.FARMSLOT_SANDBOX_HOME) return;
  try {
    await runBundleStore(true);
  } catch (error) {
    // Store opening already published the capacity warning; only storage refusal is recoverable.
    if (!(error instanceof HeavyWriteRefusedError)) throw error;
  }
  // The cold volume may have returned while the gateway was down.
  requestRunBundleSpoolFlush('startup');
  watchColdStoreOwner();
}

let coldStoreWatch: NodeJS.Timeout | undefined;
let coldSeenOffline = false;

/**
 * Remount trigger for a store mounted outside /Volumes, where no mount notice exists; /Volumes
 * mounts are observed by the fleet's storage-volume watcher. One asynchronous stat a second of
 * the store's marker, off the event loop's synchronous path, for the owning gateway's lifetime.
 */
function watchColdStoreOwner(): void {
  if (coldStoreWatch || !runBundleTiered()) return;
  const root = runBundleStoreRoot();
  if (storageVolumeRoot(root)) return;
  const marker = path.join(root, 'store.json');
  coldSeenOffline = !existsSync(marker);
  let checking = false;
  coldStoreWatch = setInterval(() => {
    if (checking) return;
    checking = true;
    stat(marker)
      .then(
        () => true,
        (error: unknown) => {
          // Absence is the unmounted state this watch exists to see; anything else is reported.
          if (
            error instanceof Error &&
            'code' in error &&
            ['ENOENT', 'ENOTDIR'].includes(String(error.code))
          )
            return false;
          throw error;
        },
      )
      .then((present) => {
        if (present && coldSeenOffline) {
          console.info('[run-retention] cold run-bundle store returned; archiving spooled bundles');
          requestRunBundleSpoolFlush('cold store returned');
        }
        coldSeenOffline = !present;
      })
      .catch((error: unknown) =>
        reportGatewayWarning(
          'run-bundle.spool',
          `Cold run-bundle store availability unreadable: ${(error as Error).message}`,
        ),
      )
      .finally(() => {
        checking = false;
      });
  }, 1000);
  coldStoreWatch.unref();
}

/** Gateway shutdown ends the owner's remount watch. */
export function stopRunBundleStoreWatch(): void {
  if (coldStoreWatch) clearInterval(coldStoreWatch);
  coldStoreWatch = undefined;
}

async function assertRunBundleWriteRoom(root: string, copyBytes = 0): Promise<void> {
  try {
    await assertHeavyWriteRoom(root, process.env, copyBytes);
  } catch (error) {
    if (error instanceof HeavyWriteRefusedError)
      reportGatewayWarning(
        'run-bundle.capacity',
        `Retained capture paused; runs continue. ${error.message}`,
      );
    throw error;
  }
}

export function retainedRunBundleRef(
  run: Run,
  decisionId?: string,
  digest?: string,
): RunArtifactBundleRef {
  const decision = decisionId ? run.decisions.find(({ id }) => id === decisionId) : undefined;
  const payload = decision?.payload;
  let selected = decisionId
    ? decisionArtifactBundleRef(run, payload)
    : (run.artifactBundle ?? run.output?.artifactBundle);
  if (decisionId && !decision) throw new Error('The retained decision no longer exists.');
  if (digest) {
    const known = runBundleRefs(run).map(({ ref }) => ref);
    const requested = known.find(
      (ref) =>
        ref && (ref.bundleDigest === digest || localBundleRef(run, ref).bundleDigest === digest),
    );
    if (
      decisionId &&
      (!selected ||
        !requested ||
        localBundleRef(run, selected).bundleDigest !== localBundleRef(run, requested).bundleDigest)
    )
      throw new Error('The requested retained snapshot does not match this decision.');
    selected = requested;
  }
  if (!selected) {
    // A failed capture is the usual reason there is nothing retained, and its
    // message names the cause (an unmounted bundle volume, no write room), which
    // retaining again cannot fix. A run that retained something and then failed a
    // later refresh keeps that bundle, so a lookup for a replaced digest is not
    // the capture failure and must not quote it.
    const retainedNothing = runBundleRefs(run).length === 0;
    throw new GatewayMethodError(
      'RUN_ARTIFACTS_NOT_RETAINED',
      run.output?.captureError && retainedNothing
        ? `Run artifacts are not retained: ${run.output.captureError}`
        : 'Run artifacts are not retained.',
      { userAction: `farmslot runs bundle retain ${run.id}` },
    );
  }
  return localBundleRef(run, selected);
}

export async function retainedRunTaskDirectory(
  run: Run,
  ref = retainedRunBundleRef(run),
): Promise<string> {
  ref = localBundleRef(run, ref);
  return (await readRetainedBundleFor(ref, run.id)).taskDir;
}

/** Verify only the requested file, never all media just to open a report. */
export async function readRetainedRunText(
  run: Run,
  file: string,
  ref = retainedRunBundleRef(run),
): Promise<string> {
  ref = localBundleRef(run, ref);
  const bundle = await readRetainedBundleFor(ref, run.id);
  return bundle.readText(file);
}

/**
 * Verify a single retained text file's metadata size before allocating/hashing its contents so
 * oversized files (> `maxBytes`) are rejected without reading the full file into memory.
 */
export async function readRetainedRunTextBounded(
  run: Run,
  file: string,
  maxBytes: number,
  ref = retainedRunBundleRef(run),
): Promise<string> {
  ref = localBundleRef(run, ref);
  const bundle = await readRetainedBundleFor(ref, run.id);
  const entry = await bundle.resolveEntry(file, { metadataOnly: true });
  if (entry.bytes > maxBytes) {
    throw new GatewayMethodError('INVALID_PARAMS', `HTML artifact exceeds ${maxBytes}-byte limit`);
  }
  const text = await bundle.readText(file);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new GatewayMethodError('INVALID_PARAMS', `HTML artifact exceeds ${maxBytes}-byte limit`);
  }
  return text;
}

export async function retainedRunArtifactManifest(
  run: Run,
  ref = retainedRunBundleRef(run),
): Promise<ArtifactRef[]> {
  ref = localBundleRef(run, ref);
  const store = await runBundleStoreFor(ref);
  const { manifest, directory } = await readRetainedRunBundle(store, ref, run.id);
  const availability = await readRunBundleAvailability(store, ref, run.id);
  const pruned = new Set(availability.prunedPaths);
  const prefix = `tasks/${ref.taskKey}/`;
  const original = new Map(
    (run.output?.artifactManifest ?? []).map((artifact) => [artifact.path, artifact]),
  );
  return Promise.all(
    Object.entries(manifest.entries)
      .filter(([key]) => key.startsWith(prefix))
      .map(async ([key, entry]): Promise<ArtifactRef> => {
        const file = key.slice(prefix.length);
        let state: ArtifactRef['availability'] = pruned.has(key) ? 'pruned' : 'available';
        try {
          await stat(availability.archivedPaths?.[key] ?? path.join(directory, key));
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            state = pruned.has(key) ? 'pruned' : 'missing';
          else throw error;
        }
        return {
          ...original.get(file),
          availability: state,
          retentionRevision: availability.revision,
          bundleDigest: ref.bundleDigest,
          path: file,
          purpose:
            original.get(file)?.purpose ?? inferArtifactPurpose(file.replace(/^artifacts\//u, '')),
          sha256: entry.sha256,
          sizeBytes: entry.bytes,
        };
      }),
  );
}

/** Task-relative paths the bundle left out on purpose: sensitive names never enter it. */
export async function retainedRunExcludedPaths(
  run: Run,
  ref = retainedRunBundleRef(run),
): Promise<Set<string>> {
  ref = localBundleRef(run, ref);
  const { manifest } = await readRetainedBundleFor(ref, run.id);
  return new Set(
    (manifest.missingData ?? [])
      .map(parseRunBundleMissingData)
      .filter(({ reason }) => reason === 'excluded')
      .map(({ path: file }) => file),
  );
}

/** Optional retained metadata has one lookup policy shared by gate/report consumers. */
export async function readOptionalRetainedRunText(
  run: Run,
  file: string,
  selectedRef?: RunArtifactBundleRef,
): Promise<string | undefined> {
  if (!selectedRef && !run.artifactBundle && !run.output?.artifactBundle) return undefined;
  const ref = selectedRef ? localBundleRef(run, selectedRef) : retainedRunBundleRef(run);
  const bundle = await readRetainedBundleFor(ref, run.id);
  if (!bundle.manifest.entries[`tasks/${ref.taskKey}/${file}`]) return undefined;
  return readRetainedRunText(run, file, ref);
}

/** Manifest-indexed I/O feeds the sole SDK package reader. Missing/pruned files remain failures. */
export async function retainedEvidenceReadIO(
  run: Run,
  root: string,
  ref = retainedRunBundleRef(run),
): Promise<RecordedEvidencePackageReadIO> {
  ref = localBundleRef(run, ref);
  const bundle = await readRetainedBundleFor(ref, run.id);
  const prefix = `tasks/${ref.taskKey}/${root.replace(/\/$/u, '')}/`;
  const paths = Object.keys(bundle.manifest.entries)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  return {
    listPaths: async () => paths,
    readJson: async (relative) =>
      JSON.parse(await bundle.readText(path.posix.join(root, relative))),
    digestFile: async (relative) => {
      const entry = await bundle.resolveEntry(path.posix.join(root, relative));
      return `sha256:${entry.sha256}`;
    },
  };
}

export async function readRetainedEvidencePackage(
  run: Run,
  root: string,
  ref = retainedRunBundleRef(run),
) {
  return readRecordedEvidencePackage(root, await retainedEvidenceReadIO(run, root, ref));
}

export async function retentionPolicy(): Promise<RunBundleRetentionPolicy> {
  return runBundleRetentionSettings(runBundleHome()).policy;
}

const RETAINED_TASK_INPUTS = [
  INHERITED_ACCEPTANCE_INPUT,
  'inputs/handoff.json',
  'inputs/commit.json',
  WORKER_TERMINAL_CONTRACT_INPUT,
];

/** Qualify bytes before existing local task/contract parsers consume the captured tree. */
export async function qualifyRetainedRunMetadata(run: Run): Promise<void> {
  for (const file of [
    ...RETAINED_TASK_INPUTS,
    'artifacts/acceptance-status.json',
    'artifacts/latest-valid-recipe-run.json',
  ])
    await readOptionalRetainedRunText(run, file);
}

/** Release admission reservations by archiving them, with the package owner selecting safe paths. */
export async function archiveRunArtifactHousekeeping(includeReferencedMedia = true): Promise<void> {
  if (process.env.FARMSLOT_SANDBOX_HOME) return;
  const {
    runArchiveRoot,
    assertArchiveRoot,
    stageStoragePaths,
    finishStorageArchive,
    storageArchiveManifest,
  } = await import('../runs/storage-archive.js');
  const root = runArchiveRoot();
  const store = await runBundleStore(true);
  const staged = new Set<string>();
  await withRunBundleStoreLock(store, async () => {
    const entries = await runBundleHousekeepingPaths(store);
    if (!entries.length) return;
    await assertArchiveRoot(root);
    // One staging call per archive key, in selection order: one journal write for its entries.
    const byRun = new Map<string, { source: string; store: string }[]>();
    for (const entry of entries)
      byRun.set(entry.runId, [
        ...(byRun.get(entry.runId) ?? []),
        { source: entry.path, store: entry.store },
      ]);
    for (const [runId, files] of byRun) {
      if (await getRunWithArchived(runId))
        await recordRunStorageArchive(runId, storageArchiveManifest(root, runId));
      await stageStoragePaths(root, runId, files);
      staged.add(runId);
    }
  });
  for (const id of staged) {
    try {
      await finishStorageArchive(root, id);
    } catch (error) {
      console.error(
        `[run-retention] housekeeping archive ${id} failed; source/journal retained: ${(error as Error).message}`,
      );
    }
  }
  // Spooled media stays in the spool: moving it to the local run archive would bypass the spool
  // cap and leave it on this disk after the bundle flushes.
  if (includeReferencedMedia && store.tier !== 'spool')
    reportRunMediaArchive(
      await archiveRunBundleMedia({
        store,
        farmslotRoot: farmslotRoot(),
        archiveRoot: root,
        assertArchiveWriteRoom: assertRunBundleWriteRoom,
        policy: await retentionPolicyFor(store),
        acquisitionTaskDirs: acquisitionTaskDirToken,
      }),
    );
}

function reportRunMediaArchive(result: RunBundleMediaArchiveResult): void {
  if (!result.archivedPaths.length) return;
  reportGatewayWarning(
    result.pressure ? 'run-bundle.archive-pressure' : 'run-bundle.archive-age',
    `Archived ${result.archivedPaths.length} retained media files (${gib(result.reclaimedBytes)}); admission charges ${gib(result.chargedBytesAfter)} after archival. Evidence remains readable from the run archive.`,
  );
}

// Warn the farm well before capture admission refuses retained media at the store cap.
const RUN_BUNDLE_WARN_RATIO = 0.7;

// A run can still write its task dir just after its last update (slot release, staging media
// release, a grade), so a dir keeps its footprint only once its runs have been quiet this long.
const SETTLED_TASK_DIR_QUIET_MS = 15 * 60_000;

const writingTaskDirs = new Map<string, number>();
/** Writes begun per dir in this process; part of the token, so a walk spanning one keeps nothing. */
const taskDirWrites = new Map<string, number>();

/**
 * Holds a task dir live while the gateway writes it with no update of a run that names it
 * (a slot release copying artifacts back, an explicit backfill), and first drops its kept
 * acquisition footprint, so the dir is measured again once the write is over.
 */
export async function withTaskDirWrite<T>(directory: string, write: () => Promise<T>): Promise<T> {
  const dir = path.resolve(directory);
  writingTaskDirs.set(dir, (writingTaskDirs.get(dir) ?? 0) + 1);
  taskDirWrites.set(dir, (taskDirWrites.get(dir) ?? 0) + 1);
  try {
    // A sandbox gateway never writes the owning gateway's store, so it keeps no footprints. A
    // forget that cannot be made durable fails the write: after a restart the old size would
    // match again.
    if (!process.env.FARMSLOT_SANDBOX_HOME)
      await forgetAcquisitionFootprints(await runBundleStore(true), [dir]);
    return await write();
  } finally {
    const holds = writingTaskDirs.get(dir)! - 1;
    if (holds) writingTaskDirs.set(dir, holds);
    else writingTaskDirs.delete(dir);
  }
}

/**
 * Classifies gateway task dirs for acquisition accounting. A dir is live while a run naming it
 * has not ended, while it is being admitted or written, and until its runs have been quiet for a
 * while; eval experiment roots, which trials write without naming them, are always live. A
 * settled dir's token is its runs' ids and update times, so a later run update measures it
 * again. A dir no run names (a deleted run's) changes only when retention moves or removes it.
 */
export async function acquisitionTaskDirToken(now = Date.now()): Promise<AcquisitionTaskDirToken> {
  const owners = new Map<string, Run[]>();
  for (const run of await getAllRunsWithArchived())
    for (const directory of new Set(runTaskDirectories(run)))
      owners.set(directory, [...(owners.get(directory) ?? []), run]);
  return (directory) => {
    const dir = path.resolve(directory);
    if (
      isTaskDirectoryAdmitting(dir) ||
      writingTaskDirs.has(dir) ||
      path.basename(path.dirname(dir)) === EVAL_TASK_FLOW
    )
      return undefined;
    const writes = taskDirWrites.get(dir);
    const written = writes ? ` #w${writes}` : '';
    const runs = owners.get(dir);
    if (!runs) return `unowned${written}`;
    if (
      runs.some(
        (run) =>
          !isTerminalRunStatus(run.status) ||
          !(now - Date.parse(run.updatedAt) >= SETTLED_TASK_DIR_QUIET_MS),
      )
    )
      return undefined;
    return (
      runs
        .map((run) => `${run.id}@${run.updatedAt}`)
        .sort()
        .join(' ') + written
    );
  };
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
const mib = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

/** Whether admission's charged bytes call for a farm warning; pure so the threshold is testable. */
export function runBundleNearCapacity(
  chargedBytes: number,
  policy: Pick<RunBundleRetentionPolicy, 'maxStoreBytes'>,
): boolean {
  return chargedBytes >= policy.maxStoreBytes * RUN_BUNDLE_WARN_RATIO;
}

/** Hourly: warn the farm while there is still room, measured as admission charges it. Never throws. */
export async function warnRunBundleCapacity(): Promise<void> {
  try {
    const store = await runBundleStore(true);
    const policy = await retentionPolicyFor(store);
    const usage = await runBundleAdmissionUsage(store, farmslotRoot(), acquisitionTaskDirToken);
    if (runBundleNearCapacity(usage.total, policy))
      reportGatewayWarning(
        'run-bundle.capacity',
        `Run-bundle admission charges ${gib(usage.total)} of its ${gib(policy.maxStoreBytes)} cap (bundles ${gib(usage.store)}, reservations ${gib(usage.reservations)}, task trees ${gib(usage.acquisition)}). Old unpinned media archives at 85% toward 70%; check archive storage and pinned bundles if pressure persists.`,
      );
  } catch (error) {
    console.error(`[run-retention] run-bundle capacity check failed: ${(error as Error).message}`);
  }
}

/** Cleanup failure cannot discard a new run's report or bypass its normal capacity checks. */
async function tryArchiveRunArtifactHousekeeping(includeReferencedMedia = true): Promise<void> {
  try {
    await archiveRunArtifactHousekeeping(includeReferencedMedia);
  } catch (error) {
    console.error(
      `[run-retention] housekeeping unavailable; bytes retained and normal capacity checks continue: ${(error as Error).message}`,
    );
  }
}

export async function reserveRunArtifactMetadata(run: Run): Promise<void> {
  // Completed dispatch is durable admission evidence, including pre-reservation runs.
  // Monitoring/review must consume existing work without another cold admission scan.
  if (run.steps.some((step) => step.name === 'dispatch' && step.status === 'done')) return;
  let store: RunBundleStore;
  try {
    store = await runBundleStore(true);
  } catch (error) {
    // The store's capacity warning explains why capture is paused. Execution keeps its source
    // evidence and can proceed while the operator reconnects or frees the heavy-data volume.
    if (error instanceof HeavyWriteRefusedError) return;
    throw error;
  }
  const policy = await retentionPolicyFor(store);
  await persistRunNow(getRun(run.id) ?? run, 'retention admission');
  const reserve = () =>
    reserveRunBundleMetadata(store, run.id, policy, farmslotRoot(), acquisitionTaskDirToken);
  // Housekeeping walks the store under its lock, so dispatch waits for it only when capacity
  // refuses; the retention pass and captures run it otherwise (F322).
  try {
    await reserve();
  } catch (error) {
    if (!(error instanceof RunBundleCapacityError)) throw error;
    await tryArchiveRunArtifactHousekeeping();
    try {
      await reserve();
    } catch (retry) {
      if (store.tier === 'spool' && retry instanceof RunBundleCapacityError)
        reportSpoolFull(store.root, retry.message);
      throw retry;
    }
  }
}

export async function retainCapturedRunArtifacts(input: {
  run: Run;
  artifacts: readonly ArtifactRef[];
  manifestDigest: string;
  allowChanged?: boolean;
  existingRef?: RunArtifactBundleRef;
  sourceRef?: RunArtifactBundleRef;
  /** Task-relative files the gateway wrote after `sourceRef`, read from the live task directory. */
  gatewayFiles?: readonly string[];
  acquireMedia?: MaterializeRunBundleRequest['acquireMedia'];
  releaseStagingMedia?: boolean;
  commit(ref: RunArtifactBundleRef, missingData: string[]): Promise<void>;
}): Promise<MaterializedRunBundle> {
  if (!input.run.taskFile) throw new Error('Run has no captured task artifacts.');
  const store = await runBundleWriteStore(input.run);
  await assertRunBundleWriteRoom(store.root);
  const artifacts = [...input.artifacts];
  // Task-local inputs are the frozen control metadata consumed by review and QA readers.
  // The materializer checks containment and hashes each file while copying it.
  const taskDir = input.sourceRef
    ? await retainedRunTaskDirectory(input.run, input.sourceRef)
    : path.dirname(input.run.taskFile);
  for (const directory of [
    TASK_DIRECTORY_LAYOUT.inputs.relativePath,
    TASK_DIRECTORY_LAYOUT.taskActions.relativePath,
  ]) {
    try {
      for (const entry of await readdir(path.join(taskDir, directory), {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const file = path
          .relative(taskDir, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join('/');
        const actionInfo =
          directory === TASK_DIRECTORY_LAYOUT.taskActions.relativePath
            ? await stat(path.join(taskDir, file))
            : undefined;
        const previous = artifacts.findIndex((artifact) => artifact.path === file);
        if (previous < 0)
          artifacts.push({
            path: file,
            purpose: 'task-input',
            ...(directory === TASK_DIRECTORY_LAYOUT.taskActions.relativePath
              ? { sha256: await sha256File(path.join(taskDir, file)) }
              : {}),
            sizeBytes: actionInfo?.size ?? (await stat(path.join(taskDir, file))).size,
          });
        else if (directory === TASK_DIRECTORY_LAYOUT.taskActions.relativePath)
          artifacts[previous] = {
            ...artifacts[previous],
            sha256: await sha256File(path.join(taskDir, file)),
            sizeBytes: actionInfo?.size ?? (await stat(path.join(taskDir, file))).size,
          };
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  for (const file of [path.basename(input.run.taskFile), 'CHECKLIST.md', ...RETAINED_TASK_INPUTS]) {
    if (artifacts.some((artifact) => artifact.path === file)) continue;
    try {
      const bytes = await readFile(path.join(taskDir, file));
      artifacts.push({
        path: file,
        purpose: 'task-input',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.length,
      });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  const optionalReceipts = new Map<string, Buffer>();
  if (input.run.executionTemplate?.postRunDebrief === true) {
    for (const file of [
      TASK_DIRECTORY_LAYOUT.checklistWorkerMirror.relativePath,
      TASK_DIRECTORY_LAYOUT.workerSignalMirror.relativePath,
      TASK_DIRECTORY_LAYOUT.signal.relativePath,
    ]) {
      if (artifacts.some((artifact) => artifact.path === file)) continue;
      try {
        const actual = path.join(taskDir, file);
        const info = await lstat(actual);
        if (!info.isFile() || info.size > 1024 * 1024) continue;
        const handle = await open(
          actual,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.size !== info.size ||
            opened.ino !== info.ino ||
            opened.dev !== info.dev
          )
            continue;
          const buffer = Buffer.alloc(info.size + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead !== info.size) continue;
          const bytes = buffer.subarray(0, bytesRead);
          optionalReceipts.set(file, bytes);
          artifacts.push({
            path: file,
            purpose: 'task-input',
            sha256: createHash('sha256').update(bytes).digest('hex'),
            sizeBytes: bytes.length,
          });
        } finally {
          await handle.close();
        }
      } catch (error) {
        // A failed optional read lowers debrief coverage. Ordinary bundle inputs are unchanged.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
          console.warn(`[debrief] optional receipt unavailable for ${input.run.id}: ${file}`);
      }
    }
  }
  // The capture key names the content of every file the output identity leaves out: the gateway
  // diff files and the task files added above. Otherwise a capture after the gateway writes one
  // of them reuses the earlier bundle, which lacks the change, while the output lists it.
  const uncovered = await Promise.all(
    artifacts
      .filter(
        (artifact, index) =>
          index >= input.artifacts.length ||
          GATEWAY_OWNED_DIFF_ARTIFACT_PATHS.has(artifact.path) ||
          artifact.path.startsWith(`${TASK_DIRECTORY_LAYOUT.taskActions.relativePath}/`),
      )
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(async ({ path: file, sha256 }) => {
        const identity = [
          file,
          sha256 ??
            (await sha256File(
              path.join(
                input.gatewayFiles?.includes(file) ? path.dirname(input.run.taskFile!) : taskDir,
                file,
              ),
            )),
        ];
        return identity;
      }),
  );
  const capture = materializeRunBundle({
    store,
    // Only near capacity: housekeeping walks every run and intent under the store lock, which
    // cost captures up to a minute each when it ran on every one. The hourly retention pass
    // and admission refusals still run it. The materializer protects this run and its source
    // snapshot while moving referenced media.
    housekeepBeforeCapture: () => tryArchiveRunArtifactHousekeeping(false),
    farmslotRoot: farmslotRoot(),
    acquisitionTaskDirs: acquisitionTaskDirToken,
    ...(store.tier === 'spool'
      ? {}
      : { archiveRoot: (await import('../runs/storage-archive.js')).runArchiveRoot() }),
    assertArchiveWriteRoom: assertRunBundleWriteRoom,
    onMediaArchived: reportRunMediaArchive,
    run: input.run,
    artifacts,
    optionalReceipts,
    taskDir,
    gatewayFiles: input.gatewayFiles && {
      taskDir: path.dirname(input.run.taskFile),
      paths: input.gatewayFiles,
    },
    manifestDigest: input.manifestDigest,
    captureKey: JSON.stringify([
      input.run.taskFile,
      input.run.engineState?.generation,
      input.manifestDigest,
      ...uncovered,
    ]),
    policy: await retentionPolicyFor(store),
    allowChanged: input.allowChanged,
    acquireMedia: input.acquireMedia,
    // An existing bundle in the other tier is not this capture's to reuse.
    existingRef:
      input.existingRef &&
      (store.tier === 'spool') ===
        spooledBundle(runBundleHome(), localBundleRef(input.run, input.existingRef).bundleDigest)
        ? input.existingRef
        : undefined,
    commit: async (ref, missingData) => {
      const latest = getRun(input.run.id);
      if (
        latest &&
        latest.artifactBundle?.bundleDigest !== input.run.artifactBundle?.bundleDigest &&
        latest.artifactBundle?.bundleDigest !== ref.bundleDigest
      )
        throw new Error(
          'A newer retained capture committed while this snapshot was being acquired.',
        );
      await input.commit(ref, missingData);
      // Only the gateway's acquisition tree is regenerable. Slot trees and task inputs stay intact.
      if (
        input.releaseStagingMedia &&
        strictTaskRelativePathFromFarmslotRoot(farmslotRoot(), input.run.taskFile)
      ) {
        const unavailable = new Set(
          missingData.map((entry) => parseRunBundleMissingData(entry).path),
        );
        for (const artifact of input.artifacts) {
          // Quota-deferred, changed or unidentified media may be the last source copy.
          if (
            !isRunBundleMedia(artifact.path) ||
            !artifact.sha256 ||
            unavailable.has(artifact.path)
          )
            continue;
          await rm(path.join(path.dirname(input.run.taskFile!), artifact.path), { force: true });
        }
      }
    },
  });
  if (store.tier !== 'spool') return capture;
  try {
    const retained = await capture;
    if (
      retained.missingData.some(
        (entry) => parseRunBundleMissingData(entry).reason === 'media-capacity',
      )
    )
      reportSpoolFull(store.root, 'deferred media past its cap; sources stay in the task');
    return retained;
  } catch (error) {
    if (error instanceof RunBundleCapacityError)
      reportSpoolFull(store.root, (error as Error).message);
    throw error;
  }
}

function reportSpoolFull(root: string, detail: string): void {
  const { maxSpoolBytes } = runBundleRetentionSettings(runBundleHome());
  reportGatewayWarning(
    'run-bundle.spool',
    `Local run-bundle spool ${root} reached its ${mib(maxSpoolBytes)} cap (runBundleRetention.maxSpoolBytes). Reconnect the archive volume so settled bundles move out. ${detail}`,
  );
}

/** Explicit backfill preserves the captured inventory and every historical decision/verdict. */
export async function retainRunArtifacts(runId: string): Promise<RunBundleRetainResult> {
  const run = await getRunWithArchived(runId);
  if (!run?.taskFile || !run.output)
    throw new Error('Run has no captured output inventory to retain.');
  const commitSlotId = run.slotId ?? run.releasedCheckout?.slotId;
  if (isTerminalRunStatus(run.status) && commitSlotId) {
    const { parksBranchCommits, parkRunBranchCommits } =
      await import('../run-lifecycle/validation-run-commits.js');
    if (parksBranchCommits(run)) {
      const vars = await loadSlotVars(commitSlotId);
      if (vars.projectName !== run.project)
        throw new Error('Recorded slot now belongs to another project; commit retention refused.');
      const project = await loadProjectVars(run.project);
      await parkRunBranchCommits(run, vars, (await import('../core/exec.js')).execOnSlot, {
        defaultBranch: project.projectJson.default_branch ?? DEFAULT_BRANCH,
        dataOnly: true,
      });
    }
  }
  const output = run.output;
  const backfill = {
    taskFile: run.taskFile,
    generation: run.engineState?.generation,
    manifestDigest: output.manifestDigest,
  };
  if (output.artifactBundle) {
    const ref = localBundleRef(run, output.artifactBundle);
    const bundle = await readRetainedBundleFor(ref, run.id);
    const entries = Object.keys(bundle.manifest.entries);
    const present = await Promise.all(
      entries.map(async (file) => {
        try {
          await stat(path.join(bundle.directory, file));
          return true;
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
          throw error;
        }
      }),
    );
    if (present.every(Boolean))
      return {
        ref: output.artifactBundle,
        missingData: output.retentionMissingData ?? bundle.manifest.missingData ?? [],
      };
  }
  const acquisition = createRunArtifactAcquisition(run);
  // Acquisition is explicit. A viewer never refreshes a mirror or asks a slot for files.
  const missing = await Promise.all(
    output.artifactManifest.map(async (artifact) => {
      try {
        await stat(path.join(path.dirname(run.taskFile!), artifact.path));
        return false;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
        throw error;
      }
    }),
  );
  // The mirror refresh writes the task dir before the commit updates the run, and may fail.
  return withTaskDirWrite(path.dirname(run.taskFile), async () => {
    if (missing.some(Boolean) && run.slotId) {
      const { refreshArtifactMirror } = await import('./artifact-mirror.js');
      await refreshArtifactMirror(run, { acquisition });
    }
    const result = await retainCapturedRunArtifacts({
      run,
      artifacts: output.artifactManifest,
      acquireMedia: acquisition.acquireMedia,
      manifestDigest: output.manifestDigest,
      allowChanged: true,
      existingRef: output.artifactBundle,
      releaseStagingMedia: true,
      commit: (ref, missingData) =>
        recordRetainedArtifactBackfill(runId, { ...backfill, ref, missingData }),
    });
    return { ref: result.ref, missingData: result.missingData };
  });
}

interface RetainedRecipeRunSummary {
  root: string;
  raw: unknown;
  recipeRunId: string | null;
  promoted: boolean;
}

/** One metadata selection policy for retained reports and inherited recipe inputs. */
export async function retainedRecipeRunSummaries(run: Run, ref = retainedRunBundleRef(run)) {
  const inventory = await retainedRunArtifactManifest(run, ref);
  const paths = new Set(inventory.map(({ path }) => path));
  const pointer = paths.has('artifacts/latest-valid-recipe-run.json')
    ? sanitizeLatestValidRecipeRunPointer(
        JSON.parse(await readRetainedRunText(run, 'artifacts/latest-valid-recipe-run.json', ref)),
      )
    : null;
  const roots = [
    ...new Set(
      inventory
        .filter(({ path: file }) => path.posix.basename(file) === 'summary.json')
        .map(({ path: file }) => path.posix.dirname(file)),
    ),
  ];
  const summaries: RetainedRecipeRunSummary[] = [];
  for (const root of ['artifacts', ...roots.filter((root) => root !== 'artifacts')]) {
    let raw: unknown = null;
    if (paths.has(`${root}/summary.json`)) {
      const text = await readRetainedRunText(run, `${root}/summary.json`, ref);
      try {
        raw = JSON.parse(text);
      } catch (error) {
        // A malformed execution must not hide the run's report. The canonical package reader reports it.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    const recipeRunId =
      isRecord(raw) && typeof raw.recipeRunId === 'string' ? raw.recipeRunId : null;
    const promoted = Boolean(pointer && root === `artifacts/${pointer.relativeArtifactRoot}`);
    summaries.push({ root, raw, recipeRunId, promoted });
  }
  return { inventory, summaries };
}

/** Qualify frozen executable inputs before inheriting either code or acceptance. */
export interface RetainedTaskActionInputState {
  actions: TaskActionInputLibrary[];
  available: boolean;
}

export async function retainedTaskActionInputs(
  run: Run,
  ref = retainedRunBundleRef(run),
  references?: readonly TaskActionInputLibrary[],
  /** Claims from attempts the publication did not select; presence-checked only. */
  supersededReferences: readonly TaskActionInputLibrary[] = [],
): Promise<RetainedTaskActionInputState> {
  const selected = references === undefined ? await retainedRecipeRunSummaries(run, ref) : null;
  const actions = selected
    ? taskActionInputReferences(selectedRetainedRecipeGroup(selected.summaries)?.raw)
    : [...(references ?? [])];
  const superseded = selected ? [] : [...supersededReferences];
  const referenced = [...actions, ...superseded];
  if (!referenced.length) return { actions, available: true };
  const inventory = selected?.inventory ?? (await retainedRunArtifactManifest(run, ref));
  const files = inventory.filter(({ path: file }) =>
    file.startsWith(`${TASK_DIRECTORY_LAYOUT.taskActions.relativePath}/`),
  );
  if (!files.length) return { actions: referenced, available: false };
  for (const file of files) {
    try {
      await readRetainedRunText(run, file.path, ref);
    } catch (error) {
      throw new Error(
        `Task-action input read failed for ${referenced.flatMap(({ actionNames }) => actionNames).join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  const taskDir = await retainedRunTaskDirectory(run, ref);
  if (!(await taskActionInputsAvailable(taskDir, actions, superseded)))
    throw new Error(`Captured task-action inputs are missing for ${run.id}.`);
  return { actions, available: true };
}

// A retained bundle is content-addressed. Each read still checks every retained file (one stat
// each); the groups derived from them are reused until a file's state or the run changes.
const RECIPE_GROUP_CACHE_SIZE = 64;
const recipeGroupCache = new Map<string, Promise<RecipeRunArtifactGroup[]>>();

/** Group discovery uses only the immutable manifest and lightweight execution metadata. */
export async function retainedRecipeRunGroups(
  run: Run,
  ref = retainedRunBundleRef(run),
): Promise<RecipeRunArtifactGroup[]> {
  const inventory = await retainedRunArtifactManifest(run, ref);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        run.id,
        run.updatedAt,
        localBundleRef(run, ref).bundleDigest,
        runBundleRootFor(localBundleRef(run, ref)),
        inventory.map((artifact) => [
          artifact.path,
          artifact.availability,
          artifact.retentionRevision,
        ]),
      ]),
    )
    .digest('hex');
  const cached = recipeGroupCache.get(key);
  if (cached) return cached;
  const groups = readRetainedRecipeRunGroups(run, ref);
  recipeGroupCache.set(key, groups);
  groups.catch(() => recipeGroupCache.delete(key));
  if (recipeGroupCache.size > RECIPE_GROUP_CACHE_SIZE)
    recipeGroupCache.delete(recipeGroupCache.keys().next().value!);
  return groups;
}

async function readRetainedRecipeRunGroups(
  run: Run,
  ref: RunArtifactBundleRef,
): Promise<RecipeRunArtifactGroup[]> {
  const { inventory, summaries } = await retainedRecipeRunSummaries(run, ref);
  const taskDir = await retainedRunTaskDirectory(run, ref);
  const paths = new Set(inventory.map(({ path }) => path));
  const groups: RecipeRunArtifactGroup[] = [];
  for (const { root, raw, recipeRunId, promoted } of summaries) {
    const artifacts = inventory
      .filter(({ path: file }) => file.startsWith(`${root}/`))
      .map((artifact) => ({
        ...artifact,
        path: `artifacts/${artifact.path.slice(root.length + 1)}`,
      }));
    const context = await loadContextFromArtifactRoot({
      run,
      artifactRoot: path.join(taskDir, root),
      recipeRunId,
      source: 'recipe-run-artifacts',
      selectionReason: 'latest-run',
      isStale: false,
      retained: {
        artifactManifest: artifacts,
        readText: async (relative) =>
          paths.has(`${root}/${relative}`)
            ? readRetainedRunText(run, `${root}/${relative}`, ref)
            : null,
      },
    });
    groups.push({
      source: 'recipe-run-artifacts',
      selectionReason: 'latest-run',
      isStale: false,
      recipeRunId,
      artifactRoot: path.join(taskDir, root),
      artifactManifest: artifacts,
      recipeJson: null,
      recipeQualityArtifact: null,
      qualityReport: null,
      workerLearnings: null,
      ...context,
      artifactBundle: ref,
      id: root === 'artifacts' ? 'current-artifacts' : (recipeRunId ?? root),
      label:
        root === 'artifacts'
          ? 'Retained run artifacts'
          : promoted
            ? 'Latest passing evidence'
            : root.slice('artifacts/'.length),
      groupKind:
        root === 'artifacts' ? 'current-artifacts' : promoted ? 'latest-valid' : 'live-run',
      promoted,
      status:
        isRecord(raw) && (raw.status === 'pass' || raw.status === 'fail') ? raw.status : 'unknown',
    });
  }
  return groups;
}

export function selectedRetainedRecipeGroup<
  T extends Pick<RecipeRunArtifactGroup, 'promoted' | 'recipeRunId'>,
>(groups: T[]): T | undefined {
  return (
    groups.find((group) => group.promoted) ?? groups.find((group) => group.recipeRunId) ?? groups[0]
  );
}

/** Presentation reads get a retained task root without rewriting lifecycle authority. */
export async function retainedArtifactRun(run: Run): Promise<Run> {
  if (!run.artifactBundle && !run.output?.artifactBundle)
    return { ...run, taskFile: null, liveRecipeContext: null };
  const taskDir = await retainedRunTaskDirectory(run);
  return {
    ...run,
    taskFile: path.join(taskDir, path.basename(run.taskFile ?? 'TASK.md')),
    liveRecipeContext: null,
  };
}
