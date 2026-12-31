import path from 'node:path';

import {
  type ArtifactRef,
  decisionArtifactBundleRef,
  type Run,
  type RunArtifactBundleRef,
  type RunBundleManifest,
  type RunBundleRetentionPolicy,
  type RunDecision,
} from '@farmslot/protocol';

export const DEFAULT_RUN_BUNDLE_RETENTION: Readonly<RunBundleRetentionPolicy> = {
  maxBundleBytes: 2 * 1024 ** 3,
  maxStoreBytes: 20 * 1024 ** 3,
  metadataReserveBytes: 512 * 1024 ** 2,
  mediaRetentionDays: 30,
};

/** Days a settled run keeps its storage before the gateway's hourly pass may move it (ADR-039 Amendment 8). */
export const DEFAULT_RUN_RETENTION_DAYS = 7;
/** Archives are kept until an operator opts in: the purge is permanent (ADR-039 Amendment 13). */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 0;

/** Local hot-spool budget used while a separate-volume `storeRoot` cannot take captures. */
export const DEFAULT_RUN_BUNDLE_SPOOL_BYTES = 5 * 1024 ** 3;

export const OPTIONAL_RECEIPT_UNAVAILABLE = 'optional-receipt-unavailable';

export const STORE_LOCK = 'bundle-store.lock';

/**
 * A published bundle charges its recorded bytes. Every change to a bundle directory
 * happens under the store lock and records its new size there, so admission reads
 * one small file per bundle instead of stat-ing every payload in the store.
 */
export const BUNDLE_DIGEST = /^[a-f0-9]{64}$/;

// Start above the 70% warning, with a 15-point gap to leave capture headroom and avoid churn.
export const RUN_BUNDLE_ARCHIVE_HIGH_RATIO = 0.85;
export const RUN_BUNDLE_ARCHIVE_LOW_RATIO = 0.7;

// A healthy store-lock holder finishes in minutes even on a loaded gateway; a repair
// holds its own lock for a whole media transfer. Past these, waiters treat it as stalled.
export const STORE_LOCK_HOLD_LIMIT_MS = 15 * 60_000;
export const REPAIR_LOCK_HOLD_LIMIT_MS = 60 * 60_000;

export interface RunBundleRetentionSettings {
  policy: RunBundleRetentionPolicy;
  storeRoot?: string;
  /** `runBundleRetention.runRetentionDays`: how long a settled run keeps its storage. */
  runRetentionDays: number;
  /** `runBundleRetention.archiveRetentionDays`: how long archived run storage is kept; 0 keeps it forever. */
  archiveRetentionDays: number;
  /** `runBundleRetention.maxSpoolBytes`: the local hot spool's admission cap. */
  maxSpoolBytes: number;
}

export interface RunBundleStore {
  version: 1;
  id: string;
  runsDir: string;
  root: string;
  /**
   * A hot local spool shares the Run store's pairing id and lock but holds bundles in its own
   * root until they are flushed to the paired cold root. Absent on the paired store itself.
   */
  tier?: 'spool';
}

export interface CaptureIntent {
  runId: string;
  key: string;
  bundleId: string;
  exportedAt: string;
  runJson: string;
  /** Journal prefix frozen with runJson; later appends belong to later captures. */
  decisionHistoryBytes?: number;
  /** The Run generation that captured it; earlier generations' packages are superseded. */
  generation?: number;
  bundleDigest?: string;
  committed?: boolean;
}

export interface RunBundlePayloadIdentity {
  sha256: string;
  bytes: number;
}

