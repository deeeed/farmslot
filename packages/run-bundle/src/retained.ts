import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  createWriteStream,
  type Dirent,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import lockfile from 'proper-lockfile';

import {
  type ArtifactRef,
  decisionArtifactBundleRef,
  isActiveListRun,
  isRacyStamp,
  isRecord,
  isRunBundleManifest,
  type Run,
  RUN_BUNDLE_VERSION,
  type RunArtifactBundleRef,
  type RunBundleManifest,
  type RunBundleRetentionPolicy,
  type RunDecision,
  TASK_DIRECTORY_LAYOUT,
  type TaskDebrief,
} from '@farmslot/protocol';
import {
  listProjectTaskRoots,
  ORCHESTRATOR_TASK_DIR,
  resolveProjectsDir,
} from '@farmslot/protocol/node/farm-layout';
import { type FarmPaths, resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  sanitizeRunForBundleExport,
  strictTaskRelativePathFromFarmslotRoot,
} from '@farmslot/protocol/runs/portable-bundle';

import { parseRunRecordFile } from './collect.js';
import {
  isRunBundleMedia,
  shouldSkipBundleFile,
  shouldSkipBundleFilesystemEntry,
} from './copy-tree.js';
import {
  captureDecisionHistoryPrefix,
  decisionHistoryFile,
  readDecisionHistoryFileAsync,
} from './decision-history.js';
import { sha256Text } from './hashing.js';
import { parseManifest } from './import.js';
import {
  assertSafeBundleRelativePath,
  assertSafeBundleSegment,
  resolvePathInsideRoot,
} from './safe-paths.js';

export const DEFAULT_RUN_BUNDLE_RETENTION: Readonly<RunBundleRetentionPolicy> = {
  maxBundleBytes: 2 * 1024 ** 3,
  maxStoreBytes: 20 * 1024 ** 3,
  metadataReserveBytes: 512 * 1024 ** 2,
  mediaRetentionDays: 30,
};

/** Days a settled run keeps its storage before the gateway's hourly pass may move it (ADR-039 Amendment 8). */
export const DEFAULT_RUN_RETENTION_DAYS = 7;

/** Local hot-spool budget used while a separate-volume `storeRoot` cannot take captures. */
export const DEFAULT_RUN_BUNDLE_SPOOL_BYTES = 5 * 1024 ** 3;

export interface RunBundleRetentionSettings {
  policy: RunBundleRetentionPolicy;
  storeRoot?: string;
  /** `runBundleRetention.runRetentionDays`: how long a settled run keeps its storage. */
  runRetentionDays: number;
  /** `runBundleRetention.maxSpoolBytes`: the local hot spool's admission cap. */
  maxSpoolBytes: number;
}

function absoluteStoreRoot(root: string): string {
  const expanded =
    root === '~' ? homedir() : root.startsWith('~/') ? path.join(homedir(), root.slice(2)) : root;
  if (!path.isAbsolute(expanded)) throw new Error('runBundleRetention.storeRoot must be absolute.');
  return path.resolve(expanded);
}

interface CachedRetentionDocument {
  stamp: string;
  trusted: boolean;
  document: Record<string, unknown>;
}

const retentionDocuments = new Map<string, CachedRetentionDocument>();

/** The settings file, in the farm config directory: the home itself on the legacy layout. */
const retentionFile = (home: string) =>
  path.join(resolveFarmPaths({ home, role: 'node' }).config, 'run-bundle-retention.json');

function retentionDocument(home: string): Record<string, unknown> {
  const file = retentionFile(home);
  try {
    const now = Date.now();
    const stamp = statsStamp(statSync(file), now);
    const cached = retentionDocuments.get(file);
    if (cached?.trusted && cached.stamp === stamp.key) return cached.document;
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(value) || !isRecord(value.runBundleRetention))
      throw new Error('Invalid runBundleRetention settings.');
    retentionDocuments.set(file, {
      stamp: stamp.key,
      // A recent stamp can hide a second write on a coarse-timestamp filesystem.
      trusted: !stamp.racy,
      document: value,
    });
    return value;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      retentionDocuments.delete(file);
      return { runBundleRetention: {} };
    }
    throw error;
  }
}

