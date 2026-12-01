import { createHash, randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export const UI_BUNDLE_MANIFEST_PATH = '/api/ui-bundle/manifest';
export const UI_BUNDLE_FILES_PREFIX = '/api/ui-bundle/files/';
export const MAX_BUNDLE_FILES = 2500;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
export const MAX_CACHED_VERSIONS = 2;
export const DEFAULT_SYNC_INTERVAL_MS = 15 * 60 * 1000;

const SHA256_RE = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DOWNLOAD_CONCURRENCY = 8;

export function gatewayHttpOrigin(connection, options = {}) {
  const { allowInsecureHttp = false } = options;
  if (!connection || typeof connection.url !== 'string') {
    throw new Error('Missing gateway connection URL.');
  }
  const parsed = new URL(connection.url);
  if (
    !['ws:', 'wss:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Gateway URL must be ws:// or wss:// without credentials or query parameters.');
  }
  const httpProtocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  if (httpProtocol === 'http:' && !allowInsecureHttp && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing to sync UI over plaintext HTTP from remote host "${parsed.hostname}". Use wss:// for remote gateways.`,
    );
  }
  parsed.protocol = httpProtocol;
  return parsed.origin;
}

export function validateBundleRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new Error('Invalid bundle file path.');
  }
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`Unsafe bundle file path: ${value}`);
  }
  const segments = value.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Path traversal rejected: ${value}`);
  }
  return value;
}

export function computeManifestHash(files) {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of sorted) {
    hash.update(`${file.path}:${file.sha256}:${file.size}\n`);
  }
  return hash.digest('hex');
}

export function validateUiManifest(raw, options = {}) {
  const maxFiles = options.maxFiles ?? MAX_BUNDLE_FILES;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxBundleBytes = options.maxBundleBytes ?? MAX_BUNDLE_BYTES;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('UI bundle manifest must be an object.');
  }
  if (typeof raw.hash !== 'string' || !SHA256_RE.test(raw.hash)) {
    throw new Error('UI bundle manifest has an invalid hash.');
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw new Error('UI bundle manifest must contain at least one file.');
  }
  if (raw.files.length > maxFiles) {
    throw new Error(`UI bundle exceeds maximum file count (${maxFiles}).`);
  }

  const seenPaths = new Set();
  const files = [];
  let totalBytes = 0;

  for (const entry of raw.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid file entry in UI bundle manifest.');
    }
    const relPath = validateBundleRelativePath(entry.path);
    if (seenPaths.has(relPath)) {
      throw new Error(`Duplicate path in UI bundle manifest: ${relPath}`);
    }
    seenPaths.add(relPath);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`Invalid SHA-256 for ${relPath}.`);
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxFileBytes) {
      throw new Error(`Invalid or oversized file entry ${relPath}.`);
    }
    totalBytes += entry.size;
    if (totalBytes > maxBundleBytes) {
      throw new Error(`UI bundle exceeds maximum total size (${maxBundleBytes} bytes).`);
    }
    files.push({ path: relPath, sha256: entry.sha256, size: entry.size });
  }

  if (!seenPaths.has('index.html')) {
    throw new Error('UI bundle manifest is missing index.html.');
  }

  const expectedHash = computeManifestHash(files);
  if (expectedHash !== raw.hash) {
    throw new Error('UI bundle manifest hash does not match file entries.');
  }

  const commitSha =
    typeof raw.commitSha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.commitSha)
      ? raw.commitSha.toLowerCase()
      : null;
  const builtAt =
    typeof raw.builtAt === 'string' && Number.isFinite(Date.parse(raw.builtAt))
      ? new Date(raw.builtAt).toISOString()
      : null;

  return { hash: raw.hash, commitSha, builtAt, files, totalBytes };
}

function encodeBundlePath(relPath) {
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function readResponseWithLimit(response, maxBytes) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Downloaded file exceeded size limit (${maxBytes} bytes).`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Downloaded file exceeded size limit (${maxBytes} bytes).`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json, */*' },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function isValidCachedVersionDir(cacheRootReal, versionDir) {
  try {
    const dirLink = await lstat(versionDir);
    if (dirLink.isSymbolicLink() || !dirLink.isDirectory()) return false;
    const realVersionDir = await realpath(versionDir);
    if (!realVersionDir.startsWith(`${cacheRootReal}${sep}`)) return false;
    const indexPath = join(realVersionDir, 'index.html');
    const indexLink = await lstat(indexPath);
    if (indexLink.isSymbolicLink() || !indexLink.isFile()) return false;
    const realIndex = await realpath(indexPath);
    return realIndex.startsWith(`${realVersionDir}${sep}`);
  } catch {
    // Missing or unreadable cache entry triggers baked UI fallback.
    return false;
  }
}

async function assertNoSymlinksInRelativePath(rootReal, relPath) {
  const segments = relPath.split('/');
  let current = rootReal;
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]);
    await mkdir(current, { recursive: true, mode: 0o700 });
    const link = await lstat(current);
    if (link.isSymbolicLink() || !link.isDirectory()) {
      throw new Error(`Refusing to write through symlinked directory: ${relPath}`);
    }
    const realCurrent = await realpath(current);
    if (!realCurrent.startsWith(`${rootReal}${sep}`)) {
      throw new Error(`Staging path escaped cache directory: ${relPath}`);
    }
  }
}

function isBakedNewer(bakedBuildInfo, candidateTimestamp) {
  if (!bakedBuildInfo?.builtAt) return false;
  const bakedMs = Date.parse(bakedBuildInfo.builtAt);
  if (!Number.isFinite(bakedMs)) return false;
  const candidateMs = candidateTimestamp ? Date.parse(candidateTimestamp) : Number.NaN;
  if (!Number.isFinite(candidateMs)) return true;
  return bakedMs >= candidateMs;
}

export async function resolveCachedUiRoot({ userDataDir, bakedUiDir, bakedBuildInfo }) {
  const cacheDir = join(userDataDir, 'ui-cache');
  const activeFile = join(cacheDir, 'active.json');
  try {
    const raw = JSON.parse(await readFile(activeFile, 'utf8'));
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.hash !== 'string' ||
      !SHA256_RE.test(raw.hash)
    ) {
      return { uiRoot: bakedUiDir, source: 'baked', active: null, reason: 'invalid-active' };
    }
    const cacheRootReal = await realpath(cacheDir);
    const versionDir = join(cacheRootReal, raw.hash);
    if (!(await isValidCachedVersionDir(cacheRootReal, versionDir))) {
      return { uiRoot: bakedUiDir, source: 'baked', active: null, reason: 'missing-cache' };
    }
    const cacheTimestamp = raw.builtAt ?? raw.syncedAt ?? null;
    if (isBakedNewer(bakedBuildInfo, cacheTimestamp)) {
      return { uiRoot: bakedUiDir, source: 'baked', active: null, reason: 'baked-newer' };
    }
    return {
      uiRoot: versionDir,
      source: 'synced',
      active: {
        hash: raw.hash,
        commitSha: typeof raw.commitSha === 'string' ? raw.commitSha : null,
        builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : null,
        syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : null,
        gatewayOrigin: typeof raw.gatewayOrigin === 'string' ? raw.gatewayOrigin : null,
      },
      reason: 'cached',
    };
  } catch {
    // Missing or unreadable cache falls back cleanly to baked UI.
    return { uiRoot: bakedUiDir, source: 'baked', active: null, reason: 'fallback' };
  }
}

async function pruneOldCacheVersions(cacheDir, keepHash, maxVersions = MAX_CACHED_VERSIONS) {
  const entries = await readdir(cacheDir, { withFileTypes: true });
  const versionDirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.staging-')) {
      await rm(join(cacheDir, entry.name), { recursive: true, force: true });
      continue;
    }
    if (!entry.isDirectory() || !SHA256_RE.test(entry.name)) continue;
    const fullPath = join(cacheDir, entry.name);
    if (entry.name === keepHash) continue;
    try {
      const info = await stat(fullPath);
      versionDirs.push({ name: entry.name, fullPath, mtimeMs: info.mtimeMs });
    } catch {
      // Entry disappeared concurrently.
    }
  }
  versionDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keepOthers = Math.max(0, maxVersions - 1);
  for (const stale of versionDirs.slice(keepOthers)) {
    await rm(stale.fullPath, { recursive: true, force: true });
  }
}

async function tryReuseVerifiedFile(previousDir, fileEntry) {
  if (!previousDir) return null;
  try {
    const candidate = resolve(previousDir, fileEntry.path);
    if (!candidate.startsWith(`${previousDir}${sep}`)) return null;
    const link = await lstat(candidate);
    if (link.isSymbolicLink() || !link.isFile()) return null;
    const bytes = await readFile(candidate);
    if (bytes.byteLength !== fileEntry.size) return null;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return sha256 === fileEntry.sha256 ? bytes : null;
  } catch {
    // Cache miss — download from gateway.
    return null;
  }
}

async function writeVerifiedBundleFile(stagingRootReal, fileEntry, bytes) {
  await assertNoSymlinksInRelativePath(stagingRootReal, fileEntry.path);
  const destination = resolve(stagingRootReal, fileEntry.path);
  if (!destination.startsWith(`${stagingRootReal}${sep}`)) {
    throw new Error(`Destination escaped staging root: ${fileEntry.path}`);
  }
  await writeFile(destination, bytes, { mode: 0o600 });
}

export async function syncUiBundle({
  connection,
  userDataDir,
  bakedBuildInfo = null,
  currentActiveHash = null,
  currentActiveDir = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  maxFiles = MAX_BUNDLE_FILES,
  maxFileBytes = MAX_FILE_BYTES,
  maxBundleBytes = MAX_BUNDLE_BYTES,
  maxCachedVersions = MAX_CACHED_VERSIONS,
  allowInsecureHttp = false,
}) {
  let origin;
  try {
    origin = gatewayHttpOrigin(connection, { allowInsecureHttp });
  } catch (error) {
    return {
      status: 'skipped-untrusted',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let manifestResponse;
  try {
    manifestResponse = await fetchWithTimeout(
      fetchImpl,
      `${origin}${UI_BUNDLE_MANIFEST_PATH}`,
      timeoutMs,
    );
  } catch (error) {
    return {
      status: 'offline',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (manifestResponse.status === 404) {
    return { status: 'unsupported' };
  }
  if (manifestResponse.status >= 300 && manifestResponse.status < 400) {
    return { status: 'error', error: 'Refused redirect while fetching UI bundle manifest.' };
  }
  if (!manifestResponse.ok) {
    return {
      status: 'error',
      error: `Gateway returned HTTP ${manifestResponse.status} for UI manifest.`,
    };
  }

  let manifest;
  try {
    const rawManifest = await manifestResponse.json();
    manifest = validateUiManifest(rawManifest, { maxFiles, maxFileBytes, maxBundleBytes });
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (bakedBuildInfo && isBakedNewer(bakedBuildInfo, manifest.builtAt)) {
    return { status: 'baked-newer', hash: manifest.hash, manifest };
  }

  const cacheDir = join(userDataDir, 'ui-cache');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const cacheRootReal = await realpath(cacheDir);
  const targetDir = join(cacheRootReal, manifest.hash);

  if (
    manifest.hash === currentActiveHash &&
    (await isValidCachedVersionDir(cacheRootReal, targetDir))
  ) {
    return { status: 'up-to-date', hash: manifest.hash, uiRoot: targetDir, manifest };
  }

  const previousDir =
    currentActiveDir && currentActiveDir.startsWith(`${cacheRootReal}${sep}`)
      ? currentActiveDir
      : null;

  const stagingDir = join(
    cacheRootReal,
    `.staging-${manifest.hash.slice(0, 12)}-${randomBytes(6).toString('hex')}`,
  );
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const stagingRootReal = await realpath(stagingDir);

  try {
    let remainingBudget = maxBundleBytes;
    const pending = [...manifest.files];
    const worker = async () => {
      while (pending.length > 0) {
        const fileEntry = pending.shift();
        if (!fileEntry) return;
        let bytes = await tryReuseVerifiedFile(previousDir, fileEntry);
        if (!bytes) {
          const fileUrl = `${origin}${UI_BUNDLE_FILES_PREFIX}${encodeBundlePath(fileEntry.path)}`;
          const res = await fetchWithTimeout(fetchImpl, fileUrl, timeoutMs);
          if (res.status >= 300 && res.status < 400) {
            throw new Error(`Refused redirect while downloading ${fileEntry.path}.`);
          }
          if (!res.ok) {
            throw new Error(`Failed to download ${fileEntry.path} (HTTP ${res.status}).`);
          }
          const perFileLimit = Math.min(fileEntry.size, maxFileBytes, remainingBudget);
          bytes = await readResponseWithLimit(res, perFileLimit);
          if (bytes.byteLength !== fileEntry.size) {
            throw new Error(
              `Size mismatch for ${fileEntry.path}: expected ${fileEntry.size}, got ${bytes.byteLength}.`,
            );
          }
          const actualSha = createHash('sha256').update(bytes).digest('hex');
          if (actualSha !== fileEntry.sha256) {
            throw new Error(`SHA-256 mismatch for ${fileEntry.path}.`);
          }
        }
        remainingBudget -= bytes.byteLength;
        if (remainingBudget < 0) {
          throw new Error(`UI bundle exceeded total size limit (${maxBundleBytes} bytes).`);
        }
        await writeVerifiedBundleFile(stagingRootReal, fileEntry, bytes);
      }
    };

    const workers = Array.from(
      { length: Math.min(DOWNLOAD_CONCURRENCY, manifest.files.length) },
      () => worker(),
    );
    await Promise.all(workers);

    if (!(await isValidCachedVersionDir(cacheRootReal, stagingRootReal))) {
      throw new Error('Staged UI bundle failed integrity verification.');
    }

    // Atomically promote staging dir into content-addressed targetDir.
    if (await isValidCachedVersionDir(cacheRootReal, targetDir)) {
      await rm(stagingRootReal, { recursive: true, force: true });
    } else {
      await rm(targetDir, { recursive: true, force: true });
      await rename(stagingRootReal, targetDir);
    }

    const activeRecord = {
      hash: manifest.hash,
      commitSha: manifest.commitSha,
      builtAt: manifest.builtAt,
      syncedAt: new Date().toISOString(),
      gatewayOrigin: origin,
    };
    const activePath = join(cacheRootReal, 'active.json');
    const activeTmp = `${activePath}.tmp.${randomBytes(4).toString('hex')}`;
    await mkdir(dirname(activePath), { recursive: true, mode: 0o700 });
    await writeFile(activeTmp, `${JSON.stringify(activeRecord, null, 2)}\n`, { mode: 0o600 });
    await rename(activeTmp, activePath);

    await pruneOldCacheVersions(cacheRootReal, manifest.hash, maxCachedVersions);

    return {
      status: 'updated',
      hash: manifest.hash,
      uiRoot: targetDir,
      manifest,
      active: activeRecord,
    };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}
