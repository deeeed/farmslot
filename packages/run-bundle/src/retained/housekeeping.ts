import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import lockfile from 'proper-lockfile';

import {
  decisionArtifactBundleRef,
  isActiveListRun,
  isRunBundleManifest,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';

import { readBundleManifestFromDir } from '../archive.js';
import { parseRunRecordFile } from '../collect.js';
import { decisionHistoryFile, readDecisionHistoryFileAsync } from '../decision-history.js';
import { assertSafeBundleSegment } from '../safe-paths.js';

import { fileStamp } from './io.js';
import { bundleLockOptions } from './locks.js';
import { assertStorePairing } from './store.js';
import { timeBundleOp } from './timing.js';
import {
  BUNDLE_DIGEST,
  bundleDirectory,
  type CaptureIntent,
  captureIntentsDirectory,
  hasCode,
  repairLockName,
  resolveRetainedRunBundleRef,
  type RunBundleHousekeepingPath,
  runBundleRecordPaths,
  runBundleRefs,
  type RunBundleStore,
} from './types.js';

/** Records left behind by a bundle that already left `sha256/`, archived per housekeeping pass. */
const ORPHAN_RECORDS_PER_PASS = 200;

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

function readManifestOwnerRunId(directory: string): string {
  try {
    const parsed: unknown = JSON.parse(readBundleManifestFromDir(directory));
    if (!isRunBundleManifest(parsed)) return 'bundle-housekeeping';
    return parsed.runs[0]?.originalRunId ?? 'bundle-housekeeping';
  } catch {
    // An unreadable manifest is still unreferenced storage.
    return 'bundle-housekeeping';
  }
}

async function scanCaptureIntents(
  store: RunBundleStore,
  now: number,
  activeRuns: Map<string, number | undefined>,
  pinned: Set<string>,
  cleanup: RunBundleHousekeepingPath[],
) {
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
  return { activeStages, captureRuns, committedIntents };
}

async function collectInactiveCleanup(
  store: RunBundleStore,
  now: number,
  activeRuns: Map<string, number | undefined>,
  captureRuns: Set<string>,
  activeStages: Set<string>,
  cleanup: RunBundleHousekeepingPath[],
): Promise<void> {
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
}

async function collectOrphanRecords(
  store: RunBundleStore,
  now: number,
  present: Set<string>,
  records: Set<string>,
  referenced: Set<string>,
  pinned: Set<string>,
  archivable: RunBundleHousekeepingPath[],
): Promise<void> {
  // Records whose bundle already left the store (archived before its records moved with it, an
  // interrupted pass, or garbage collection).
  // Availability may journal archived media locations, so these are archived, never deleted.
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
}

/** Metadata/staging selection shared by the standalone collector and archive-only gateway. Caller holds the bundle lock. */
async function runBundleHousekeepingInventoryUntimed(store: RunBundleStore, now: number) {
  const cleanup: RunBundleHousekeepingPath[] = [];
  const referenced = new Set<string>();
  const activeRuns = new Map<string, number | undefined>();
  const pinned = new Set<string>();
  for (const runsDir of [store.runsDir, path.join(store.runsDir, 'archive')]) {
    for (const run of await runInventoryEntries(runsDir)) {
      if (run.active) activeRuns.set(run.runId, run.generation);
      for (const { ref, pin } of run.refs) {
        if (ref.storeId !== store.id) continue;
        referenced.add(ref.bundleDigest);
        if (pin) pinned.add(ref.bundleDigest);
      }
    }
  }
  const { activeStages, captureRuns, committedIntents } = await scanCaptureIntents(
    store,
    now,
    activeRuns,
    pinned,
    cleanup,
  );
  await collectInactiveCleanup(store, now, activeRuns, captureRuns, activeStages, cleanup);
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
    const runId = readManifestOwnerRunId(directory);
    // Intents first: a host interrupted between entries leaves the bundle to select again.
    for (const intent of committedIntents.get(digest) ?? [])
      archivable.push({ path: intent, runId, store: 'bundle-intents' });
    // The directory before its records: a crash between them leaves records with no bundle, which
    // the orphan rule below archives, never a live bundle without its availability record.
    archivable.push({ path: directory, runId, store: 'run-bundles' });
    for (const record of runBundleRecordPaths(store.root, digest))
      if (records.has(record)) archivable.push({ path: record, runId, store: 'bundle-records' });
  }
  await collectOrphanRecords(store, now, new Set(digests), records, referenced, pinned, archivable);
  return { cleanup, archivable, referenced, pinned, committedIntents };
}

export function runBundleHousekeepingInventory(store: RunBundleStore, now: number) {
  return timeBundleOp('housekeepingInventory', () =>
    runBundleHousekeepingInventoryUntimed(store, now),
  );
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
