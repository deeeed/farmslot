// methods/static-ui.ts — serve the built Command Center UI bundle from the gateway.
//
// An installed farmslot runs `vite build` once; the gateway then serves the SPA
// on its own HTTP port so the dashboard and the WebSocket API share one origin
// (the UI derives ws://<host>/ws from window.location). No vite dev server at
// runtime. A dev gateway with no bundle present falls through to a 404 unchanged.
//
// Desktop clients also sync the built bundle over /api/ui-bundle/manifest and
// /api/ui-bundle/files/<path> while preserving their local 127.0.0.1/cc/ origin.
import { createHash } from 'node:crypto';
import { createReadStream, type Stats, statSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, normalize, relative, resolve, sep } from 'node:path';

import { farmslotRoot } from '../core/index.js';

import { mimeForPath } from './filesystem/range-serving.js';
import { sendUiFile } from './static-ui-response.js';

const UI_DIST = resolve(farmslotRoot(), 'apps', 'command-center', 'ui', 'dist');

export const UI_BUNDLE_MANIFEST_PATH = '/api/ui-bundle/manifest';
export const UI_BUNDLE_FILES_PREFIX = '/api/ui-bundle/files/';

const RETRYABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EBUSY', 'EAGAIN', 'EPERM']);

export interface UiBundleFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface UiBundleManifest {
  hash: string;
  commitSha: string | null;
  builtAt: string;
  files: UiBundleFileEntry[];
}

interface CachedManifest {
  signature: string;
  manifest: UiBundleManifest;
  serialized: Buffer;
}

const manifestCache = new Map<string, CachedManifest>();
const manifestInFlight = new Map<string, Promise<CachedManifest | null>>();

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function isRetryableFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && RETRYABLE_FS_CODES.has(code);
}

async function readGitCommitSha(repoRoot: string): Promise<string | null> {
  try {
    let gitDir = join(repoRoot, '.git');
    const gitStat = await stat(gitDir);
    if (gitStat.isFile()) {
      const pointer = (await readFile(gitDir, 'utf8')).trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match) return null;
      gitDir = resolve(repoRoot, match[1].trim());
    }
    const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
    if (/^[0-9a-f]{40,64}$/i.test(head)) return head.toLowerCase();
    const refMatch = /^ref:\s*(.+)$/i.exec(head);
    if (!refMatch) return null;
    const refName = refMatch[1].trim();
    try {
      const sha = (await readFile(join(gitDir, refName), 'utf8')).trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
    } catch {
      // Fall through to commondir / packed-refs.
    }
    let commonGitDir = gitDir;
    try {
      const commonDirPointer = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
      if (commonDirPointer) commonGitDir = resolve(gitDir, commonDirPointer);
    } catch {
      // Standard repository without separate commondir.
    }
    try {
      const sha = (await readFile(join(commonGitDir, refName), 'utf8')).trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
    } catch {
      // Fall through to packed-refs.
    }
    try {
      const packed = await readFile(join(commonGitDir, 'packed-refs'), 'utf8');
      for (const line of packed.split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refName && /^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
      }
    } catch {
      // No packed-refs file.
    }
    return null;
  } catch {
    // Missing or unreadable git metadata is non-fatal for bundle serving.
    return null;
  }
}

async function readBundleBuildInfo(
  uiDistDir: string,
): Promise<{ commitSha: string | null; builtAt: string | null }> {
  const buildInfoPath = join(uiDistDir, 'build-info.json');
  try {
    const raw = JSON.parse(await readFile(buildInfoPath, 'utf8')) as Record<string, unknown>;
    const commitSha =
      typeof raw.commitSha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.commitSha)
        ? raw.commitSha.toLowerCase()
        : null;
    const builtAt =
      typeof raw.builtAt === 'string' && Number.isFinite(Date.parse(raw.builtAt))
        ? new Date(raw.builtAt).toISOString()
        : null;
    return { commitSha, builtAt };
  } catch {
    // Missing or corrupt build-info.json falls back to filesystem metadata.
    return { commitSha: null, builtAt: null };
  }
}

async function collectBundleFiles(realRoot: string): Promise<UiBundleFileEntry[]> {
  const files: UiBundleFileEntry[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = await readFile(fullPath);
      const sha256 = createHash('sha256').update(content).digest('hex');
      const relPath = relative(realRoot, fullPath).split(sep).join('/');
      files.push({ path: relPath, sha256, size: content.byteLength });
    }
  };
  await walk(realRoot);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

export function computeUiBundleHash(files: UiBundleFileEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of sorted) {
    hash.update(`${file.path}:${file.sha256}:${file.size}\n`);
  }
  return hash.digest('hex');
}

async function bundleSignature(uiDistDir: string): Promise<string | null> {
  const indexPath = join(uiDistDir, 'index.html');
  try {
    const indexStat = await stat(indexPath);
    if (!indexStat.isFile()) return null;
    const assetsStat = await stat(join(uiDistDir, 'assets')).catch(() => null);
    const buildInfoStat = await stat(join(uiDistDir, 'build-info.json')).catch(() => null);
    return [
      indexStat.mtimeMs,
      indexStat.size,
      assetsStat?.mtimeMs ?? 0,
      buildInfoStat?.mtimeMs ?? 0,
    ].join(':');
  } catch {
    // Missing dist or index.html means no bundle is currently available.
    return null;
  }
}

