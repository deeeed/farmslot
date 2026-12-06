import { type Dirent, existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';

import { sha256Text } from '../hashing.js';

import { atomicJson, physicalBytes, readOptional, syncPath, type WalkHooks } from './io.js';
import { timeBundleOp } from './timing.js';
import {
  BUNDLE_DIGEST,
  bundleDirectory,
  bundleUsagePath,
  hasCode,
  type RunBundleAvailability,
  type RunBundleStore,
} from './types.js';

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

export async function storeStamps(store: RunBundleStore): Promise<string[]> {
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

export function invalidateStableStoreCharge(store: RunBundleStore): void {
  stableStoreCharges.delete(stableChargeKey(store));
}

export async function readBundleRecord(store: RunBundleStore, digest: string) {
  const raw = await readOptional(bundleUsagePath(store, digest));
  const bytes: unknown = raw && (JSON.parse(raw) as { bytes?: unknown }).bytes;
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

export async function recordBundleBytes(store: RunBundleStore, digest: string, bytes: number) {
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

export async function recordedBundleBytes(store: RunBundleStore, digest: string): Promise<number> {
  const recorded = await readBundleRecord(store, digest);
  if (recorded !== undefined) return recorded;
  // Published before the record existed: measured once, then kept current.
  const measured = await physicalBytes(bundleDirectory(store, digest));
  await recordBundleBytes(store, digest, measured);
  return measured;
}

/**
 * Moves a staged bundle into `sha256/` (its byte record already written) and adds that record
 * to the stable store charge: the walk would now count it. The stage leaves `staging/`, which
 * is walked on every read, so it needs no adjustment.
 */
export async function publishBundleDirectory(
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
export async function writeAvailabilityRecord(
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
export async function adjustStableStoreCharge(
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

export function chargedStoreBytes(
  store: RunBundleStore,
  stagedCharges?: Map<string, number>,
): Promise<number> {
  return timeBundleOp('storeWalk', () => chargedStoreBytesUntimed(store, stagedCharges));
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

export function reservedMetadataBytes(
  store: RunBundleStore,
  exceptRunId?: string,
): Promise<number> {
  return timeBundleOp('reservationsRead', () => reservedMetadataBytesUntimed(store, exceptRunId));
}