/** Configuration stays in the owning home even when the heavy store lives on another volume. */
export function runBundleRetentionSettings(home: string): RunBundleRetentionSettings {
  const document = retentionDocument(home);
  const settings = document.runBundleRetention;
  if (!isRecord(settings)) throw new Error('Invalid runBundleRetention settings.');
  const policy = { ...DEFAULT_RUN_BUNDLE_RETENTION };
  for (const key of Object.keys(policy) as Array<keyof RunBundleRetentionPolicy>) {
    const value = settings[key];
    if (value === undefined) continue;
    if (typeof value !== 'number') throw new Error(`Invalid runBundleRetention.${key}`);
    policy[key] = value;
  }
  if (settings.storeRoot !== undefined && typeof settings.storeRoot !== 'string')
    throw new Error('Invalid runBundleRetention.storeRoot.');
  // Only an absent key takes the default; an explicit null is invalid like any other non-number.
  const runRetentionDays =
    settings.runRetentionDays === undefined
      ? DEFAULT_RUN_RETENTION_DAYS
      : settings.runRetentionDays;
  if (
    typeof runRetentionDays !== 'number' ||
    !Number.isFinite(runRetentionDays) ||
    runRetentionDays <= 0
  )
    throw new Error('Invalid runBundleRetention.runRetentionDays: a positive number of days.');
  const maxSpoolBytes = settings.maxSpoolBytes ?? DEFAULT_RUN_BUNDLE_SPOOL_BYTES;
  if (
    typeof maxSpoolBytes !== 'number' ||
    !Number.isSafeInteger(maxSpoolBytes) ||
    maxSpoolBytes <= 0
  )
    throw new Error('Invalid runBundleRetention.maxSpoolBytes: a positive number of bytes.');
  return {
    policy,
    runRetentionDays,
    maxSpoolBytes,
    ...(settings.storeRoot === undefined
      ? {}
      : { storeRoot: absoluteStoreRoot(settings.storeRoot) }),
  };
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

interface CaptureIntent {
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

export interface MaterializedRunBundle {
  ref: RunArtifactBundleRef;
  manifest: RunBundleManifest;
  missingData: string[];
  acquisitionScan: AcquisitionScan;
}

interface AcquisitionScan {
  bytes: number;
  fileCount: number;
  /** Settled task dirs charged their kept footprint without a walk. */
  settledDirs: number;
  durationMs: number;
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

// Start above the 70% warning, with a 15-point gap to leave capture headroom and avoid churn.
const RUN_BUNDLE_ARCHIVE_HIGH_RATIO = 0.85;
const RUN_BUNDLE_ARCHIVE_LOW_RATIO = 0.7;

interface RetainedEntryOptions {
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

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function syncPathUntimed(file: string): Promise<void> {
  const handle = await open(file, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicJsonUntimed(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  await syncPath(path.dirname(file));
}

/** The Run store, rather than the caller's auth home, owns this durable pairing. */
export async function openRunBundleStore(input: {
  paths?: FarmPaths;
  runsDir: string;
  home: string;
  storeRoot?: string;
  create?: boolean;
}): Promise<RunBundleStore> {
  await mkdir(input.runsDir, { recursive: true });
  const runsDir = await realpath(input.runsDir);
  await recoverRunBundleMigration(runsDir);
  const configured =
    input.storeRoot === undefined
      ? runBundleRetentionSettings(input.home).storeRoot
      : absoluteStoreRoot(input.storeRoot);
  const defaultRoot = (input.paths ?? resolveFarmPaths({ role: 'node', home: input.home })).data
    .runBundles;
  const bindingPath = path.join(runsDir, 'bundle-store.json');
  let raw = await readOptional(bindingPath);
  if (!raw) {
    if (!input.create)
      throw new Error('Run bundle store pairing is missing; start the owning gateway.');
    if (configured) await assertStoreRootParent(configured);
    const root = configured ?? defaultRoot;
    await mkdir(root, { recursive: true });
    let binding: RunBundleStore = {
      version: 1,
      id: randomUUID(),
      runsDir,
      root: await realpath(root),
    };
    // The root's owner marker is written before the local pairing. An interrupted first pairing
    // leaves a marker naming this Run store, which the next opener adopts; once paired, a root
    // without its marker is never given a new one.
    const firstOwner = path.join(binding.root, 'store.json');
    try {
      await writeFile(firstOwner, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      const existing: unknown = JSON.parse(await readFile(firstOwner, 'utf8'));
      if (
        isRecord(existing) &&
        existing.version === 1 &&
        typeof existing.id === 'string' &&
        existing.runsDir === runsDir &&
        existing.root === binding.root &&
        existing.tier === undefined
      )
        binding = { version: 1, id: existing.id, runsDir, root: binding.root };
    }
    const text = `${JSON.stringify(binding, null, 2)}\n`;
    try {
      await writeFile(bindingPath, text, { flag: 'wx', mode: 0o600 });
      raw = text;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      raw = await readFile(bindingPath, 'utf8');
    }
  }
  const binding: RunBundleStore = JSON.parse(raw);
  if (
    binding.version !== 1 ||
    !binding.id ||
    binding.runsDir !== runsDir ||
    !path.isAbsolute(binding.root)
  )
    throw new Error('Run bundle store pairing does not match the canonical Run store.');
  if (configured) {
    const expected = await realpath(configured);
    const actual = configured === binding.root ? expected : await realpath(binding.root);
    if (expected !== actual)
      throw new Error(
        'Run bundle store pairing does not match the configured root; use the migration command.',
      );
  }
  const ownerPath = path.join(binding.root, 'store.json');
  let owner = await readOptional(ownerPath);
  // A configured root gets its marker only with its first pairing, above. An already-paired root
  // without one is a replacement disk mounted at the same path, never a new owner.
  if (
    !owner &&
    input.create &&
    !configured &&
    binding.root === (await realpath(configured ?? defaultRoot))
  ) {
    try {
      await writeFile(ownerPath, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    owner = await readFile(ownerPath, 'utf8');
  }
  if (!owner || JSON.stringify(JSON.parse(owner)) !== JSON.stringify(binding))
    throw new Error('Run bundle root belongs to a different Run store.');
  return binding;
}

/**
 * The hot local spool of the paired Run store. It never creates or repairs the pairing: a Run
 * store without `bundle-store.json` has no spool. Its `store.json` names the spool binding.
 */
export async function openRunBundleSpool(input: {
  runsDir: string;
  root: string;
  create?: boolean;
}): Promise<RunBundleStore> {
  const runsDir = await realpath(input.runsDir);
  const raw = await readOptional(path.join(runsDir, 'bundle-store.json'));
  if (!raw) throw new Error('Run bundle store pairing is missing; start the owning gateway.');
  const paired: RunBundleStore = JSON.parse(raw);
  if (paired.version !== 1 || !paired.id || paired.runsDir !== runsDir)
    throw new Error('Run bundle store pairing does not match the canonical Run store.');
  if (input.create) await mkdir(input.root, { recursive: true });
  else if (!existsSync(input.root))
    throw Object.assign(
      new Error(`Run bundle spool ${input.root} does not exist yet: nothing has been spooled.`),
      { code: 'ENOENT' },
    );
  const root = await realpath(input.root);
  if (root === paired.root) throw new Error('Run bundle spool cannot be the paired store root.');
  const binding: RunBundleStore = { version: 1, id: paired.id, runsDir, root, tier: 'spool' };
  const ownerPath = path.join(root, 'store.json');
  let owner = await readOptional(ownerPath);
  if (!owner && input.create) {
    try {
      await writeFile(ownerPath, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    owner = await readFile(ownerPath, 'utf8');
  }
  if (!owner)
    throw Object.assign(new Error(`Run bundle spool ${root} has no store.json yet.`), {
      code: 'ENOENT',
    });
  if (JSON.stringify(JSON.parse(owner)) !== JSON.stringify(binding))
    throw new Error('Run bundle spool belongs to a different Run store.');
  return binding;
}

async function assertStoreRootParent(root: string): Promise<void> {
  try {
    if ((await stat(root)).isDirectory()) return;
    throw new Error(`Run bundle configured root is not a directory: ${root}`);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  try {
    if ((await stat(path.dirname(root))).isDirectory()) return;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  throw new Error(
    `Run bundle configured root ${root} has a missing parent; is its volume mounted?`,
  );
}

const STORE_LOCK = 'bundle-store.lock';

/**
 * Capture intents, per tier. The spool keeps its own: a capture key replayed while the cold
 * store is offline starts over in the spool, and the cold store's committed intent stays as is.
 */
function captureIntentsDirectory(store: RunBundleStore): string {
  return store.tier === 'spool'
    ? path.join(store.runsDir, 'bundle-intents', 'spool')
    : path.join(store.runsDir, 'bundle-intents');
}

/** One cross-process lock covers capacity reservations, commit and GC. */
export function withRunBundleStoreLock<T>(
  store: RunBundleStore,
  fn: () => Promise<T>,
  hold: BundleLockHold = {},
): Promise<T> {
  return withBundleLock(store, STORE_LOCK, hold, fn);
}

/**
 * What a holder declares about itself: waiters name it, and fail only once it has
 * held the lock past `holdLimitMs`. A long queue of healthy holders is not a stall.
 */
export interface BundleLockHold {
  label?: string;
  holdLimitMs?: number;
}

interface BundleLockWaitBudget {
  remainingMs: number;
}

const lockWaitBudgets = new AsyncLocalStorage<BundleLockWaitBudget>();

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

/** A holder label without its run id or bundle digest, so holds of one kind add up. */
function holdKind(label: string): string {
  if (label.startsWith('bundle-repair-')) return 'repair';
  return label.replace(/ of run \S+$/u, '').replace(/\.lock$/u, '') || label;
}

interface BundleOpFrame {
  /** Wall time of the timed operations this one awaited directly. */
  childMs: number;
}

const bundleOps = new AsyncLocalStorage<BundleOpFrame>();

/**
 * Adds `operation`'s self time (its wall time minus the timed operations it ran inside) to the
 * measured caller's `opsMs[name]`, so the names do not count the same time twice. Outside a
 * measured operation it only runs it. Concurrent children can exceed their parent's wall time;
 * the parent's self time then reads 0. Times are summed unrounded, so many sub-millisecond
 * calls (fsyncs, record writes) still add up; a reader rounds once.
 *
 * Public through the package index; store code here calls it through the wrappers at the end
 * of this file.
 */
export async function timeBundleOp<T>(name: string, operation: () => Promise<T>): Promise<T> {
  const time = lockTimes.getStore();
  if (!time) return operation();
  const parent = bundleOps.getStore();
  const frame: BundleOpFrame = { childMs: 0 };
  const start = performance.now();
  try {
    return await bundleOps.run(frame, operation);
  } finally {
    const elapsed = performance.now() - start;
    if (parent) parent.childMs += elapsed;
    const ops = (time.opsMs ??= {});
    const entry = (ops[name] ??= { count: 0, ms: 0 });
    entry.count += 1;
    entry.ms += Math.max(0, elapsed - frame.childMs);
  }
}

const lockTimes = new AsyncLocalStorage<RunBundleLockTime>();

/**
 * Adds the bundle-lock waits and holds `operation` causes to `time`. A nested call shares its
 * caller's record; a lock taken inside another lock's hold counts in both holds.
 */
export function withRunBundleLockTime<T>(
  time: RunBundleLockTime,
  operation: () => Promise<T>,
): Promise<T> {
  if (lockTimes.getStore()) return operation();
  return lockTimes.run(time, operation);
}

/** Bound cumulative queue waits without interrupting a holder or admitting a timed-out writer. */
export function withRunBundleLockWaitBudget<T>(
  waitMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  // A nested package operation shares its caller's remaining allowance.
  if (lockWaitBudgets.getStore()) return operation();
  return lockWaitBudgets.run({ remainingMs: waitMs }, operation);
}

function lockWaitExpired(name: string, lockfilePath: string): Error {
  return Object.assign(
    new Error(
      `Run bundle lock ${name} wait budget exhausted; storage is busy. Retry once queued captures finish.`,
    ),
    { code: 'ELOCKED', file: lockfilePath },
  );
}

const bundleLockQueues = new Map<string, Promise<void>>();
const bundleLockHolders = new Map<string, { label: string; since: number; holdLimitMs: number }>();
// A healthy store-lock holder finishes in minutes even on a loaded gateway; a repair
// holds its own lock for a whole media transfer. Past these, waiters treat it as stalled.
const STORE_LOCK_HOLD_LIMIT_MS = 15 * 60_000;
const REPAIR_LOCK_HOLD_LIMIT_MS = 60 * 60_000;
const STALL_CHECK_MS = 10_000;
const SLOW_LOCK_WAIT_MS = 10_000;

/** True once `turn` resolves, false if `ms` passes first. */
function resolvedWithin(turn: Promise<true>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    turn,
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Waits for `previous` (which never rejects); rejects once this process's holder is past its limit. */
async function waitForBundleLockTurn(
  previous: Promise<void>,
  lockfilePath: string,
  name: string,
  enqueuedAt: number,
): Promise<void> {
  const turn = previous.then(() => true as const);
  const budget = lockWaitBudgets.getStore();
  const startedAt = Date.now();
  const deadline = budget ? startedAt + budget.remainingMs : Infinity;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw lockWaitExpired(name, lockfilePath);
      const holder = bundleLockHolders.get(lockfilePath);
      const untilStalled = holder
        ? holder.since + holder.holdLimitMs - Date.now() + 1
        : STALL_CHECK_MS;
      if (
        await resolvedWithin(turn, Math.max(1, Math.min(untilStalled, STALL_CHECK_MS, remaining)))
      ) {
        if (Date.now() >= deadline) throw lockWaitExpired(name, lockfilePath);
        return;
      }
      const current = bundleLockHolders.get(lockfilePath);
      if (!current || Date.now() - current.since <= current.holdLimitMs) continue;
      const message = `Run bundle lock ${name} has been held by ${current.label} for ${Math.round((Date.now() - current.since) / 1000)}s, past its ${Math.round(current.holdLimitMs / 1000)}s limit; gave up after waiting ${Math.round((Date.now() - enqueuedAt) / 1000)}s. Retry once it finishes.`;
      console.warn(`[run-bundle] ${message}`);
      throw Object.assign(new Error(message), { code: 'ELOCKED', file: lockfilePath });
    }
  } finally {
    if (budget) budget.remainingMs -= Date.now() - startedAt;
  }
}

/** Charge a capture predecessor to the same budget as its subsequent storage locks. */
export function waitForRunBundleQueueTurn(previous: Promise<void>, name: string): Promise<void> {
  if (!lockWaitBudgets.getStore()) return previous;
  return waitForBundleLockTurn(previous, name, name, Date.now());
}

/** Rollback releases charged bytes even after publication has exhausted its allowance. */
function withRunBundleCleanupLock<T>(store: RunBundleStore, cleanup: () => Promise<T>): Promise<T> {
  return lockWaitBudgets.exit(() => withRunBundleStoreLock(store, cleanup));
}

async function withBundleLock<T>(
  store: RunBundleStore,
  name: string,
  hold: BundleLockHold,
  fn: () => Promise<T>,
  checkPairing = true,
): Promise<T> {
  const options = bundleLockOptions(store, name);
  const enqueuedAt = Date.now();
  const execute = async () => {
    let release: () => Promise<void>;
    const budget = lockWaitBudgets.getStore();
    const startedAt = Date.now();
    if (budget && budget.remainingMs <= 0) throw lockWaitExpired(name, options.lockfilePath);
    try {
      release = await lockfile.lock(options.lockfilePath, {
        ...options,
        update: 2_000,
        retries: {
          retries: budget ? Math.min(1500, Math.floor(budget.remainingMs / 50)) : 1500,
          factor: 1,
          minTimeout: 20,
          maxTimeout: 50,
        },
      });
    } catch (error) {
      if (!hasCode(error, 'ELOCKED')) throw error;
      throw Object.assign(
        new Error(
          `Run bundle lock retries exhausted: ${options.lockfilePath}; waiting process ${process.pid}`,
          { cause: error },
        ),
        { code: 'ELOCKED', file: options.lockfilePath },
      );
    } finally {
      if (budget) budget.remainingMs -= Date.now() - startedAt;
    }
    if (budget) {
      if (budget.remainingMs <= 0) {
        await release();
        throw lockWaitExpired(name, options.lockfilePath);
      }
    }
    const holder = {
      label: hold.label ?? name,
      since: Date.now(),
      holdLimitMs: hold.holdLimitMs ?? STORE_LOCK_HOLD_LIMIT_MS,
    };
    const waited = holder.since - enqueuedAt;
    const time = lockTimes.getStore();
    const kind = holdKind(holder.label);
    if (time) {
      time.acquisitions += 1;
      time.waitMs += waited;
      const entry = ((time.holds ??= {})[kind] ??= { count: 0, waitMs: 0, heldMs: 0 });
      entry.count += 1;
      entry.waitMs += waited;
    }
    if (waited >= SLOW_LOCK_WAIT_MS)
      console.warn(
        `[run-bundle] ${holder.label} waited ${(waited / 1000).toFixed(1)}s for ${name}`,
      );
    bundleLockHolders.set(options.lockfilePath, holder);
    try {
      if (checkPairing && name === STORE_LOCK)
        await timeBundleOp('pairingCheck', async () => {
          const migration = await readMigration(store.runsDir);
          if (migration?.phase === 'verified') await finishRunBundleMigration(migration);
          const current: RunBundleStore = JSON.parse(
            await readFile(path.join(store.runsDir, 'bundle-store.json'), 'utf8'),
          );
          if (current.id !== store.id || (!store.tier && current.root !== store.root))
            throw new Error('Run bundle store pairing changed; reopen the store.');
        });
      return await fn();
    } finally {
      const heldMs = Date.now() - holder.since;
      if (time) {
        time.heldMs += heldMs;
        time.holds![kind]!.heldMs += heldMs;
      }
      if (heldMs >= SLOW_LOCK_WAIT_MS)
        console.warn(
          `[run-bundle] ${holder.label} held ${name} for ${(heldMs / 1000).toFixed(1)}s`,
        );
      if (bundleLockHolders.get(options.lockfilePath) === holder)
        bundleLockHolders.delete(options.lockfilePath);
      await release();
    }
  };
  // Local work queues behind its owner instead of spending filesystem retries
  // while that same process captures, repairs or collects another run's bytes.
  // A failed or timed-out caller rejects alone: the queue tail settles only once
  // its predecessors have, so later callers still line up behind the holder.
  const previous = bundleLockQueues.get(options.lockfilePath) ?? Promise.resolve();
  const pending = waitForBundleLockTurn(previous, options.lockfilePath, name, enqueuedAt).then(
    execute,
  );
  // Completion only: a tail keeps no result alive once its own work has settled.
  const tail = Promise.allSettled([previous, pending]).then(() => undefined);
  bundleLockQueues.set(options.lockfilePath, tail);
  void tail.then(() => {
    if (bundleLockQueues.get(options.lockfilePath) === tail)
      bundleLockQueues.delete(options.lockfilePath);
  });
  return pending;
}

function bundleLockOptions(store: RunBundleStore, name: string) {
  return { lockfilePath: path.join(store.runsDir, name), realpath: false, stale: 30_000 };
}

interface RunBundleMigration {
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

function migrationFile(runsDir: string): string {
  return path.join(runsDir, 'bundle-store-migration.json');
}

async function readMigration(runsDir: string): Promise<RunBundleMigration | undefined> {
  const raw = await readOptional(migrationFile(runsDir));
  if (!raw) return undefined;
  const journal: RunBundleMigration = JSON.parse(raw);
  if (journal.version !== 1 || journal.store.runsDir !== runsDir || !path.isAbsolute(journal.home))
    throw new Error('Invalid run bundle migration journal.');
  return journal;
}

async function finishRunBundleMigration(journal: RunBundleMigration): Promise<void> {
  if (!journal.settings) throw new Error('Verified run bundle migration has no settings.');
  const owner = await readFile(path.join(journal.store.root, 'store.json'), 'utf8');
  if (JSON.stringify(JSON.parse(owner)) !== JSON.stringify(journal.store))
    throw new Error('Migrated run bundle store pairing changed.');
  // Two files cannot share a rename. The flushed journal is the commit point: every opener
  // rolls a verified transaction forward under the same lock before reading either file.
  await atomicJson(retentionFile(journal.home), journal.settings);
  await atomicJson(path.join(journal.store.runsDir, 'bundle-store.json'), journal.store);
  await atomicJson(migrationFile(journal.store.runsDir), { ...journal, phase: 'complete' });
}

async function recoverRunBundleMigration(runsDir: string): Promise<void> {
  const journal = await readMigration(runsDir);
  if (journal?.phase !== 'verified') return;
  await withBundleLock(
    journal.store,
    STORE_LOCK,
    { label: 'bundle migration recovery' },
    async () => {
      const current = await readMigration(runsDir);
      if (current?.phase === 'verified') await finishRunBundleMigration(current);
    },
    false,
  );
}

/** Retry partial copies, reusing identical files and removing only obsolete migration output. */
async function copyStoreTree(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true });
  if ((await realpath(target)) !== target)
    throw new Error(`Run bundle migration target is redirected: ${target}`);
  const entries = await readdir(source, { withFileTypes: true });
  // Retention finishes these moves outside the store lock. Leave the backup untouched by
  // waiting for that work to finish before taking a snapshot of the remaining store.
  if (entries.some(({ name }) => name.startsWith('.retention-')))
    throw new Error('Run bundle archive is staged; finish retention before retrying migration.');
  const names = new Set(entries.map(({ name }) => name));
  for (const name of await readdir(target))
    if (!names.has(name)) await rm(path.join(target, name), { recursive: true, force: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isSymbolicLink() || (await realpath(from)) !== from)
      throw new Error(`Run bundle migration refuses redirected paths: ${from}`);
    let existing: Stats | undefined;
    try {
      existing = await lstat(to);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    if (existing?.isSymbolicLink())
      throw new Error(`Run bundle migration target is redirected: ${to}`);
    if (entry.isDirectory()) {
      if (existing && !existing.isDirectory())
        throw new Error(`Run bundle migration target differs: ${to}`);
      await copyStoreTree(from, to);
    } else if (entry.isFile()) {
      const bytes = (await stat(from)).size;
      const original = await copyHashed(from, null, bytes);
      if (
        existing?.isFile() &&
        existing.size === bytes &&
        (await copyHashed(to, null, bytes)).sha256 === original.sha256
      )
        continue;
      const partial = `${to}.${randomUUID()}.tmp`;
      await copyFile(from, partial, constants.COPYFILE_FICLONE);
      await syncPath(partial);
      const copied = await copyHashed(partial, null, bytes);
      if (copied.bytes !== bytes || copied.sha256 !== original.sha256)
        throw new Error(`Run bundle migration copy verification failed: ${from}`);
      await rename(partial, to);
    } else throw new Error(`Unsupported run bundle store entry: ${from}`);
  }
  await syncPath(target);
}

/** Every retained payload, wherever it lives, still matches the bundle's manifest entry. */
async function verifyRetainedBundle(
  store: RunBundleStore,
  digest: string,
  label = 'Run bundle migration',
  /** A staged copy of the bundle to verify in place of the published directory. */
  copy?: string,
): Promise<void> {
  const published = await readRetainedManifest(store, digest);
  const { manifest } = published;
  const directory = copy ?? published.directory;
  if (copy && sha256Text(await readFile(path.join(copy, 'manifest.json'), 'utf8')) !== digest)
    throw new Error(`${label} manifest digest mismatch: ${digest}`);
  const raw = await readOptional(path.join(store.root, 'availability', `${digest}.json`));
  const availability: RunBundleAvailability = raw
    ? JSON.parse(raw)
    : { revision: 0, prunedPaths: [] };
  for (const [key, meta] of Object.entries(manifest.entries)) {
    let file = resolvePathInsideRoot(directory, key);
    if (!existsSync(file)) {
      const archived = availability.archivedPaths?.[key];
      if (archived) file = archived;
      else if (
        availability.prunedPaths.includes(key) ||
        manifest.missingData?.some((value) =>
          key.endsWith(`/${parseRunBundleMissingData(value).path}`),
        )
      )
        continue;
      else throw new Error(`${label} verification missing entry: ${key}`);
    }
    if ((await realpath(file)) !== file || !(await lstat(file)).isFile())
      throw new Error(`${label} verification redirected entry: ${key}`);
    const actual = await copyHashed(file, null, meta.bytes);
    if (actual.bytes !== meta.bytes || actual.sha256 !== meta.sha256)
      throw new Error(`${label} entry verification failed: ${key}`);
  }
  const recorded = await readBundleRecord(store, digest);
  if (
    (recorded === undefined && existsSync(bundleUsagePath(store, digest))) ||
    (recorded !== undefined && recorded !== (await physicalBytes(directory)))
  )
    throw new Error(`${label} recorded bytes differ: ${digest}`);
}

async function verifyMigratedBundles(store: RunBundleStore): Promise<number> {
  let count = 0;
  const digests = await readdir(path.join(store.root, 'sha256')).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  });
  for (const digest of digests) {
    if (!BUNDLE_DIGEST.test(digest)) continue;
    await verifyRetainedBundle(store, digest);
    count++;
  }
  return count;
}

/** Offline operator command and gateway writes share the Run store's cross-process lock. */
export async function migrateRunBundleStore(
  input: RunBundleMigrationRequest,
): Promise<RunBundleMigrationResult> {
  const source = await openRunBundleStore(input);
  const requested = absoluteStoreRoot(input.targetRoot);
  await assertStoreRootParent(requested);
  const targetRoot = await realpath(requested).catch(async (error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
    return path.join(await realpath(path.dirname(requested)), path.basename(requested));
  });
  return withRunBundleStoreLock(
    source,
    async () => {
      let journal = await readMigration(source.runsDir);
      if (source.root === targetRoot) {
        if (journal?.phase !== 'complete' || journal.store.root !== targetRoot)
          throw new Error('Run bundle store already uses the target without a migration backup.');
        return {
          store: journal.store,
          backupRoot: journal.backupRoot,
          verifiedBundles: journal.verifiedBundles,
        };
      }
      if (
        targetRoot.startsWith(source.root + path.sep) ||
        source.root.startsWith(targetRoot + path.sep)
      )
        throw new Error('Run bundle migration roots must not overlap.');
      const resuming =
        journal?.phase === 'copying' &&
        journal.store.root === targetRoot &&
        journal.backupRoot === source.root &&
        journal.home === path.resolve(input.home);
      if (journal?.phase === 'copying' && !resuming)
        throw new Error('A different run bundle migration is incomplete; resume its target first.');
      if (!resuming && existsSync(targetRoot) && (await readdir(targetRoot)).length)
        throw new Error('Run bundle migration target must be empty; unrelated data retained.');
      // Repairs transfer into staging outside the global lock. Do not snapshot a live transfer.
      for (const name of await readdir(source.runsDir)) {
        if (!/^bundle-repair-[a-f0-9]{64}\.lock$/u.test(name)) continue;
        const options = bundleLockOptions(source, name);
        if (await lockfile.check(options.lockfilePath, options))
          throw new Error(
            'Run bundle media transfer is active; retry migration after capture finishes.',
          );
      }
      // Charge the whole copy conservatively even on retries or clone-capable filesystems.
      await input.assertWriteRoom(targetRoot, await physicalBytes(source.root));
      journal = {
        version: 1,
        phase: 'copying',
        home: path.resolve(input.home),
        backupRoot: source.root,
        store: { ...source, root: targetRoot },
        verifiedBundles: 0,
      };
      await atomicJson(migrationFile(source.runsDir), journal);
      await copyStoreTree(source.root, targetRoot);
      journal.verifiedBundles = await verifyMigratedBundles(journal.store);
      const settings = retentionDocument(input.home);
      const retention = settings.runBundleRetention;
      if (!isRecord(retention)) throw new Error('Invalid runBundleRetention settings.');
      journal.settings = {
        ...settings,
        runBundleRetention: { ...retention, storeRoot: targetRoot },
      };
      await atomicJson(path.join(targetRoot, 'store.json'), journal.store);
      await syncPath(path.dirname(targetRoot));
      journal.phase = 'verified';
      await atomicJson(migrationFile(source.runsDir), journal);
      await finishRunBundleMigration(journal);
      return {
        store: journal.store,
        backupRoot: journal.backupRoot,
        verifiedBundles: journal.verifiedBundles,
      };
    },
    { label: 'run bundle store migration', holdLimitMs: 24 * 60 * 60_000 },
  );
}

function repairLockName(digest: string): string {
  return `bundle-repair-${digest}.lock`;
}

export const OPTIONAL_RECEIPT_UNAVAILABLE = 'optional-receipt-unavailable';

/** A `missingData` entry is `<reason>:<task-relative path>`, e.g. `media-capacity:artifacts/a.mp4`. */
export function parseRunBundleMissingData(entry: string): { reason: string; path: string } {
  const split = entry.indexOf(':');
  return split < 0
    ? { reason: '', path: entry }
    : { reason: entry.slice(0, split), path: entry.slice(split + 1) };
}

// One awaited stat at a time cost ~5 ms each inside a busy gateway, so a walk over
// ~50k historical task files held run completion for 30+ minutes. Keep a bounded
// number of filesystem calls in flight instead.
const PHYSICAL_SCAN_CONCURRENCY = 64;

function concurrencyLimit(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A released slot passes straight to the next waiter, so `active` never exceeds max.
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Lets a walk charge a dir from a kept size instead of entering it, and keep what it walked. */
interface WalkHooks {
  kept?(directory: string, depth: number): number | undefined;
  walked?(directory: string, depth: number, bytes: number): void;
  file?(file: string, depth: number, bytes: number): void;
}

async function physicalBytes(
  root: string,
  scan?: AcquisitionScan,
  hooks?: WalkHooks,
): Promise<number> {
  const limit = concurrencyLimit(PHYSICAL_SCAN_CONCURRENCY);
  const walk = async (directory: string, depth = 0): Promise<number> => {
    const kept = hooks?.kept?.(directory, depth);
    if (kept !== undefined) return kept;
    const bytes = await walkEntries(directory, depth);
    hooks?.walked?.(directory, depth, bytes);
    return bytes;
  };
  const walkEntries = async (directory: string, depth: number): Promise<number> => {
    let entries;
    try {
      entries = await limit(() => readdir(directory, { withFileTypes: true }));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return 0;
      throw error;
    }
    const sizes = await Promise.all(
      entries.map(async (entry) => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return walk(file, depth + 1);
        if (!entry.isFile()) return 0;
        try {
          const bytes = (
            await limit(() => {
              if (scan) scan.fileCount++;
              return stat(file);
            })
          ).size;
          hooks?.file?.(file, depth, bytes);
          return bytes;
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
          return 0;
        }
      }),
    );
    return sizes.reduce((total, size) => total + size, 0);
  };
  return walk(root);
}

/**
 * A published bundle charges its recorded bytes. Every change to a bundle directory
 * happens under the store lock and records its new size there, so admission reads
 * one small file per bundle instead of stat-ing every payload in the store.
 */
const BUNDLE_DIGEST = /^[a-f0-9]{64}$/;

function bundleUsagePath(store: RunBundleStore, digest: string): string {
  return path.join(store.root, 'usage', `${digest}.json`);
}

async function recordBundleBytes(store: RunBundleStore, digest: string, bytes: number) {
  const stamps = stableStoreCharges.has(stableChargeKey(store))
    ? await storeStamps(store)
    : undefined;
  const previous = await readBundleRecord(store, digest);
  // The stable charge counts a record only for a bundle present in sha256/; one present
  // without a record was measured by a walk, so its new record cannot be applied as a delta.
  const counted = existsSync(bundleDirectory(store, digest));
  await atomicJson(bundleUsagePath(store, digest), { bytes });
  await adjustStableStoreCharge(
    store,
    'usage',
    counted && previous === undefined ? undefined : stamps,
    counted ? bytes - (previous ?? 0) : 0,
  );
}

/**
 * Moves a staged bundle into `sha256/` (its byte record already written) and adds that record
 * to the stable store charge: the walk would now count it. The stage leaves `staging/`, which
 * is walked on every read, so it needs no adjustment.
 */
async function publishBundleDirectory(
  store: RunBundleStore,
  digest: string,
  stage: string,
  destination: string,
): Promise<void> {
  const stamps = stableStoreCharges.has(stableChargeKey(store))
    ? await storeStamps(store)
    : undefined;
  await rename(stage, destination);
  await syncPath(path.dirname(destination));
  const recorded = await readBundleRecord(store, digest);
  await adjustStableStoreCharge(
    store,
    'sha256',
    recorded === undefined ? undefined : stamps,
    recorded ?? 0,
    digest,
  );
}

/** Rewrites a bundle's availability record, keeping the stable store charge current. */
async function writeAvailabilityRecord(
  store: RunBundleStore,
  file: string,
  availability: RunBundleAvailability,
): Promise<void> {
  const stamps = stableStoreCharges.has(stableChargeKey(store))
    ? await storeStamps(store)
    : undefined;
  const sizeOf = async () => {
    try {
      return (await stat(file)).size;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return 0;
    }
  };
  const before = await sizeOf();
  await atomicJson(file, availability);
  await adjustStableStoreCharge(store, 'availability', stamps, (await sizeOf()) - before);
}

async function readBundleRecord(store: RunBundleStore, digest: string) {
  const raw = await readOptional(bundleUsagePath(store, digest));
  const bytes: unknown = raw && (JSON.parse(raw) as { bytes?: unknown }).bytes;
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

async function recordedBundleBytes(store: RunBundleStore, digest: string): Promise<number> {
  const recorded = await readBundleRecord(store, digest);
  if (recorded !== undefined) return recorded;
  // Published before the record existed: measured once, then kept current.
  const measured = await physicalBytes(bundleDirectory(store, digest));
  await recordBundleBytes(store, digest, measured);
  return measured;
}

/**
 * Retention moves a bundle aside (`.retention-<uuid>`) while it archives it, and those bytes
 * stay charged until the archive removes them. Its manifest still names the bundle, so the
 * record applies; only a directory without one is measured. Archival stages a bundle's usage
 * record with it, so that measurement is not written back: it would be an orphan record.
 */
async function movedBundleBytes(store: RunBundleStore, directory: string): Promise<number> {
  const manifest = await readOptional(path.join(directory, 'manifest.json'));
  if (!manifest) return physicalBytes(directory);
  const digest = sha256Text(manifest);
  const recorded = await readBundleRecord(store, digest);
  if (recorded !== undefined) return recorded;
  // Moved aside with its record, or before records existed.
  return physicalBytes(directory);
}

/** A transfer stage charges its reserved ceiling, including partially written bytes, once. */
/**
 * The part of the store charge that changes only through renames in four directories: the
 * recorded bytes of `sha256/` bundles (including ones moved aside as `.retention-*`),
 * `availability/` and other root entries. It is kept per process and reused while the root,
 * `sha256/`, `usage/` and `availability/` keep the stamps they had when it was walked. Any
 * writer, this process or another, an older gateway or an operator restore, changes one of
 * them, so the next read walks again. `reservations/` and `staging/` change inside their
 * subdirectories and in place, so they are walked on every read (they hold a few entries).
 */
interface StableStoreCharge {
  stamps: string[];
  bytes: number;
  retentionCharges: [string, number][];
  /** How many entries sha256/ held, as walked and as this process's publishes changed it. */
  bundleCount: number;
  /**
   * Set when this process adopted a stamp of its own write. On a jiffy-grained volume another
   * process's change in that same tick leaves the stamp equal, so until then a hit also counts
   * sha256/ (only within that window, which closes 10 ms after the write). Known residual: on
   * such a volume, a second process sharing the store that rewrites a usage/ or availability/
   * record inside the same tick is not seen until the next stamp change. Closing that means
   * walking inside the window, which is the cost this cache removes; APFS, where the farm's
   * stores live, has nanosecond stamps and is not affected.
   */
  trustAfterNs?: bigint;
}

/**
 * A walk is kept only if no stamped directory changed this close to its start: on a filesystem
 * with coarse timestamps (ext4 advances them per jiffy, 4-10 ms) a change in the same tick as
 * the first stat leaves the stamp equal. APFS stamps are nanosecond-grained.
 */
const STABLE_CHARGE_QUIET_NS = 10_000_000n;

const stampTimesNs = (stamp: string): bigint[] =>
  stamp === 'missing'
    ? []
    : stamp
        .split(':')
        .slice(1)
        .map((part) => BigInt(part));

const STAMPED_STORE_DIRS = ['', 'sha256', 'usage', 'availability', 'task-debrief'] as const;
const stableStoreCharges = new Map<string, StableStoreCharge>();
let stableStoreWalks = 0;

const stableChargeKey = (store: RunBundleStore) => `${store.id}\0${store.root}`;

async function storeStamps(store: RunBundleStore): Promise<string[]> {
  return Promise.all(
    STAMPED_STORE_DIRS.map(async (name) => {
      try {
        const info = await stat(path.join(store.root, name), { bigint: true });
        return `${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
        return 'missing';
      }
    }),
  );
}

/** Full walks of the stable part since this process started; tests read it. */
export function runBundleStableChargeWalks(): number {
  return stableStoreWalks;
}

/** Forgets every cached store charge, so the next read walks; tests compare against it. */
export function forgetRunBundleStoreChargeCache(): void {
  stableStoreCharges.clear();
}

async function walkStableStoreCharge(
  store: RunBundleStore,
  rootEntries: Dirent[],
): Promise<Omit<StableStoreCharge, 'stamps'>> {
  stableStoreWalks += 1;
  let bytes = 0;
  let bundleCount = 0;
  const retentionCharges: [string, number][] = [];
  for (const entry of rootEntries) {
    const file = path.join(store.root, entry.name);
    if (entry.name === 'sha256' && entry.isDirectory()) {
      const names = await readdir(file);
      bundleCount += names.length;
      for (const name of names) {
        const directory = path.join(file, name);
        const charged = BUNDLE_DIGEST.test(name)
          ? await recordedBundleBytes(store, name)
          : await movedBundleBytes(store, directory);
        bytes += charged;
        if (name.startsWith('.retention-')) retentionCharges.push([directory, charged]);
      }
      continue;
    }
    // Records (and the kept acquisition footprints) are bookkeeping, not stored payload.
    if (entry.name === 'usage') continue;
    if ((entry.name === 'reservations' || entry.name === 'staging') && entry.isDirectory())
      continue;
    bytes += entry.isDirectory() ? await physicalBytes(file) : (await stat(file)).size;
  }
  return { bytes, retentionCharges, bundleCount };
}

/** Entries in sha256/, read only inside the window after this process adopted a stamp. */
async function sha256EntryCount(store: RunBundleStore): Promise<number> {
  try {
    return (await readdir(path.join(store.root, 'sha256'))).length;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return 0;
  }
}

/**
 * Bundles leave sha256/ outside the store lock only as `.retention-*` entries the retention
 * pass moved aside under it (its archive finish). Checking that each one the cache charged is
 * still there bounds the check by those few entries, not by the store's bundles.
 */
async function retentionEntriesPresent(charge: StableStoreCharge): Promise<boolean> {
  for (const [directory] of charge.retentionCharges) {
    try {
      await lstat(directory);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return false;
    }
  }
  return true;
}

/** `before` is stamped before `rootEntries` was listed, so a change after it moves a stamp. */
async function stableStoreCharge(
  store: RunBundleStore,
  before: string[],
  rootEntries: Dirent[],
): Promise<StableStoreCharge> {
  const key = stableChargeKey(store);
  const cached = stableStoreCharges.get(key);
  // A `.retention-*` removal in the same timestamp tick as a write this process adjusted for
  // leaves the stamp equal, so those entries are checked too.
  if (
    cached &&
    cached.stamps.every((stamp, i) => stamp === before[i]) &&
    (await retentionEntriesPresent(cached)) &&
    (cached.trustAfterNs === undefined ||
      BigInt(Date.now()) * 1_000_000n >= cached.trustAfterNs ||
      (await sha256EntryCount(store)) === cached.bundleCount)
  )
    return cached;
  stableStoreCharges.delete(key);
  const walkStartNs = BigInt(Date.now()) * 1_000_000n;
  const walked = await walkStableStoreCharge(store, rootEntries);
  const after = await storeStamps(store);
  const charge = { ...walked, stamps: after };
  // Something changed a stamped directory during the walk, or too close to its start to tell:
  // use this answer once and keep nothing.
  const quiet = after.every((stamp) =>
    stampTimesNs(stamp).every((time) => time < walkStartNs - STABLE_CHARGE_QUIET_NS),
  );
  // A volume whose timestamps carry no sub-millisecond part (exFAT, HFS+, FAT) can leave a
  // stamp equal across changes for up to seconds, which no window here covers: walk there.
  const fineGrained = after.some((stamp) =>
    stampTimesNs(stamp).some((time) => time % 1_000_000n !== 0n),
  );
  if (fineGrained && quiet && after.every((stamp, i) => stamp === before[i]))
    stableStoreCharges.set(key, charge);
  return charge;
}

/**
 * This process just changed one stamped directory by `delta` bytes, under the store lock. If
 * the cache was current and only that directory's stamp moved, apply the delta and take its
 * new stamp; otherwise forget the cache, and the next read walks.
 */
async function adjustStableStoreCharge(
  store: RunBundleStore,
  directory: (typeof STAMPED_STORE_DIRS)[number],
  stampsBefore: string[] | undefined,
  delta: number,
  /** For `sha256/`: the name this write added. */
  addedBundle?: string,
): Promise<void> {
  const key = stableChargeKey(store);
  const cached = stableStoreCharges.get(key);
  if (!cached || !stampsBefore || !cached.stamps.every((stamp, i) => stamp === stampsBefore[i]))
    return void stableStoreCharges.delete(key);
  const after = await storeStamps(store);
  const changed = STAMPED_STORE_DIRS.indexOf(directory);
  if (!after.every((stamp, i) => i === changed || stamp === cached.stamps[i]))
    return void stableStoreCharges.delete(key);
  if (directory === 'sha256') {
    // The retention pass finishes archives outside the store lock, removing `.retention-*`
    // bundles from sha256/; that would move the same stamp in this window. Checked after the
    // stamp, so a later removal moves it again, or the next read's check finds it gone.
    if (!addedBundle || !(await retentionEntriesPresent(cached)))
      return void stableStoreCharges.delete(key);
  }
  const newest = after
    .flatMap(stampTimesNs)
    .reduce((latest, time) => (time > latest ? time : latest), 0n);
  stableStoreCharges.set(key, {
    ...cached,
    bytes: cached.bytes + delta,
    stamps: after,
    bundleCount: cached.bundleCount + (directory === 'sha256' ? 1 : 0),
    trustAfterNs: newest + STABLE_CHARGE_QUIET_NS,
  });
}

async function chargedStoreBytesUntimed(
  store: RunBundleStore,
  stagedCharges?: Map<string, number>,
): Promise<number> {
  // One listing of the root serves the stable part and the parts walked on every read.
  const before = await storeStamps(store);
  const rootEntries = await readdir(store.root, { withFileTypes: true });
  const stable = await stableStoreCharge(store, before, rootEntries);
  let bytes = stable.bytes;
  for (const [directory, charged] of stable.retentionCharges)
    stagedCharges?.set(directory, charged);
  for (const entry of rootEntries) {
    const file = path.join(store.root, entry.name);
    if (!entry.isDirectory()) continue;
    if (entry.name === 'reservations') {
      const hooks: WalkHooks | undefined = stagedCharges
        ? {
            file: (source, depth, charged) => {
              if (depth === 0 && path.basename(source).startsWith('.retention-'))
                stagedCharges.set(source, charged);
            },
          }
        : undefined;
      bytes += await physicalBytes(file, undefined, hooks);
      continue;
    }
    if (entry.name !== 'staging') continue;
    for (const stage of await readdir(file)) {
      const directory = path.join(file, stage);
      const actual = await physicalBytes(directory);
      let reserved = 0;
      try {
        reserved = (await stat(path.join(directory, '.reservation'))).size;
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
      const charged = Math.max(reserved, actual - reserved);
      bytes += charged;
      if (stage.startsWith('.retention-')) stagedCharges?.set(directory, charged);
    }
  }
  return bytes;
}

const acquisitionScans = new Map<string, Promise<AcquisitionScan>>();
// A busy gateway's complete acquisition inventory can exceed thirty seconds.
const ACQUISITION_ADMISSION_TIMEOUT_MS = 120_000;

/** What a settled scan reads and keeps: one footprint per settled task dir, by its token. */
interface KeptFootprint {
  token: string;
  bytes: number;
  /** Measured since the file was last written. */
  unsaved?: true;
}

interface SettledTaskDirs {
  store: RunBundleStore;
  token: AcquisitionTaskDirToken;
  footprints: Map<string, KeptFootprint>;
  seen: Set<string>;
}

const keptFootprints = new Map<string, Promise<Map<string, KeptFootprint>>>();

// Under usage/, which capacity accounting skips, so neither the file nor its temporary is charged.
// In its own subdirectory: scans save it outside the store lock, and a write directly in usage/
// would move the stamp the store charge cache checks.
function footprintFile(store: RunBundleStore): string {
  return path.join(store.root, 'usage', 'acquisition', 'footprints.json');
}

/** Where the footprints lived before they moved into `usage/acquisition/`; read once, never written. */
function legacyFootprintFile(store: RunBundleStore): string {
  return path.join(store.root, 'usage', 'acquisition-footprints.json');
}

/** Loaded once per process; a corrupt file only costs one walk of each settled dir. */
function loadKeptFootprints(store: RunBundleStore) {
  let kept = keptFootprints.get(store.root);
  if (!kept) {
    kept = (async () => {
      const footprints = new Map<string, KeptFootprint>();
      try {
        const parsed: unknown = JSON.parse(
          (await readOptional(footprintFile(store))) ??
            (await readOptional(legacyFootprintFile(store))) ??
            '{}',
        );
        const dirs = (parsed as { v?: unknown; dirs?: unknown }).dirs;
        if ((parsed as { v?: unknown }).v === 1 && dirs && typeof dirs === 'object')
          for (const [directory, entry] of Object.entries(dirs)) {
            const { token, bytes } = (entry ?? {}) as { token?: unknown; bytes?: unknown };
            if (typeof token === 'string' && Number.isSafeInteger(bytes) && (bytes as number) >= 0)
              footprints.set(directory, { token, bytes: bytes as number });
          }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      return footprints;
    })();
    // A failed read (EMFILE, EIO) is retried by the next scan, not kept for the process.
    kept.catch(() => keptFootprints.delete(store.root));
    keptFootprints.set(store.root, kept);
  }
  return kept;
}

const footprintSaves = new Map<string, Promise<void>>();
const legacyFootprintsRemoved = new Set<string>();

/**
 * One save at a time per store, each writing the map as it is when its turn comes, so an
 * earlier snapshot can never land over a later forget. Only the entries it wrote are clean.
 */
function saveKeptFootprints(
  store: RunBundleStore,
  footprints: Map<string, KeptFootprint>,
): Promise<void> {
  const save = (footprintSaves.get(store.root) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const saved = [...footprints];
      const dirs = Object.fromEntries(
        saved.map(([directory, { token, bytes }]) => [directory, { token, bytes }]),
      );
      await atomicJson(footprintFile(store), { v: 1, dirs });
      for (const [, kept] of saved) delete kept.unsaved;
      // Saved in the new place: the old file must never be read again.
      if (!legacyFootprintsRemoved.has(store.root)) {
        await rm(legacyFootprintFile(store), { force: true });
        legacyFootprintsRemoved.add(store.root);
      }
    });
  footprintSaves.set(store.root, save);
  return save;
}

/**
 * Drops the kept footprints of task dirs the gateway is about to write outside its runs' own
 * updates, durably, so neither a crash mid-write nor a restart can bring a stale one back. If
 * the file cannot be rewritten it is removed, and every settled dir is walked once more; only
 * when that fails too does the forget fail.
 */
export async function forgetAcquisitionFootprints(
  store: RunBundleStore,
  directories: readonly string[],
): Promise<void> {
  try {
    const footprints = await loadKeptFootprints(store);
    let changed = false;
    for (const directory of directories) changed = footprints.delete(directory) || changed;
    if (changed) await saveKeptFootprints(store, footprints);
  } catch {
    await rm(footprintFile(store), { force: true });
    await rm(legacyFootprintFile(store), { force: true });
  }
}

/**
 * Share only an in-flight scan. Live task dirs are walked on every read; with a classifier,
 * a settled one is charged the footprint kept for its token.
 */
async function acquisitionBytesUntimed(
  root: string,
  settled?: { store: RunBundleStore; classify: AcquisitionTaskDirClassifier },
): Promise<AcquisitionScan> {
  let scan = acquisitionScans.get(root);
  if (!scan) {
    scan = scanAcquisitionBytes(root, settled).finally(() => acquisitionScans.delete(root));
    acquisitionScans.set(root, scan);
  }
  return scan;
}

/** Count every gateway acquisition tree, including preserved media of archived/deleted runs. */
async function scanAcquisitionBytes(
  root: string,
  settledBy?: { store: RunBundleStore; classify: AcquisitionTaskDirClassifier },
): Promise<AcquisitionScan> {
  const started = performance.now();
  const scan: AcquisitionScan = { bytes: 0, fileCount: 0, settledDirs: 0, durationMs: 0 };
  const settled: SettledTaskDirs | undefined = settledBy && {
    store: settledBy.store,
    token: await settledBy.classify(),
    footprints: await loadKeptFootprints(settledBy.store),
    seen: new Set(),
  };
  let bytes = 0;
  const layout = { farmslotRoot: root, projectsDir: resolveProjectsDir(root) };
  // A projects dir inside .sandbox (desktop validation) is charged once, not again below.
  const counted = new Set<string>();
  for (const { root: taskRoot } of await listProjectTaskRoots(layout)) {
    counted.add(path.resolve(taskRoot));
    bytes += await taskRootBytes(taskRoot, scan, settled);
  }
  const sandbox = async (directory: string): Promise<number> => {
    if (path.basename(directory) === ORCHESTRATOR_TASK_DIR)
      return counted.has(path.resolve(directory)) ? 0 : taskRootBytes(directory, scan, settled);
    let sum = 0;
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && !shouldSkipBundleFilesystemEntry(entry.name, true))
          sum += await sandbox(path.join(directory, entry.name));
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    return sum;
  };
  scan.bytes = bytes + (await sandbox(path.join(root, '.sandbox')));
  if (settled) {
    // A dir that went live, moved or was removed drops its footprint.
    let changed = false;
    for (const [directory, kept] of settled.footprints) {
      if (settled.seen.has(directory)) changed ||= kept.unsaved === true;
      else {
        settled.footprints.delete(directory);
        changed = true;
      }
    }
    if (changed) await saveKeptFootprints(settled.store, settled.footprints);
  }
  scan.durationMs = performance.now() - started;
  return scan;
}

/**
 * A task root holds `<flow>/<task>` dirs. A settled task dir is charged the footprint kept for
 * its token; a missing or stale one is walked and kept. Live dirs are walked as before.
 */
function taskRootBytes(
  taskRoot: string,
  scan: AcquisitionScan,
  settled?: SettledTaskDirs,
): Promise<number> {
  const TASK_DEPTH = 2;
  const walking = new Map<string, string>();
  return physicalBytes(
    taskRoot,
    scan,
    settled && {
      kept: (directory, depth) => {
        if (depth !== TASK_DEPTH) return undefined;
        const token = settled.token(directory);
        if (token === undefined) return undefined;
        settled.seen.add(directory);
        const kept = settled.footprints.get(directory);
        if (kept?.token === token) {
          scan.settledDirs++;
          return kept.bytes;
        }
        walking.set(directory, token);
        return undefined;
      },
      walked: (directory, depth, bytes) => {
        const token = depth === TASK_DEPTH ? walking.get(directory) : undefined;
        walking.delete(directory);
        // A token that changed during the walk (a write began, even one already over) keeps nothing.
        if (token !== undefined && settled.token(directory) === token)
          settled.footprints.set(directory, { token, bytes, unsaved: true });
      },
    },
  );
}

async function chargedCaptureBytes(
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

async function reservedMetadataBytesUntimed(
  store: RunBundleStore,
  exceptRunId?: string,
): Promise<number> {
  const root = path.join(store.root, 'reservations');
  await mkdir(root, { recursive: true });
  let bytes = 0;
  for (const name of await readdir(root)) {
    if (!name.endsWith('.json') || name === `${exceptRunId}.json`) continue;
    const reservation: { bytes: number } = JSON.parse(
      await readFile(path.join(root, name), 'utf8'),
    );
    if (!Number.isSafeInteger(reservation.bytes) || reservation.bytes < 0)
      throw new Error('Invalid retained metadata reservation.');
    bytes += reservation.bytes;
  }
  return bytes;
}

export interface RunBundleReference {
  ref: RunArtifactBundleRef;
  /** The decision whose captured snapshot this is; absent for the run's own bundles. */
  decision?: RunDecision;
}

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

/** Reserve lightweight output capacity before starting work, under the capture/GC lock. */
export interface RunBundleAdmissionUsage {
  store: number;
  reservations: number;
  /** Gateway task trees; archival of bundles cannot free these. */
  acquisition: number;
  total: number;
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

/** Admission refused for capacity, which housekeeping may free; other refusals it cannot. */
export class RunBundleCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunBundleCapacityError';
  }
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

function assertPolicy(policy: RunBundleRetentionPolicy): void {
  if (
    Object.values(policy).some((value) => !Number.isFinite(value) || value < 0) ||
    policy.maxBundleBytes === 0 ||
    policy.maxStoreBytes <= policy.metadataReserveBytes
  )
    throw new Error('Invalid runBundleRetention capacity policy.');
}

async function copyHashedUntimed(
  source: string,
  dest: string | null,
  maxBytes: number,
  prefix = false,
): Promise<RunBundlePayloadIdentity> {
  if (dest) await mkdir(path.dirname(dest), { recursive: true });
  const digest = createHash('sha256');
  let bytes = 0;
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await pipeline(
      handle.createReadStream(prefix ? { end: maxBytes - 1 } : undefined),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > maxBytes)
            return callback(new Error('Run bundle file exceeded its reserved capacity.'));
          digest.update(chunk);
          callback(null, chunk);
        },
      }),
      dest
        ? createWriteStream(dest, { flags: 'wx', mode: 0o600, flush: true })
        : new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
    );
  } finally {
    await handle.close();
  }
  if (prefix && bytes !== maxBytes) throw new Error('Decision history prefix is incomplete.');
  if (dest) await chmod(dest, 0o400);
  return { sha256: digest.digest('hex'), bytes };
}

function bundleDirectory(store: RunBundleStore, digest: string): string {
  if (!BUNDLE_DIGEST.test(digest)) throw new Error('Invalid retained bundle digest.');
  return path.join(store.root, 'sha256', digest);
}

function recordExpectedArtifact(
  manifest: RunBundleManifest,
  taskKey: string,
  artifact: ArtifactRef,
  bytes = artifact.sizeBytes,
): void {
  if (!artifact.sha256 || bytes === undefined) return;
  const key = `tasks/${taskKey}/${artifact.path}`;
  manifest.entries[key] = { path: key, sha256: artifact.sha256.replace(/^sha256:/u, ''), bytes };
}

async function assertStorePairing(store: RunBundleStore): Promise<void> {
  if (store.tier === 'spool') {
    const spool = await openRunBundleSpool({ runsDir: store.runsDir, root: store.root });
    if (spool.id !== store.id) throw new Error('Run bundle store pairing changed.');
    return;
  }
  const binding = await openRunBundleStore({
    runsDir: store.runsDir,
    home: path.dirname(store.root),
    storeRoot: store.root,
  });
  if (binding.id !== store.id || binding.root !== store.root)
    throw new Error('Run bundle store pairing changed.');
}

interface VerifiedManifest {
  stamp: string;
  manifest: RunBundleManifest;
  owners: Map<string, Set<string | undefined>>;
}

const manifestCache = new Map<string, VerifiedManifest>();
const verifiedArchive = new Map<string, string>();
const availabilityCache = new Map<string, { stamp: string; value: RunBundleAvailability }>();

function rememberBundleRead<T>(cache: Map<string, T>, key: string, value: T) {
  if (cache.size >= 128 && !cache.has(key)) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

const payloadKey = (meta: { sha256: string; bytes: number }) => `${meta.sha256}:${meta.bytes}`;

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
    const pending: Array<[string, RunBundleManifest['entries'][string]]> = [];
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
    let remaining = 0;
    const admission = { label: `media admission of run ${request.run.id}` };
    const admitted = await withBundleLock(request.store, STORE_LOCK, admission, async () => {
      const selected: typeof pending = [];
      if (!pending.length) return selected;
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
      return selected;
    });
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
    for (const [key, meta] of admitted) {
      const relative = key.slice(prefix.length);
      const target = resolvePathInsideRoot(directory, key);
      const temp = path.join(repairStage, `${randomUUID()}.tmp`);
      try {
        let copied: RunBundlePayloadIdentity;
        const retained = isRunBundleMedia(relative)
          ? retainedElsewhere.get(payloadKey(meta))
          : undefined;
        // Verified against the manifest below like any other source.
        const fromStore = retained && (await cloneRetainedPayload(retained, temp, meta.bytes));
        if (fromStore) copied = fromStore;
        else if (request.acquireMedia && isRunBundleMedia(relative)) {
          copied = await request.acquireMedia(
            { path: relative, purpose: 'artifact', sha256: meta.sha256, sizeBytes: meta.bytes },
            temp,
            meta.bytes,
          );
        } else {
          const root = request.gatewayFiles?.paths.includes(relative)
            ? request.gatewayFiles.taskDir
            : request.taskDir;
          const source = resolvePathInsideRoot(await realpath(root), relative);
          if ((await realpath(source)) !== source)
            throw new Error('Retained repair source is redirected.');
          copied = await copyHashed(source, temp, meta.bytes);
        }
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
    await withRunBundleStoreLock(request.store, async () => {
      if (!restored.size) return;
      await readRetainedRunBundle(request.store, ref, request.run.id);
      const file = path.join(request.store.root, 'availability', `${ref.bundleDigest}.json`);
      const prior = await readOptional(file);
      const availability: RunBundleAvailability = prior
        ? JSON.parse(prior)
        : { revision: 0, prunedPaths: [] };
      await writeAvailabilityRecord(request.store, file, {
        ...availability,
        revision: availability.revision + 1,
        prunedPaths: availability.prunedPaths.filter((key) => !restored.has(key)),
      });
    });
    return missing;
  } finally {
    await withRunBundleCleanupLock(request.store, () =>
      rm(repairStage, { recursive: true, force: true }),
    );
  }
}

async function commitRetainedPayloads(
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

export async function readRunBundleAvailability(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  runId: string,
): Promise<RunBundleAvailability> {
  await readRetainedRunBundle(store, ref, runId);
  const raw = await readOptional(path.join(store.root, 'availability', `${ref.bundleDigest}.json`));
  return raw ? JSON.parse(raw) : { revision: 0, prunedPaths: [] };
}

class CorruptRetainedManifestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CorruptRetainedManifestError';
  }
}

/** Reuse digest-checked metadata while the published manifest keeps its verified identity. */
async function readRetainedManifestUntimed(store: RunBundleStore, digest: string) {
  const directory = bundleDirectory(store, digest);
  const file = path.join(directory, 'manifest.json');
  // The spool shares its paired store's id, so the root keeps the two tiers' reads apart.
  const cacheKey = `${store.root}:${digest}`;
  const stamp = await fileStamp(file, Date.now());
  const cached = manifestCache.get(cacheKey);
  if (!stamp.racy && cached?.stamp === stamp.key) return { directory, ...cached };
  const raw = await readFile(file, 'utf8');
  if (sha256Text(raw) !== digest)
    throw new CorruptRetainedManifestError('Retained bundle manifest digest mismatch.');
  const manifest: unknown = JSON.parse(raw);
  if (!isRunBundleManifest(manifest))
    throw new CorruptRetainedManifestError('Invalid retained bundle manifest.');
  for (const [key, meta] of Object.entries(manifest.entries)) {
    try {
      assertSafeBundleRelativePath(key);
    } catch (error) {
      throw new CorruptRetainedManifestError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
    if (
      meta.path !== key ||
      !/^[a-f0-9]{64}$/u.test(meta.sha256) ||
      !Number.isSafeInteger(meta.bytes) ||
      meta.bytes < 0
    )
      throw new CorruptRetainedManifestError('Invalid retained bundle manifest entry.');
  }
  const owners = new Map<string, Set<string | undefined>>();
  for (const entry of manifest.runs) {
    const taskKeys = owners.get(entry.originalRunId) ?? new Set();
    taskKeys.add(entry.taskKey);
    owners.set(entry.originalRunId, taskKeys);
  }
  const value = { stamp: stamp.key, manifest, owners };
  if (!stamp.racy && (await fileStamp(file, Date.now())).key === stamp.key)
    rememberBundleRead(manifestCache, cacheKey, value);
  return { directory, ...value };
}

export async function readRetainedRunBundle(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  runId: string,
): Promise<RetainedRunBundleSnapshot> {
  await assertStorePairing(store);
  if (store.id !== ref.storeId) throw new Error('Retained bundle belongs to another Run store.');
  assertSafeBundleSegment(ref.taskKey, 'task key');
  const { directory, manifest, owners } = await readRetainedManifest(store, ref.bundleDigest);
  if (!owners.get(runId)?.has(ref.taskKey))
    throw new Error('Retained bundle does not belong to this run.');
  const retainedManifest = manifest;
  const resolveEntry = async (
    relativePath: string,
    options?: RetainedEntryOptions,
  ): Promise<ResolvedRunBundleEntry> => {
    assertSafeBundleRelativePath(relativePath);
    const key = `tasks/${ref.taskKey}/${relativePath}`;
    const meta = retainedManifest.entries[key];
    if (!meta)
      throw new Error(
        `Artifact was not retained: ${relativePath}. Run farmslot runs bundle retain ${runId}.`,
      );
    let file = resolvePathInsideRoot(directory, key);
    let archivePath: string | undefined;
    let real: string;
    try {
      real = await realpath(file);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      const journal = path.join(store.root, 'availability', `${ref.bundleDigest}.json`);
      const stamp = await fileStamp(journal, Date.now());
      const cached = availabilityCache.get(journal);
      let availability: RunBundleAvailability | undefined;
      if (!stamp.racy && cached?.stamp === stamp.key) {
        availability = cached.value;
      } else {
        const raw = await readOptional(journal);
        availability = raw ? JSON.parse(raw) : undefined;
        if (availability && !stamp.racy && (await fileStamp(journal, Date.now())).key === stamp.key)
          rememberBundleRead(availabilityCache, journal, { stamp: stamp.key, value: availability });
      }
      archivePath = availability?.archivedPaths?.[key];
      if (archivePath) {
        if (!path.isAbsolute(archivePath) || !isRunBundleMedia(key))
          throw new Error('Invalid retained media archive path.');
        file = archivePath;
        real = await realpath(file);
      } else {
        // The capture declared why it kept no payload; name it instead of a bare ENOENT.
        const declared = (retainedManifest.missingData ?? [])
          .map(parseRunBundleMissingData)
          .find((entry) => entry.path === relativePath);
        throw Object.assign(
          new Error(
            declared
              ? `Artifact not retained (${declared.reason}): ${relativePath}`
              : `Retained artifact is missing, pruned or changed: ${relativePath}`,
          ),
          { code: 'ENOENT' },
        );
      }
    }
    if (real !== file) throw new Error('Retained bundle contains a redirected path.');
    const info = await lstat(file);
    if (!info.isFile() || info.size !== meta.bytes)
      throw new Error(`Retained artifact is missing, pruned or changed: ${relativePath}`);
    if (archivePath && !options?.metadataOnly) {
      const stamp = statsStamp(info, Date.now());
      const verification = `${file}:${meta.sha256}`;
      if (stamp.racy || verifiedArchive.get(verification) !== stamp.key) {
        const actual = await copyHashed(file, null, meta.bytes);
        if (
          actual.sha256 !== meta.sha256 ||
          actual.bytes !== meta.bytes ||
          (await fileStamp(file, Date.now())).key !== stamp.key
        )
          throw new Error(`Retained archive bytes changed: ${relativePath}`);
        if (!stamp.racy) rememberBundleRead(verifiedArchive, verification, stamp.key);
      }
    }
    return { path: file, sha256: meta.sha256, bytes: meta.bytes };
  };
  return {
    directory,
    taskDir: path.join(directory, 'tasks', ref.taskKey),
    manifest,
    resolveEntry,
    readText: async (file) => {
      const entry = await resolveEntry(file);
      const bytes = await readFile(entry.path);
      if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
        throw new Error(`Retained artifact bytes changed: ${file}`);
      return bytes.toString('utf8');
    },
  };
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

/** Records left behind by a bundle that already left `sha256/`, archived per housekeeping pass. */
const ORPHAN_RECORDS_PER_PASS = 200;

/** A bundle's usage and availability records, which leave the store with its directory. */
export function runBundleRecordPaths(storeRoot: string, digest: string): string[] {
  return ['usage', 'availability', 'task-debrief'].map((dir) =>
    path.join(storeRoot, dir, `${digest}.json`),
  );
}

/** What the housekeeping inventory takes from one run record and its decision journal. */
interface RunInventoryEntry {
  runId: string;
  active: boolean;
  generation: number | undefined;
  refs: { ref: RunArtifactBundleRef; pin: boolean }[];
}

/**
 * Inventory entries per run record path, derived again only when the record or its journal
 * changes. Every run start and capture takes an inventory, and reading and parsing every record
 * each time blocked the gateway for seconds once hundreds of runs had accumulated.
 */
const runInventoryCache = new Map<
  string,
  {
    stamp: string;
    /** Record and journal had settled when read, so an equal stamp later means equal content. */
    trusted: boolean;
    entry: RunInventoryEntry | null;
  }
>();

function statsStamp(stats: Stats, now: number): { key: string; racy: boolean } {
  return {
    key: `${stats.dev}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`,
    racy: isRacyStamp(Math.max(stats.mtimeMs, stats.ctimeMs), now),
  };
}

/** A file's stat stamp, and whether it changed too recently for the stamp to be trusted. */
async function fileStamp(file: string, now: number): Promise<{ key: string; racy: boolean }> {
  let stats: Stats;
  try {
    stats = await stat(file);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { key: 'missing', racy: false };
    throw error;
  }
  return statsStamp(stats, now);
}

/**
 * Capture intents by path, reused while their file keeps its stamp: housekeeping reads every
 * intent on each pass, and almost all of them are committed and never change again.
 */
const intentCache = new Map<string, { stamp: string; intent: CaptureIntent }>();

/** An intent removed while the pass lists the directory is skipped, like a moved run record. */
async function cachedCaptureIntent(file: string, now: number): Promise<CaptureIntent | undefined> {
  const stamp = await fileStamp(file, now);
  if (stamp.key === 'missing') return undefined;
  const cached = intentCache.get(file);
  if (cached && cached.stamp === stamp.key) return cached.intent;
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return undefined;
  }
  const intent: CaptureIntent = JSON.parse(raw);
  // A file written within the stamp's racy window can change again without a new stamp.
  if (stamp.racy) intentCache.delete(file);
  else intentCache.set(file, { stamp: stamp.key, intent });
  return intent;
}

async function runInventoryEntry(file: string, journal: string): Promise<RunInventoryEntry | null> {
  const run = parseRunRecordFile(path.basename(file), await readFile(file, 'utf-8'));
  if (!run) return null;
  const active = isActiveListRun(run);
  const refs = runBundleRefs(run).map(({ ref, decision }) => ({
    ref: resolveRetainedRunBundleRef(run, ref),
    pin:
      active ||
      (decision
        ? !decision.resolvedAt ||
          (decision.payload?.kind === 'ready' &&
            ['published_draft', 'published_ready'].includes(
              decision.payload.prPackage?.publicationStatus ?? '',
            ))
        : false),
  }));
  // Retired approvals/attestations remain audit dependencies after replay removes the card.
  for (const decision of await readDecisionHistoryFileAsync(journal)) {
    const ref =
      decision.publicationApproval || decision.evidenceAttestation
        ? decisionArtifactBundleRef(run, decision.payload)
        : undefined;
    if (ref) refs.push({ ref: resolveRetainedRunBundleRef(run, ref), pin: true });
  }
  return { runId: run.id, active, generation: run.engineState?.generation, refs };
}

async function runInventoryEntries(runsDir: string): Promise<RunInventoryEntry[]> {
  let names: string[];
  try {
    names = await readdir(runsDir);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    names = [];
  }
  const now = Date.now();
  const seen = new Set<string>();
  const entries: RunInventoryEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(runsDir, name);
    const journal = decisionHistoryFile(file);
    // The bundle lock does not freeze run/journal writers. Cache the pre-read
    // stamp: writes during an await change it or leave a racy entry for the next pass.
    const record = await fileStamp(file, now);
    if (record.key === 'missing') continue;
    const history = await fileStamp(journal, now);
    const stamp = `${record.key}|${history.key}`;
    seen.add(file);
    let cached = runInventoryCache.get(file);
    if (!cached?.trusted || cached.stamp !== stamp) {
      let entry: RunInventoryEntry | null;
      try {
        entry = await runInventoryEntry(file, journal);
      } catch (error) {
        // Run archival can move a listed record while this asynchronous scan yields.
        if (!hasCode(error, 'ENOENT')) throw error;
        seen.delete(file);
        continue;
      }
      cached = { stamp, trusted: !record.racy && !history.racy, entry };
      runInventoryCache.set(file, cached);
    }
    if (cached.entry) entries.push(cached.entry);
  }
  for (const file of runInventoryCache.keys())
    if (path.dirname(file) === runsDir && !seen.has(file)) runInventoryCache.delete(file);
  return entries;
}

/** Metadata/staging selection shared by the standalone collector and archive-only gateway. Caller holds the bundle lock. */
async function runBundleHousekeepingInventoryUntimed(store: RunBundleStore, now: number) {
  const cleanup: RunBundleHousekeepingPath[] = [];
  const referenced = new Set<string>();
  const activeRuns = new Map<string, number | undefined>();
  const pinned = new Set<string>();
  const retainReference = (ref: RunArtifactBundleRef | undefined, pin: boolean) => {
    if (!ref || ref.storeId !== store.id) return;
    referenced.add(ref.bundleDigest);
    if (pin) pinned.add(ref.bundleDigest);
  };
  for (const runsDir of [store.runsDir, path.join(store.runsDir, 'archive')]) {
    for (const run of await runInventoryEntries(runsDir)) {
      if (run.active) activeRuns.set(run.runId, run.generation);
      for (const { ref, pin } of run.refs) retainReference(ref, pin);
    }
  }
  const intentsDir = captureIntentsDirectory(store);
  await mkdir(intentsDir, { recursive: true });
  const activeStages = new Set<string>();
  const captureRuns = new Set<string>();
  const committedIntents = new Map<string, string[]>();
  const newestCommitted = new Map<string, CaptureIntent>();
  const listedIntents = new Set<string>();
  for (const file of await readdir(intentsDir)) {
    if (!file.endsWith('.json')) continue;
    const intentPath = path.join(intentsDir, file);
    listedIntents.add(intentPath);
    const intent = await cachedCaptureIntent(intentPath, now);
    if (!intent) continue;
    // A prepared package can outlive the current output pointer before its gate is recorded.
    // Only the run's current generation, or its newest capture, can still be that package.
    if (intent.committed && intent.bundleDigest && activeRuns.has(intent.runId)) {
      const newest = newestCommitted.get(intent.runId);
      if (!newest || intent.exportedAt > newest.exportedAt)
        newestCommitted.set(intent.runId, intent);
      if (intent.generation === activeRuns.get(intent.runId)) pinned.add(intent.bundleDigest);
    }
    if (intent.committed && intent.bundleDigest) {
      const files = committedIntents.get(intent.bundleDigest) ?? [];
      files.push(path.join(intentsDir, file));
      committedIntents.set(intent.bundleDigest, files);
    }
    if (!intent.committed) {
      const inactive = now - (await stat(intentPath)).mtimeMs > 86_400_000;
      const repair = intent.bundleDigest
        ? bundleLockOptions(store, repairLockName(intent.bundleDigest))
        : null;
      const repairing = repair ? await lockfile.check(repair.lockfilePath, repair) : false;
      if (!activeRuns.has(intent.runId) && inactive && !repairing) {
        cleanup.push({ path: intentPath, runId: intent.runId, store: 'bundle-intents' });
        continue;
      }
      activeStages.add(intent.bundleId);
      if (intent.bundleDigest) activeStages.add(intent.bundleDigest);
      captureRuns.add(intent.runId);
      if (intent.bundleDigest) pinned.add(intent.bundleDigest);
    }
  }
  for (const intentPath of intentCache.keys())
    if (path.dirname(intentPath) === intentsDir && !listedIntents.has(intentPath))
      intentCache.delete(intentPath);
  for (const intent of newestCommitted.values()) pinned.add(intent.bundleDigest!);
  const reservations = path.join(store.root, 'reservations');
  await mkdir(reservations, { recursive: true });
  for (const name of await readdir(reservations)) {
    if (!name.endsWith('.json')) continue;
    const runId = name.slice(0, -5);
    if (!activeRuns.has(runId) && !captureRuns.has(runId))
      cleanup.push({ path: path.join(reservations, name), runId, store: 'bundle-reservations' });
  }
  const stagingRoot = path.join(store.root, 'staging');
  await mkdir(stagingRoot, { recursive: true });
  for (const name of await readdir(stagingRoot)) {
    if (name.startsWith('.retention-')) continue;
    assertSafeBundleSegment(name, 'staging id');
    const directory = path.join(stagingRoot, name);
    if (activeStages.has(name) || now - (await stat(directory)).mtimeMs < 86_400_000) continue;
    cleanup.push({ path: directory, runId: 'bundle-housekeeping', store: 'bundle-staging' });
  }
  // A bundle no run references and no live capture pins is superseded storage: archive it,
  // with its retry intents and records, so a later capture with the same key starts over.
  const archivable: RunBundleHousekeepingPath[] = [];
  const digestRoot = path.join(store.root, 'sha256');
  await mkdir(digestRoot, { recursive: true });
  const digests = await readdir(digestRoot);
  const records = new Set<string>();
  for (const dir of ['usage', 'availability', 'task-debrief']) {
    await mkdir(path.join(store.root, dir), { recursive: true });
    for (const name of await readdir(path.join(store.root, dir)))
      records.add(path.join(store.root, dir, name));
  }
  for (const digest of digests) {
    // Archive staging (`.retention-*`) and other non-bundle names are not this selection's.
    if (!/^[a-f0-9]{64}$/u.test(digest)) continue;
    if (referenced.has(digest) || pinned.has(digest)) continue;
    const directory = bundleDirectory(store, digest);
    let runId = 'bundle-housekeeping';
    try {
      runId = parseManifest(directory).runs[0]?.originalRunId ?? runId;
    } catch {
      // An unreadable manifest is still unreferenced storage.
    }
    // Intents first: a host interrupted between entries leaves the bundle to select again.
    for (const intent of committedIntents.get(digest) ?? [])
      archivable.push({ path: intent, runId, store: 'bundle-intents' });
    // The directory before its records: a crash between them leaves records with no bundle, which
    // the orphan rule below archives, never a live bundle without its availability record.
    archivable.push({ path: directory, runId, store: 'run-bundles' });
    for (const record of runBundleRecordPaths(store.root, digest))
      if (records.has(record)) archivable.push({ path: record, runId, store: 'bundle-records' });
  }
  // Records whose bundle already left the store (archived before its records moved with it, an
  // interrupted pass, or garbage collection).
  // Availability may journal archived media locations, so these are archived, never deleted.
  const present = new Set(digests);
  const runId = `bundle-records-${new Date(now).toISOString().slice(0, 13).replace(/\D/gu, '')}`;
  let orphans = 0;
  const legacyRoot = path.join(store.root, 'sidecars', 'task-debrief');
  for (const owner of await readdir(legacyRoot, { withFileTypes: true }).catch((error) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  })) {
    if (!owner.isDirectory()) continue;
    const directory = path.join(legacyRoot, owner.name);
    for (const digest of await readdir(directory)) {
      if (!BUNDLE_DIGEST.test(digest) || referenced.has(digest) || pinned.has(digest)) continue;
      archivable.push({
        path: path.join(directory, digest),
        runId: owner.name,
        store: 'bundle-records',
      });
    }
  }
  for (const record of records) {
    const digest = path.basename(record, '.json');
    if (!record.endsWith('.json') || !BUNDLE_DIGEST.test(digest)) continue;
    if (present.has(digest) || referenced.has(digest) || pinned.has(digest)) continue;
    // Bounded so a large backlog moves over several passes and each archive manifest stays small.
    if (orphans++ === ORPHAN_RECORDS_PER_PASS) break;
    archivable.push({ path: record, runId, store: 'bundle-records' });
  }
  return { cleanup, archivable, referenced, pinned, committedIntents };
}

/** Per-digest manifest faults that should skip one broken bundle instead of aborting retention. */
function isUnreadableRetainedManifestError(error: unknown): boolean {
  if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR') || hasCode(error, 'EISDIR'))
    return true;
  return error instanceof SyntaxError || error instanceof CorruptRetainedManifestError;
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
  const candidates = [];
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
      if (
        !expired &&
        (!pressure ||
          (result.chargedBytesAfter <= policy.maxStoreBytes * RUN_BUNDLE_ARCHIVE_LOW_RATIO &&
            result.chargedBytesAfter + requiredBytes <= policy.maxStoreBytes))
      )
        break;
      const source = resolvePathInsideRoot(directory, key);
      try {
        if (!(await lstat(source)).isFile() || (await realpath(source)) !== source)
          throw new Error('Retained archive source is redirected.');
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue; // Already archived, or never retained.
        throw error;
      }
      if (!checkedRoot) {
        if (
          !path.isAbsolute(archiveRoot) ||
          !(await lstat(archiveRoot)).isDirectory() ||
          archiveRoot === store.root ||
          archiveRoot.startsWith(store.root + path.sep) ||
          store.root.startsWith(archiveRoot + path.sep)
        )
          throw new Error('Run media archive must be an existing, separate absolute directory.');
        archiveRoot = await realpath(archiveRoot);
        if (
          archiveRoot === store.root ||
          archiveRoot.startsWith(store.root + path.sep) ||
          store.root.startsWith(archiveRoot + path.sep)
        )
          throw new Error('Run media archive overlaps the bundle store.');
        checkedRoot = true;
      }
      // The bundle equivalent of storage-archive's staged cross-volume move: flush and verify
      // a partial copy, publish it, journal its location, then remove the original. Retries
      // reuse the deterministic destination, including after a crash before journaling it.
      const destination = path.join(
        archiveRoot,
        'run-bundle-media',
        store.id,
        digest,
        sha256Text(key),
      );
      const parent = path.dirname(destination);
      if (!(await readOptionalArchiveIdentity(destination, meta))) {
        await input.assertArchiveWriteRoom?.(archiveRoot, meta.bytes);
        await mkdir(parent, { recursive: true });
        if ((await realpath(parent)) !== parent)
          throw new Error('Run media archive is redirected.');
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

async function archiveCaptureMedia(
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

/** Select inactive reservations, abandoned capture scaffolding and superseded bundles without removing bytes. */
export async function runBundleHousekeepingPaths(
  store: RunBundleStore,
  now = Date.now(),
): Promise<RunBundleHousekeepingPath[]> {
  await assertStorePairing(store);
  const { cleanup, archivable } = await runBundleHousekeepingInventory(store, now);
  return [...cleanup, ...archivable];
}

export async function collectRunBundleGarbage(
  store: RunBundleStore,
  policy = DEFAULT_RUN_BUNDLE_RETENTION,
  now = Date.now(),
  archive?: Pick<
    RunBundleMediaArchiveRequest,
    'archiveRoot' | 'farmslotRoot' | 'assertArchiveWriteRoom'
  >,
): Promise<{ reclaimedBytes: number; prunedPaths: string[] }> {
  await assertStorePairing(store);
  assertPolicy(policy);
  const acquisition = archive ? (await acquisitionBytes(archive.farmslotRoot)).bytes : 0;
  return withBundleLock(store, STORE_LOCK, { label: 'bundle garbage collection' }, async () => {
    const { cleanup, archivable, referenced, pinned, committedIntents } =
      await runBundleHousekeepingInventory(store, now);
    let housekeepingBytes = 0;
    for (const entry of cleanup) {
      if (entry.store === 'bundle-staging') housekeepingBytes += await physicalBytes(entry.path);
      await rm(entry.path, { recursive: true, force: true });
    }
    let reclaimedBytes = housekeepingBytes;
    const prunedPaths: string[] = [];
    const digestRoot = path.join(store.root, 'sha256');
    await mkdir(digestRoot, { recursive: true });
    for (const digest of await readdir(digestRoot)) {
      const directory = bundleDirectory(store, digest);
      if (pinned.has(digest)) continue;
      if (!referenced.has(digest)) {
        reclaimedBytes +=
          (await readBundleRecord(store, digest)) ?? (await physicalBytes(directory));
        await rm(directory, { recursive: true });
        for (const record of runBundleRecordPaths(store.root, digest)) {
          if (path.basename(path.dirname(record)) === 'task-debrief' && existsSync(record))
            reclaimedBytes += await physicalBytes(record);
          await rm(record, { force: true });
        }
        stableStoreCharges.delete(stableChargeKey(store));
        // A reclaimed payload cannot satisfy its old retry intent. Future explicit
        // acquisition of these bytes starts a new capture instead of a lost stage.
        for (const intent of committedIntents.get(digest) ?? []) await rm(intent);
        manifestCache.delete(`${store.root}:${digest}`);
        continue;
      }
    }
    for (const entry of archivable) {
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
      stableStoreCharges.delete(stableChargeKey(store));
    }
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
    return { reclaimedBytes, prunedPaths };
  });
}

/** Resolve only a listed, retained entry. No task tree scan, source lookup or archive extraction. */
export async function resolveRunBundleEntry(input: {
  store: RunBundleStore;
  ref: RunArtifactBundleRef;
  runId: string;
  path: string;
  metadataOnly?: boolean;
}): Promise<ResolvedRunBundleEntry> {
  const bundle = await readRetainedRunBundle(input.store, input.ref, input.runId);
  return bundle.resolveEntry(input.path, input);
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
  if (request.housekeepBeforeCapture) {
    // The archiver's own pressure test (archiveRunBundleMediaLocked), with this capture's
    // declared bytes and its manifest reserve as the required room. Read under the store lock
    // and released before housekeeping, which takes it itself; admission checks again under it.
    // The run record, its decision history and the manifest are charged too. The history is
    // the whole journal, an upper bound of the prefix the capture freezes under its lock. An
    // artifact without a declared size cannot be bounded, so it always tidies first.
    const historyBytes = async () => {
      for (const directory of [store.runsDir, path.join(store.runsDir, 'archive')]) {
        try {
          return (await stat(decisionHistoryFile(path.join(directory, `${run.id}.json`)))).size;
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
        }
      }
      return 0;
    };
    const declared =
      request.artifacts.reduce((total, artifact) => total + (artifact.sizeBytes ?? 0), 0) +
      // As the bundle stores them: the run record pretty-printed and its decision history.
      Buffer.byteLength(JSON.stringify(request.run, null, 2)) +
      (await historyBytes()) +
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
  const capture = { label: `capture of run ${run.id}` };
  const captured = await withBundleLock(store, STORE_LOCK, capture, async () => {
    await archiveCaptureMedia(request, acquisitionSize);
    const taskKey = run.id;
    const intentPath = path.join(
      captureIntentsDirectory(store),
      `${sha256Text(`${run.id}:${request.captureKey}`)}.json`,
    );
    let prior = await readOptional(intentPath);
    if (!prior && request.existingRef) {
      if (request.existingRef.manifestDigest !== request.manifestDigest)
        throw new Error('Existing retained capture has a different output identity.');
      const retained = await readRetainedRunBundle(store, request.existingRef, run.id);
      const original: CaptureIntent = {
        runId: run.id,
        key: request.captureKey,
        bundleId: retained.manifest.bundleId,
        exportedAt: retained.manifest.exportedAt,
        runJson: '',
        ...(run.engineState?.generation !== undefined
          ? { generation: run.engineState.generation }
          : {}),
        bundleDigest: request.existingRef.bundleDigest,
      };
      await atomicJson(intentPath, original);
      prior = JSON.stringify(original);
    }
    if (prior && store.tier === 'spool') {
      // A flush interrupted between renaming a retired spool bundle out of sha256 and deleting
      // its spool intent leaves an intent naming a bundle the spool no longer holds; clear it so
      // a later outage replaying the same capture key starts a fresh capture cleanly.
      const existingIntent = JSON.parse(prior) as CaptureIntent;
      if (existingIntent.bundleDigest) {
        const destination = bundleDirectory(store, existingIntent.bundleDigest);
        const stage = path.join(store.root, 'staging', existingIntent.bundleId);
        if (
          !(await readOptional(path.join(destination, 'manifest.json'))) &&
          !(await readOptional(path.join(stage, 'manifest.json')))
        ) {
          await rm(intentPath, { force: true });
          prior = undefined;
        }
      }
    }
    const liveHistory = decisionHistoryFile(path.join(store.runsDir, `${run.id}.json`));
    const historyFile = existsSync(liveHistory)
      ? liveHistory
      : decisionHistoryFile(path.join(store.runsDir, 'archive', `${run.id}.json`));
    if (!prior && run.decisionHistoryCount && !existsSync(historyFile))
      throw new Error(`Decision history missing for run ${run.id}`);
    const historyPrefix =
      !prior && existsSync(historyFile) ? captureDecisionHistoryPrefix(historyFile) : undefined;
    const intent: CaptureIntent = prior
      ? JSON.parse(prior)
      : {
          runId: run.id,
          key: request.captureKey,
          bundleId: randomUUID(),
          exportedAt: new Date().toISOString(),
          runJson: `${JSON.stringify(
            {
              ...sanitizeRunForBundleExport(run, 'reference'),
              ...(historyPrefix
                ? { decisionHistoryCount: historyPrefix.toString('utf8').split('\n').length - 1 }
                : {}),
            },
            null,
            2,
          )}\n`,
          ...(historyPrefix ? { decisionHistoryBytes: historyPrefix.byteLength } : {}),
          ...(run.engineState?.generation !== undefined
            ? { generation: run.engineState.generation }
            : {}),
        };
    if (intent.key !== request.captureKey) throw new Error('Run bundle capture intent changed.');
    if (!prior) await atomicJson(intentPath, intent);
    if (intent.bundleDigest) {
      const ref: RunArtifactBundleRef = {
        storeId: store.id,
        bundleDigest: intent.bundleDigest,
        taskKey,
        manifestDigest: request.manifestDigest,
      };
      const destination = bundleDirectory(store, intent.bundleDigest);
      if (!(await readOptional(path.join(destination, 'manifest.json')))) {
        const stage = path.join(store.root, 'staging', intent.bundleId);
        const raw = await readFile(path.join(stage, 'manifest.json'), 'utf8');
        if (sha256Text(raw) !== intent.bundleDigest)
          throw new Error('Interrupted retained capture is corrupt.');
        await recordBundleBytes(store, intent.bundleDigest, await physicalBytes(stage));
        await publishBundleDirectory(store, intent.bundleDigest, stage, destination);
      }
      const retained = await readRetainedRunBundle(store, ref, run.id);
      const missingData = await commitRetainedPayloads(request, ref, retained.manifest);
      intent.committed = false;
      intent.runJson = '';
      await atomicJson(intentPath, intent);
      await rm(path.join(store.root, 'reservations', `${run.id}.json`), { force: true });
      return { ref, manifest: retained.manifest, missingData };
    }
    const stage = path.join(store.root, 'staging', intent.bundleId);
    // A crashed pre-publication copy has no committed reference and can be restarted.
    await rm(stage, { recursive: true, force: true });
    await mkdir(path.join(stage, 'runs'), { recursive: true });
    await mkdir(path.join(stage, 'tasks', taskKey), { recursive: true });
    const runPath = `runs/${run.id}.json`;
    const manifest: RunBundleManifest = {
      version: RUN_BUNDLE_VERSION,
      profile: 'reference',
      exportedAt: intent.exportedAt,
      bundleId: intent.bundleId,
      source: { farmslotRoot: request.farmslotRoot, runIds: [run.id] },
      remapPolicy: 'preserve-ids',
      runs: [
        {
          originalRunId: run.id,
          runPath,
          taskKey,
          taskRelativePath:
            strictTaskRelativePathFromFarmslotRoot(request.farmslotRoot, run.taskFile) ?? undefined,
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
    const missingData: string[] = [];
    let bundleBytes = Buffer.byteLength(intent.runJson) + (intent.decisionHistoryBytes ?? 0);
    let stagedBytes = bundleBytes;
    let storeBytes =
      (await chargedCaptureBytes(request, acquisitionSize)) + (intent.decisionHistoryBytes ?? 0);
    const taskRoot = await realpath(request.taskDir);
    const gatewayRoot = request.gatewayFiles && (await realpath(request.gatewayFiles.taskDir));
    const gatewayPaths = new Set(request.gatewayFiles?.paths);
    const ordered = [...request.artifacts].sort(
      (a, b) =>
        Number(isRunBundleMedia(a.path)) - Number(isRunBundleMedia(b.path)) ||
        a.path.localeCompare(b.path),
    );
    const manifestReserve =
      Buffer.byteLength(JSON.stringify(ordered)) + ordered.length * 300 + 4096;
    try {
      if (intent.decisionHistoryBytes) {
        if (
          bundleBytes + manifestReserve > policy.maxBundleBytes ||
          storeBytes + manifestReserve > policy.maxStoreBytes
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
        ...ordered.filter(({ path }) => !request.optionalReceipts?.has(path)),
        ...ordered.filter(({ path }) => request.optionalReceipts?.has(path)),
      ]) {
        assertSafeBundleRelativePath(artifact.path);
        if (
          shouldSkipBundleFile(path.posix.basename(artifact.path)) ||
          path.posix
            .dirname(artifact.path)
            .split('/')
            .some((segment) => shouldSkipBundleFilesystemEntry(segment, false))
        ) {
          missingData.push(`excluded:${artifact.path}`);
          continue;
        }
        const receipt = request.optionalReceipts?.get(artifact.path);
        if (receipt) {
          if (
            receipt.byteLength >
            Math.min(
              policy.maxBundleBytes - bundleBytes - manifestReserve,
              policy.maxStoreBytes - storeBytes - manifestReserve,
            )
          )
            continue;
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
              `[run-bundle] optional receipt refused for ${run.id}: ${(error as Error).name}`,
            );
            continue;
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
          bundleBytes += receipt.byteLength;
          stagedBytes += receipt.byteLength;
          storeBytes += receipt.byteLength;
          continue;
        }
        const source = resolvePathInsideRoot(
          gatewayRoot && gatewayPaths.has(artifact.path) ? gatewayRoot : taskRoot,
          artifact.path,
        );
        let size: number;
        try {
          if ((await realpath(source)) !== source || !(await lstat(source)).isFile())
            throw new Error(`Artifact is redirected: ${artifact.path}`);
          size = (await stat(source)).size;
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
          recordExpectedArtifact(manifest, taskKey, artifact);
          if (
            request.acquireMedia &&
            isRunBundleMedia(artifact.path) &&
            artifact.sha256 &&
            artifact.sizeBytes !== undefined
          ) {
            size = artifact.sizeBytes;
          } else {
            missingData.push(`missing:${artifact.path}`);
            continue;
          }
        }
        const media = isRunBundleMedia(artifact.path);
        const expected =
          media && !artifact.sha256
            ? { ...artifact, sha256: (await copyHashed(source, null, size)).sha256 }
            : artifact;
        // Keep manifest overhead and the protected report/metadata reserve ahead of media.
        let available = Math.min(
          policy.maxBundleBytes - bundleBytes - manifestReserve,
          policy.maxStoreBytes -
            storeBytes -
            manifestReserve -
            (media ? policy.metadataReserveBytes : 0),
        );
        if (media && size > available && request.archiveRoot) {
          const before = await chargedCaptureBytes(request, acquisitionSize);
          await archiveCaptureMedia(
            request,
            acquisitionSize,
            storeBytes - before + size + manifestReserve + policy.metadataReserveBytes,
          );
          storeBytes += (await chargedCaptureBytes(request, acquisitionSize)) - before;
          available = Math.min(
            policy.maxBundleBytes - bundleBytes - manifestReserve,
            policy.maxStoreBytes - storeBytes - manifestReserve - policy.metadataReserveBytes,
          );
          if (size > available)
            throw new RunBundleCapacityError(
              `Cannot retain media-capacity:${artifact.path}; pinned media or metadata still occupies capacity. Source retained; retry after freeing capacity.`,
            );
        }
        if (size > available) {
          if (!media)
            throw new Error(
              'Run bundle metadata capacity exhausted; free storage or raise gateway retention limits.',
            );
          recordExpectedArtifact(manifest, taskKey, expected, size);
          missingData.push(`media-capacity:${artifact.path}`);
          continue;
        }
        if (media) {
          recordExpectedArtifact(manifest, taskKey, expected, size);
          bundleBytes += size;
          storeBytes += size;
          continue;
        }
        const key = `tasks/${taskKey}/${artifact.path}`;
        const copied = await copyHashed(source, path.join(stage, key), Math.min(size, available));
        if (artifact.sha256 && copied.sha256 !== artifact.sha256.replace(/^sha256:/u, '')) {
          if (!request.allowChanged)
            throw new Error(`Captured artifact changed while retaining: ${artifact.path}`);
          missingData.push(`changed:${artifact.path}`);
        }
        manifest.entries[key] = { path: key, ...copied };
        bundleBytes += copied.bytes;
        stagedBytes += copied.bytes;
        storeBytes += copied.bytes;
      }
      if (missingData.length) manifest.missingData = missingData;
      const raw = `${JSON.stringify(manifest, null, 2)}\n`;
      if (
        bundleBytes + Buffer.byteLength(raw) > policy.maxBundleBytes ||
        storeBytes + Buffer.byteLength(raw) > policy.maxStoreBytes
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
      await recordBundleBytes(store, bundleDigest, stagedBytes + Buffer.byteLength(raw));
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
    } catch (error) {
      // Keep a published capture pinned by its persisted intent until commit/recovery.
      if (!intent.bundleDigest) await rm(stage, { recursive: true, force: true });
      throw error;
    }
  });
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

// Each store operation reports its wall time to a measured caller (`opsMs`).
function chargedStoreBytes(
  ...args: Parameters<typeof chargedStoreBytesUntimed>
): ReturnType<typeof chargedStoreBytesUntimed> {
  return timeBundleOp('storeWalk', () => chargedStoreBytesUntimed(...args)) as ReturnType<
    typeof chargedStoreBytesUntimed
  >;
}
function reservedMetadataBytes(
  ...args: Parameters<typeof reservedMetadataBytesUntimed>
): ReturnType<typeof reservedMetadataBytesUntimed> {
  return timeBundleOp('reservationsRead', () =>
    reservedMetadataBytesUntimed(...args),
  ) as ReturnType<typeof reservedMetadataBytesUntimed>;
}
function runBundleHousekeepingInventory(
  ...args: Parameters<typeof runBundleHousekeepingInventoryUntimed>
): ReturnType<typeof runBundleHousekeepingInventoryUntimed> {
  return timeBundleOp('housekeepingInventory', () =>
    runBundleHousekeepingInventoryUntimed(...args),
  ) as ReturnType<typeof runBundleHousekeepingInventoryUntimed>;
}
function archiveRunBundleMediaLocked(
  ...args: Parameters<typeof archiveRunBundleMediaLockedUntimed>
): ReturnType<typeof archiveRunBundleMediaLockedUntimed> {
  return timeBundleOp('mediaArchive', () =>
    archiveRunBundleMediaLockedUntimed(...args),
  ) as ReturnType<typeof archiveRunBundleMediaLockedUntimed>;
}
function completeRetainedPayloads(
  ...args: Parameters<typeof completeRetainedPayloadsUntimed>
): ReturnType<typeof completeRetainedPayloadsUntimed> {
  return timeBundleOp('payloadCompletion', () =>
    completeRetainedPayloadsUntimed(...args),
  ) as ReturnType<typeof completeRetainedPayloadsUntimed>;
}
function copyHashed(
  ...args: Parameters<typeof copyHashedUntimed>
): ReturnType<typeof copyHashedUntimed> {
  return timeBundleOp('payloadCopy', () => copyHashedUntimed(...args)) as ReturnType<
    typeof copyHashedUntimed
  >;
}
function syncPath(...args: Parameters<typeof syncPathUntimed>): ReturnType<typeof syncPathUntimed> {
  return timeBundleOp('fsync', () => syncPathUntimed(...args)) as ReturnType<
    typeof syncPathUntimed
  >;
}
function atomicJson(
  ...args: Parameters<typeof atomicJsonUntimed>
): ReturnType<typeof atomicJsonUntimed> {
  return timeBundleOp('recordWrite', () => atomicJsonUntimed(...args)) as ReturnType<
    typeof atomicJsonUntimed
  >;
}
function acquisitionBytes(
  ...args: Parameters<typeof acquisitionBytesUntimed>
): ReturnType<typeof acquisitionBytesUntimed> {
  return timeBundleOp('acquisitionScan', () => acquisitionBytesUntimed(...args)) as ReturnType<
    typeof acquisitionBytesUntimed
  >;
}
function readRetainedManifest(
  ...args: Parameters<typeof readRetainedManifestUntimed>
): ReturnType<typeof readRetainedManifestUntimed> {
  return timeBundleOp('manifestRead', () => readRetainedManifestUntimed(...args)) as ReturnType<
    typeof readRetainedManifestUntimed
  >;
}

/**
 * ADR-039 Amendment 10: one retained task file, read without opening the store, for offline
 * trace export. Returns null when the bundle or the file is not in place, or its bytes do not
 * match the manifest; it never writes, migrates or repairs anything.
 */

export interface RunBundleSpoolUsage {
  bundles: number;
  /** Recorded bundle bytes: what spool admission charges for published bundles. */
  bytes: number;
}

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
    const { directory, manifest } = await readRetainedManifest(spool, digest);
    if (!request.flushable(manifest)) {
      result.pendingDigests.push(digest);
      continue;
    }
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
        manifestCache.delete(`${spool.root}:${digest}`);
        stableStoreCharges.delete(stableChargeKey(spool));
        return true;
      },
    );
    if (!moved) {
      result.pendingDigests.push(digest);
      continue;
    }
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
    await rm(trash, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
    result.archivedDigests.push(digest);
  }
  return result;
}

export async function readRetainedTaskFileReadOnly(input: {
  storeRoot: string;
  bundleDigest: string;
  taskKey: string;
  relativePath: string;
}): Promise<Buffer | null> {
  if (!BUNDLE_DIGEST.test(input.bundleDigest)) return null;
  assertSafeBundleSegment(input.taskKey, 'task key');
  assertSafeBundleRelativePath(input.relativePath);
  const directory = path.join(input.storeRoot, 'sha256', input.bundleDigest);
  const read = async (file: string) => {
    try {
      return await readFile(file);
    } catch (error) {
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return null;
      throw error;
    }
  };
  const raw = await read(path.join(directory, 'manifest.json'));
  if (!raw || sha256Text(raw.toString('utf8')) !== input.bundleDigest) return null;
  const manifest = JSON.parse(raw.toString('utf8')) as RunBundleManifest;
  const key = `tasks/${input.taskKey}/${input.relativePath}`;
  const meta = manifest.entries[key];
  if (!meta) return null;
  // A payload kept elsewhere (deduplicated or archived) is not read here.
  const bytes = await read(resolvePathInsideRoot(directory, key));
  if (!bytes) return null;
  return createHash('sha256').update(bytes).digest('hex') === meta.sha256 ? bytes : null;
}