async function loadCachedManifest(
  uiDistDir: string,
  repoRoot: string,
): Promise<CachedManifest | null> {
  const signature = await bundleSignature(uiDistDir);
  if (!signature) return null;

  const cached = manifestCache.get(uiDistDir);
  if (cached && cached.signature === signature) return cached;

  const inflightKey = `${uiDistDir}::${signature}`;
  const existingRefresh = manifestInFlight.get(inflightKey);
  if (existingRefresh) return existingRefresh;

  const refresh = (async (): Promise<CachedManifest | null> => {
    const realRoot = await realpath(uiDistDir);
    const indexStat = await stat(join(realRoot, 'index.html'));
    const files = await collectBundleFiles(realRoot);
    if (!files.some((file) => file.path === 'index.html')) return null;

    const buildInfo = await readBundleBuildInfo(realRoot);
    const manifest: UiBundleManifest = {
      hash: computeUiBundleHash(files),
      commitSha: buildInfo.commitSha ?? (await readGitCommitSha(repoRoot)),
      builtAt: buildInfo.builtAt ?? indexStat.mtime.toISOString(),
      files,
    };

    // Recheck the bundle signature before caching so a live rebuild cannot publish a torn manifest.
    const latestSignature = await bundleSignature(uiDistDir);
    if (latestSignature !== signature) {
      const rebuildError = new Error(
        'UI bundle changed during manifest generation',
      ) as NodeJS.ErrnoException & { failedSignature?: string };
      rebuildError.code = 'EAGAIN';
      rebuildError.failedSignature = signature;
      throw rebuildError;
    }

    const serialized = Buffer.from(JSON.stringify(manifest));
    const entry: CachedManifest = { signature, manifest, serialized };
    manifestCache.set(uiDistDir, entry);
    return entry;
  })().finally(() => {
    manifestInFlight.delete(inflightKey);
  });

  manifestInFlight.set(inflightKey, refresh);
  return refresh;
}

export async function buildUiBundleManifest(
  uiDistDir: string = UI_DIST,
  repoRoot: string = farmslotRoot(),
): Promise<UiBundleManifest | null> {
  const cached = await loadCachedManifest(uiDistDir, repoRoot);
  return cached?.manifest ?? null;
}

export function isUiBundleRoute(url: string | undefined): boolean {
  const urlPath = (url ?? '').split('?')[0];
  return urlPath === UI_BUNDLE_MANIFEST_PATH || urlPath.startsWith(UI_BUNDLE_FILES_PREFIX);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headOnly = false,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

/**
 * Serve read-only UI bundle endpoints for Farmslot Desktop sync:
 * - GET /api/ui-bundle/manifest
 * - GET /api/ui-bundle/files/<relative-path>
 * Returns true if the request path matched a bundle route.
 */
export async function serveUiBundleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  options?: { uiDistDir?: string; repoRoot?: string },
): Promise<boolean> {
  const urlPath = (req.url ?? '').split('?')[0];
  if (!isUiBundleRoute(urlPath)) {
    return false;
  }

  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  const uiDistDir = options?.uiDistDir ?? UI_DIST;
  const repoRoot = options?.repoRoot ?? farmslotRoot();
  const headOnly = method === 'HEAD';

  try {
    if (urlPath === UI_BUNDLE_MANIFEST_PATH) {
      const cached = await loadCachedManifest(uiDistDir, repoRoot);
      if (!cached) {
        sendJson(res, 404, { error: 'UI bundle not available' }, headOnly);
        return true;
      }
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': String(cached.serialized.byteLength),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(headOnly ? undefined : cached.serialized);
      }
      return true;
    }

    let relPath: string;
    try {
      relPath = decodeURIComponent(urlPath.slice(UI_BUNDLE_FILES_PREFIX.length));
    } catch {
      sendJson(res, 400, { error: 'Invalid path encoding' }, headOnly);
      return true;
    }

    if (
      !relPath ||
      relPath.startsWith('/') ||
      relPath.includes('\\') ||
      relPath.includes('\0') ||
      relPath.split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      sendJson(res, 400, { error: 'Invalid bundle file path' }, headOnly);
      return true;
    }

    let realRoot: string;
    try {
      await stat(join(uiDistDir, 'index.html'));
      realRoot = await realpath(uiDistDir);
    } catch {
      sendJson(res, 404, { error: 'UI bundle not available' }, headOnly);
      return true;
    }

    const candidate = resolve(realRoot, relPath);
    if (!candidate.startsWith(realRoot + sep)) {
      sendJson(res, 403, { error: 'Forbidden path' }, headOnly);
      return true;
    }

    let linkStat;
    try {
      linkStat = await lstat(candidate);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
        sendJson(res, 404, { error: 'Bundle file not found' }, headOnly);
        return true;
      }
      throw error;
    }
    if (linkStat.isSymbolicLink()) {
      sendJson(res, 403, { error: 'Symlinks are not served from UI bundle' }, headOnly);
      return true;
    }

    const realTarget = await realpath(candidate);
    if (!realTarget.startsWith(realRoot + sep)) {
      sendJson(res, 403, { error: 'Forbidden path' }, headOnly);
      return true;
    }
    const targetStat = await stat(realTarget);
    if (!targetStat.isFile()) {
      sendJson(res, 404, { error: 'Bundle file not found' }, headOnly);
      return true;
    }

    res.writeHead(200, {
      'Content-Type': mimeForPath(realTarget),
      'Content-Length': String(targetStat.size),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (headOnly || res.destroyed || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return true;
    }
    await new Promise<void>((resolveStream) => {
      if (res.destroyed || res.writableEnded) {
        resolveStream();
        return;
      }
      const stream = createReadStream(realTarget);
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveStream();
      };
      stream.on('error', (err) => {
        console.error(`[static-ui] bundle file read error ${realTarget}: ${err.message}`);
        if (!res.writableEnded) res.end();
        done();
      });
      res.once('close', () => {
        if (!stream.destroyed) stream.destroy();
        done();
      });
      res.once('finish', done);
      stream.pipe(res);
    });
    return true;
  } catch (error) {
    if (isRetryableFsError(error)) {
      const failedSignature =
        error && typeof error === 'object' && 'failedSignature' in error
          ? (error as { failedSignature?: string }).failedSignature
          : undefined;
      const currentCached = manifestCache.get(uiDistDir);
      if (currentCached && (!failedSignature || currentCached.signature === failedSignature)) {
        manifestCache.delete(uiDistDir);
      }
      sendJson(res, 503, { error: 'UI bundle is rebuilding; retry shortly' }, headOnly, {
        'Retry-After': '2',
      });
      return true;
    }
    console.error(`[static-ui] bundle request failed: ${(error as Error).message}`);
    sendJson(res, 500, { error: 'Could not read UI bundle' }, headOnly);
    return true;
  }
}