export interface MaterializeRunBundleRequest {
  store: RunBundleStore;
  farmslotRoot: string;
  run: Run;
  taskDir: string;
  /** Gateway-written files read from this directory instead of `taskDir`. */
  gatewayFiles?: { taskDir: string; paths: readonly string[] };
  artifacts: readonly ArtifactRef[];
  /** Optional receipts already read from the task. They are never fetched again. */
  optionalReceipts?: ReadonlyMap<string, Buffer>;
  manifestDigest: string;
  /** Persisted identity of this acquisition, including task and generation. */
  captureKey: string;
  existingRef?: RunArtifactBundleRef;
  policy?: RunBundleRetentionPolicy;
  /** Import extraction bytes outside the gateway acquisition roots. */
  stagingBytes?: number;
  /** Builds the classifier that lets settled task dirs be charged their kept footprint. */
  acquisitionTaskDirs?: AcquisitionTaskDirClassifier;
  /** Owning gateway's run archive root; media is moved here before capacity can defer it. */
  archiveRoot?: string;
  /**
   * Store housekeeping (archiving inactive reservations, abandoned stages and superseded
   * bundles). It walks every run and capture intent, so the capture runs it only when its own
   * admission could need the room: at the archive threshold, or when this capture would cross
   * the cap. It takes the store lock itself and must not throw.
   */
  housekeepBeforeCapture?: () => Promise<void>;
  assertArchiveWriteRoom?: RunBundleMediaArchiveRequest['assertArchiveWriteRoom'];
  onMediaArchived?: (result: RunBundleMediaArchiveResult) => void;
  /** Inventory is frozen before metadata commits; media transport writes only admitted bytes. */
  acquireMedia?: (
    artifact: ArtifactRef,
    destination: string,
    maxBytes: number,
  ) => Promise<RunBundlePayloadIdentity>;
  allowChanged?: boolean;
  /** Must fence and durably commit the Run reference before returning. */
  commit(ref: RunArtifactBundleRef, missingData: string[]): Promise<void>;
}

export interface AcquisitionScan {
  bytes: number;
  fileCount: number;
  /** Settled task dirs charged their kept footprint without a walk. */
  settledDirs: number;
  durationMs: number;
}

export interface MaterializedRunBundle {
  ref: RunArtifactBundleRef;
  manifest: RunBundleManifest;
  missingData: string[];
  acquisitionScan: AcquisitionScan;
}

/**
 * Classifies a gateway task dir (`<task root>/<flow>/<task>`) for acquisition accounting.
 * `undefined` means live: walked on every read. Any other value is a token that changes
 * whenever the dir may have changed; a settled dir is measured once per token and its
 * footprint kept in the store.
 */
export type AcquisitionTaskDirToken = (directory: string) => string | undefined;

/** Built only when a scan starts, so a caller that needs no scan pays nothing for it. */
export type AcquisitionTaskDirClassifier = () => Promise<AcquisitionTaskDirToken>;

export interface RunBundleAvailability {
  revision: number;
  prunedPaths: string[];
  /** Manifest entry key to a verified, durable archive file; older records omit this map. */
  archivedPaths?: Record<string, string>;
}

export interface RunBundleMediaArchiveResult {
  reclaimedBytes: number;
  archivedPaths: string[];
  pressure: boolean;
  chargedBytesBefore: number;
  chargedBytesAfter: number;
}

export interface RunBundleMediaArchiveRequest {
  store: RunBundleStore;
  farmslotRoot: string;
  archiveRoot: string;
  /** The host checks the destination volume's floor, including this copy's bytes. */
  assertArchiveWriteRoom?(root: string, copyBytes: number): Promise<void>;
  policy?: RunBundleRetentionPolicy;
  acquisitionTaskDirs?: AcquisitionTaskDirClassifier;
  now?: number;
}

export interface RetainedEntryOptions {
  /** For issuing a reference only. Reads that serve bytes must verify the archive. */
  metadataOnly?: boolean;
}

export interface ResolvedRunBundleEntry {
  path: string;
  sha256: string;
  bytes: number;
}

export interface RetainedRunBundleSnapshot {
  directory: string;
  taskDir: string;
  manifest: RunBundleManifest;
  resolveEntry(file: string, options?: RetainedEntryOptions): Promise<ResolvedRunBundleEntry>;
  readText(file: string): Promise<string>;
}

