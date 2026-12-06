import { randomUUID } from 'node:crypto';
import { constants, type Dirent, existsSync, type Stats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import lockfile from 'proper-lockfile';

import { isRecord } from '@farmslot/protocol';

import { sha256Text } from '../hashing.js';
import { resolvePathInsideRoot } from '../safe-paths.js';

import { readBundleRecord } from './charge-cache.js';
import { atomicJson, copyHashed, physicalBytes, readOptional, syncPath } from './io.js';
import { bundleLockOptions, withRunBundleStoreLock } from './locks.js';
import { finishRunBundleMigration, migrationFile, readMigration } from './migration-journal.js';
import { readRetainedManifest } from './reader.js';
import { absoluteStoreRoot, assertStoreRootParent, retentionDocument } from './settings.js';
import { openRunBundleStore } from './store.js';
import {
  BUNDLE_DIGEST,
  bundleUsagePath,
  hasCode,
  parseRunBundleMissingData,
  type RunBundleAvailability,
  type RunBundleMigrationRequest,
  type RunBundleMigrationResult,
  type RunBundleStore,
} from './types.js';

async function copyStoreEntry(entry: Dirent, source: string, target: string): Promise<void> {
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
    return;
  }
  if (!entry.isFile()) throw new Error(`Unsupported run bundle store entry: ${from}`);
  const bytes = (await stat(from)).size;
  const original = await copyHashed(from, null, bytes);
  if (
    existing?.isFile() &&
    existing.size === bytes &&
    (await copyHashed(to, null, bytes)).sha256 === original.sha256
  )
    return;
  const partial = `${to}.${randomUUID()}.tmp`;
  await copyFile(from, partial, constants.COPYFILE_FICLONE);
  await syncPath(partial);
  const copied = await copyHashed(partial, null, bytes);
  if (copied.bytes !== bytes || copied.sha256 !== original.sha256)
    throw new Error(`Run bundle migration copy verification failed: ${from}`);
  await rename(partial, to);
}

/** Retry partial copies, reusing identical files and removing only obsolete migration output. */
export async function copyStoreTree(source: string, target: string): Promise<void> {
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
  for (const entry of entries) await copyStoreEntry(entry, source, target);
  await syncPath(target);
}

/** Every retained payload, wherever it lives, still matches the bundle's manifest entry. */
export async function verifyRetainedBundle(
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

async function assertNoActiveRepairs(source: RunBundleStore): Promise<void> {
  // Repairs transfer into staging outside the global lock. Do not snapshot a live transfer.
  for (const name of await readdir(source.runsDir)) {
    if (!/^bundle-repair-[a-f0-9]{64}\.lock$/u.test(name)) continue;
    const options = bundleLockOptions(source, name);
    if (await lockfile.check(options.lockfilePath, options))
      throw new Error(
        'Run bundle media transfer is active; retry migration after capture finishes.',
      );
  }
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
      await assertNoActiveRepairs(source);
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
