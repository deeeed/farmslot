import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  isRunBundleManifest,
  type RunArtifactBundleRef,
  type RunBundleManifest,
} from '@farmslot/protocol';

import { isRunBundleMedia } from '../copy-tree.js';
import { sha256Text } from '../hashing.js';
import {
  assertSafeBundleRelativePath,
  assertSafeBundleSegment,
  resolvePathInsideRoot,
} from '../safe-paths.js';

import { copyHashed, fileStamp, readOptional, statsStamp } from './io.js';
import { assertStorePairing } from './store.js';
import { timeBundleOp } from './timing.js';
import {
  BUNDLE_DIGEST,
  bundleDirectory,
  CorruptRetainedManifestError,
  hasCode,
  MissingRetainedBundleError,
  parseRunBundleMissingData,
  type ResolvedRunBundleEntry,
  type RetainedEntryOptions,
  type RetainedRunBundleSnapshot,
  type RunBundleAvailability,
  type RunBundleStore,
} from './types.js';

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

export function invalidateManifestCache(store: RunBundleStore, digest: string): void {
  manifestCache.delete(`${store.root}:${digest}`);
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

export function readRetainedManifest(store: RunBundleStore, digest: string) {
  return timeBundleOp('manifestRead', () => readRetainedManifestUntimed(store, digest));
}

async function readCachedAvailability(
  store: RunBundleStore,
  bundleDigest: string,
): Promise<RunBundleAvailability | undefined> {
  const journal = path.join(store.root, 'availability', `${bundleDigest}.json`);
  const stamp = await fileStamp(journal, Date.now());
  const cached = availabilityCache.get(journal);
  if (!stamp.racy && cached?.stamp === stamp.key) return cached.value;
  const raw = await readOptional(journal);
  const availability: RunBundleAvailability | undefined = raw ? JSON.parse(raw) : undefined;
  if (availability && !stamp.racy && (await fileStamp(journal, Date.now())).key === stamp.key)
    rememberBundleRead(availabilityCache, journal, { stamp: stamp.key, value: availability });
  return availability;
}

async function resolveArchivedOrMissingEntry(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  retainedManifest: RunBundleManifest,
  key: string,
  relativePath: string,
): Promise<{ file: string; real: string }> {
  const availability = await readCachedAvailability(store, ref.bundleDigest);
  const archivePath = availability?.archivedPaths?.[key];
  if (archivePath) {
    if (!path.isAbsolute(archivePath) || !isRunBundleMedia(key))
      throw new Error('Invalid retained media archive path.');
    return { file: archivePath, real: await realpath(archivePath) };
  }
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

async function verifyArchivedEntryBytes(
  file: string,
  info: Stats,
  meta: { sha256: string; bytes: number },
  relativePath: string,
): Promise<void> {
  const stamp = statsStamp(info, Date.now());
  const verification = `${file}:${meta.sha256}`;
  if (!stamp.racy && verifiedArchive.get(verification) === stamp.key) return;
  const actual = await copyHashed(file, null, meta.bytes);
  if (
    actual.sha256 !== meta.sha256 ||
    actual.bytes !== meta.bytes ||
    (await fileStamp(file, Date.now())).key !== stamp.key
  )
    throw new Error(`Retained archive bytes changed: ${relativePath}`);
  if (!stamp.racy) rememberBundleRead(verifiedArchive, verification, stamp.key);
}

export async function readRetainedRunBundle(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  runId: string,
): Promise<RetainedRunBundleSnapshot> {
  await assertStorePairing(store);
  if (store.id !== ref.storeId) throw new Error('Retained bundle belongs to another Run store.');
  assertSafeBundleSegment(ref.taskKey, 'task key');
  const { directory, manifest, owners } = await readRetainedManifest(store, ref.bundleDigest).catch(
    (error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
      throw new MissingRetainedBundleError(ref.bundleDigest, { cause: error });
    },
  );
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
    let fromArchive = false;
    let real: string;
    try {
      real = await realpath(file);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      const resolved = await resolveArchivedOrMissingEntry(
        store,
        ref,
        retainedManifest,
        key,
        relativePath,
      );
      file = resolved.file;
      real = resolved.real;
      fromArchive = true;
    }
    if (real !== file) throw new Error('Retained bundle contains a redirected path.');
    const info = await lstat(file);
    if (!info.isFile() || info.size !== meta.bytes)
      throw new Error(`Retained artifact is missing, pruned or changed: ${relativePath}`);
    if (fromArchive && !options?.metadataOnly)
      await verifyArchivedEntryBytes(file, info, meta, relativePath);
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

export async function readRunBundleAvailability(
  store: RunBundleStore,
  ref: RunArtifactBundleRef,
  runId: string,
): Promise<RunBundleAvailability> {
  await readRetainedRunBundle(store, ref, runId);
  const raw = await readOptional(path.join(store.root, 'availability', `${ref.bundleDigest}.json`));
  return raw ? JSON.parse(raw) : { revision: 0, prunedPaths: [] };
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

/**
 * ADR-039 Amendment 10: one retained task file, read without opening the store, for offline
 * trace export. Returns null when the bundle or the file is not in place, or its bytes do not
 * match the manifest; it never writes, migrates or repairs anything.
 */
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