/**
 * What a holder declares about itself: waiters name it, and fail only once it has
 * held the lock past `holdLimitMs`. A long queue of healthy holders is not a stall.
 */
export interface BundleLockHold {
  label?: string;
  holdLimitMs?: number;
}

/** Time an operation spent queued for and holding bundle locks, summed per acquisition. */
export interface RunBundleLockTime {
  acquisitions: number;
  waitMs: number;
  heldMs: number;
  /** Waits and holds by kind of holder (`capture`, `media admission`, `repair`, ...). */
  holds?: Record<string, { count: number; waitMs: number; heldMs: number }>;
  /**
   * Self time of the store operations the measured caller ran, by name, held or not: each name
   * excludes the timed operations it ran inside, so the values do not overlap.
   */
  opsMs?: Record<string, { count: number; ms: number }>;
}

export interface RunBundleMigration {
  version: 1;
  phase: 'copying' | 'verified' | 'complete';
  home: string;
  backupRoot: string;
  store: RunBundleStore;
  verifiedBundles: number;
  settings?: Record<string, unknown>;
}

export interface RunBundleMigrationResult {
  store: RunBundleStore;
  backupRoot: string;
  verifiedBundles: number;
}

export interface RunBundleMigrationRequest {
  home: string;
  runsDir: string;
  targetRoot: string;
  assertWriteRoom(root: string, copyBytes: number): Promise<void>;
}

export interface RunBundleReference {
  ref: RunArtifactBundleRef;
  /** The decision whose captured snapshot this is; absent for the run's own bundles. */
  decision?: RunDecision;
}

/** Reserve lightweight output capacity before starting work, under the capture/GC lock. */
export interface RunBundleAdmissionUsage {
  store: number;
  reservations: number;
  /** Gateway task trees; archival of bundles cannot free these. */
  acquisition: number;
  total: number;
}

/** Preserve history metadata and pinned dependency media; availability is separate from the manifest. */
export interface RunBundleHousekeepingPath {
  path: string;
  runId: string;
  store:
    | 'bundle-reservations'
    | 'bundle-intents'
    | 'bundle-staging'
    | 'run-bundles'
    | 'bundle-records';
}

export interface RunBundleSpoolUsage {
  bundles: number;
  /** Recorded bundle bytes: what spool admission charges for published bundles. */
  bytes: number;
}

export interface RunBundleSpoolFlushRequest {
  spool: RunBundleStore;
  /** The paired store, opened after its `bundle-store.json` pairing verified. */
  cold: RunBundleStore;
  /** Settled bundles only: one a live run may still extend or read stays in the spool. */
  flushable(manifest: RunBundleManifest): boolean;
  assertColdWriteRoom?(root: string, copyBytes: number): Promise<void>;
}

export interface RunBundleSpoolFlushResult {
  archivedDigests: string[];
  pendingDigests: string[];
}

/** Admission refused for capacity, which housekeeping may free; other refusals it cannot. */
export class RunBundleCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunBundleCapacityError';
  }
}

export class CorruptRetainedManifestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CorruptRetainedManifestError';
  }
}