/**
 * Baseline CSP for the gateway-served Command Center SPA.
 * Enforces clickjacking, plugin, base-URL, and form-action hardening without setting a
 * document-level `script-src` that would block client-generated `srcdoc` visual cards
 * (`packages/protocol/src/visual-card-document.ts`), which inherit parent CSP and execute
 * per-card inline scripts gated by their own cryptographic nonces.
 */
export const STATIC_UI_CSP =
  "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** A file's stats, or undefined when no regular file is there. */
function regularFile(path: string): Stats | undefined {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    return stats?.isFile() ? stats : undefined;
  } catch (error) {
    // A request can name a path that cannot be looked up, which is a missing file. Any other failure
    // is a fault of the host: this request still gets the missing-file answer, and the log says why.
    const code = errorCode(error);
    if (code !== 'ENAMETOOLONG' && code !== 'ELOOP') {
      console.error(`[static-ui] could not stat ${path}: ${(error as Error).message}`);
    }
    return undefined;
  }
}

/**
 * Serve a GET or HEAD request from the built UI bundle. Returns false (caller 404s) when no bundle
 * exists. With a bundle present, real files are served directly, a missing `/assets/*` file is a 404,
 * and any other path falls back to index.html so the SPA's client-side routes resolve.
 */
export function serveStaticUi(
  req: IncomingMessage,
  res: ServerResponse,
  options?: { uiDistDir?: string },
): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const uiDistDir = options?.uiDistDir ?? UI_DIST;
  const indexHtml = join(uiDistDir, 'index.html');
  const indexStats = regularFile(indexHtml);
  if (!indexStats) return false;

  let requestPath: string;
  try {
    requestPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    // Malformed percent-encoding is never a real asset — let the caller 404.
    return false;
  }
  if (requestPath.includes('\0')) return false;

  const candidate = normalize(join(uiDistDir, requestPath));
  // Reject path traversal: the resolved file must stay inside uiDistDir.
  const found = candidate.startsWith(uiDistDir + sep) ? regularFile(candidate) : undefined;
  const isAsset = candidate.startsWith(join(uiDistDir, 'assets') + sep);
  if (!found && (isAsset || /^\/assets(\/|$)/.test(requestPath))) {
    // Never the document: a proxy that caches `/assets/` for a year would keep it under a script's name.
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : 'Not found');
    return true;
  }
  const target = found ? candidate : indexHtml;

  // Vite fingerprints the filenames under assets/, so those never change. Everything else, such as
  // index.html and the service worker, must revalidate so the next load picks up a fresh build.
  sendUiFile(req, res, target, found ?? indexStats, {
    'Content-Type': mimeForPath(target),
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(target === indexHtml ? { 'Content-Security-Policy': STATIC_UI_CSP } : {}),
  }).catch((error: unknown) => {
    // A build that replaces the bundle can remove the file between its stat and its read.
    console.error(`[static-ui] could not serve ${target}: ${(error as Error).message}`);
    if (!res.headersSent) res.writeHead(503, { 'Cache-Control': 'no-store', 'Retry-After': '2' });
    res.end();
  });
  return true;
}