/** The store holds no bundle under this digest. Keeps `ENOENT` for callers that match the code. */
export class MissingRetainedBundleError extends Error {
  readonly code = 'ENOENT';
  constructor(
    readonly bundleDigest: string,
    options?: ErrorOptions,
  ) {
    super(`Retained bundle ${bundleDigest} is not in its store.`, options);
    this.name = 'MissingRetainedBundleError';
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function assertPolicy(policy: RunBundleRetentionPolicy): void {
  if (
    Object.values(policy).some((value) => !Number.isFinite(value) || value < 0) ||
    policy.maxBundleBytes === 0 ||
    policy.maxStoreBytes <= policy.metadataReserveBytes
  )
    throw new Error('Invalid runBundleRetention capacity policy.');
}

/** A `missingData` entry is `<reason>:<task-relative path>`, e.g. `media-capacity:artifacts/a.mp4`. */
export function parseRunBundleMissingData(entry: string): { reason: string; path: string } {
  const split = entry.indexOf(':');
  return split < 0
    ? { reason: '', path: entry }
    : { reason: entry.slice(0, split), path: entry.slice(split + 1) };
}

/**
 * Capture intents, per tier. The spool keeps its own: a capture key replayed while the cold
 * store is offline starts over in the spool, and the cold store's committed intent stays as is.
 */
export function captureIntentsDirectory(store: RunBundleStore): string {
  return store.tier === 'spool'
    ? path.join(store.runsDir, 'bundle-intents', 'spool')
    : path.join(store.runsDir, 'bundle-intents');
}

export function repairLockName(digest: string): string {
  return `bundle-repair-${digest}.lock`;
}

export function bundleDirectory(store: RunBundleStore, digest: string): string {
  if (!BUNDLE_DIGEST.test(digest)) throw new Error('Invalid retained bundle digest.');
  return path.join(store.root, 'sha256', digest);
}

export function bundleUsagePath(store: RunBundleStore, digest: string): string {
  return path.join(store.root, 'usage', `${digest}.json`);
}

/** A bundle's usage and availability records, which leave the store with its directory. */
export function runBundleRecordPaths(storeRoot: string, digest: string): string[] {
  return ['usage', 'availability', 'task-debrief'].map((dir) =>
    path.join(storeRoot, dir, `${digest}.json`),
  );
}

export function runBundleDebriefDirectory(
  root: string,
  runId: string,
  bundleDigest: string,
): string {
  if (!/^[\w-]+$/u.test(runId) || !/^[a-f0-9]{64}$/u.test(bundleDigest))
    throw new Error('Invalid debrief sidecar identity.');
  return path.join(root, 'sidecars', 'task-debrief', runId, bundleDigest);
}

/** Every bundle a run references, each decision's with the decision that captured it. */
export function runBundleRefs(run: Run): RunBundleReference[] {
  const refs: RunBundleReference[] = [];
  if (run.artifactBundle) refs.push({ ref: run.artifactBundle });
  if (run.output?.artifactBundle) refs.push({ ref: run.output.artifactBundle });
  if (run.engineState?.evalExperiment?.blind?.firstOutput?.artifactBundle) {
    refs.push({ ref: run.engineState.evalExperiment.blind.firstOutput.artifactBundle });
  }
  if (run.taskDebrief) refs.push({ ref: run.taskDebrief.bundle });
  for (const ref of Object.values(run.priorTaskDebriefBundles ?? {})) refs.push({ ref });

  for (const decision of run.decisions) {
    const ref = decisionArtifactBundleRef(run, decision.payload);
    if (ref) refs.push({ ref, decision });
  }
  return refs;
}

/** Resolve target-owned imported bytes without rewriting the receipt's original identity. */
export function resolveRetainedRunBundleRef(
  run: Run,
  ref: RunArtifactBundleRef,
): RunArtifactBundleRef {
  return run.importProvenance?.artifactBundleRefs?.[ref.bundleDigest] ?? ref;
}

export const payloadKey = (meta: { sha256: string; bytes: number }) =>
  `${meta.sha256}:${meta.bytes}`;

export function recordExpectedArtifact(
  manifest: RunBundleManifest,
  taskKey: string,
  artifact: ArtifactRef,
  bytes = artifact.sizeBytes,
): void {
  if (!artifact.sha256 || bytes === undefined) return;
  const key = `tasks/${taskKey}/${artifact.path}`;
  manifest.entries[key] = { path: key, sha256: artifact.sha256.replace(/^sha256:/u, ''), bytes };
}

/** Per-digest manifest faults that should skip one broken bundle instead of aborting retention. */
export function isUnreadableRetainedManifestError(error: unknown): boolean {
  if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR') || hasCode(error, 'EISDIR'))
    return true;
  return error instanceof SyntaxError || error instanceof CorruptRetainedManifestError;
}
