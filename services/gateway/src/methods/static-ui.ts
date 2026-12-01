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
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, normalize, relative, resolve, sep } from 'node:path';

import { farmslotRoot } from '../core/index.js';

import { mimeForPath } from './filesystem/range-serving.js';

const UI_DIST = resolve(farmslotRoot(), 'apps', 'command-center', 'ui', 'dist');
const INDEX_HTML = join(UI_DIST, 'index.html');

export const UI_BUNDLE_MANIFEST_PATH = '/api/ui-bundle/manifest';
export const UI_BUNDLE_FILES_PREFIX = '/api/ui-bundle/files/';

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
}

const manifestCache = new Map<string, CachedManifest>();

function readGitCommitSha(repoRoot: string): string | null {
  try {
    let gitDir = join(repoRoot, '.git');
    if (!existsSync(gitDir)) return null;
    const stat = statSync(gitDir);
    if (stat.isFile()) {
      const pointer = readFileSync(gitDir, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match) return null;
      gitDir = resolve(repoRoot, match[1].trim());
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40,64}$/i.test(head)) return head.toLowerCase();
    const refMatch = /^ref:\s*(.+)$/i.exec(head);
    if (!refMatch) return null;
    const refName = refMatch[1].trim();
    const looseRef = join(gitDir, refName);
    if (existsSync(looseRef)) {
      const sha = readFileSync(looseRef, 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
    }
    const commonDirFile = join(gitDir, 'commondir');
    const commonGitDir = existsSync(commonDirFile)
      ? resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim())
      : gitDir;
    const commonLooseRef = join(commonGitDir, refName);
    if (existsSync(commonLooseRef)) {
      const sha = readFileSync(commonLooseRef, 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
    }
    const packedRefs = join(commonGitDir, 'packed-refs');
    if (existsSync(packedRefs)) {
      for (const line of readFileSync(packedRefs, 'utf8').split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refName && /^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
      }
    }
    return null;
  } catch {
    // Missing or unreadable git metadata is non-fatal for bundle serving.
    return null;
  }
}

function readBundleBuildInfo(uiDistDir: string): {
  commitSha: string | null;
  builtAt: string | null;
} {
  const buildInfoPath = join(uiDistDir, 'build-info.json');
  if (!existsSync(buildInfoPath)) return { commitSha: null, builtAt: null };
  try {
    const raw = JSON.parse(readFileSync(buildInfoPath, 'utf8')) as Record<string, unknown>;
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
    // Corrupt build-info.json falls back to filesystem metadata.
    return { commitSha: null, builtAt: null };
  }
}

function collectBundleFiles(realRoot: string): UiBundleFileEntry[] {
  const files: UiBundleFileEntry[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = readFileSync(fullPath);
      const sha256 = createHash('sha256').update(content).digest('hex');
      const relPath = relative(realRoot, fullPath).split(sep).join('/');
      files.push({ path: relPath, sha256, size: content.byteLength });
    }
  };
  walk(realRoot);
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

function bundleSignature(uiDistDir: string): string | null {
  const indexPath = join(uiDistDir, 'index.html');
  if (!existsSync(indexPath)) return null;
  try {
    const indexStat = statSync(indexPath);
    if (!indexStat.isFile()) return null;
    const assetsDir = join(uiDistDir, 'assets');
    const assetsStat = existsSync(assetsDir) ? statSync(assetsDir) : null;
    const buildInfoPath = join(uiDistDir, 'build-info.json');
    const buildInfoStat = existsSync(buildInfoPath) ? statSync(buildInfoPath) : null;
    return [
      indexStat.mtimeMs,
      indexStat.size,
      assetsStat?.mtimeMs ?? 0,
      buildInfoStat?.mtimeMs ?? 0,
    ].join(':');
  } catch {
    // Bundle disappeared mid-stat.
    return null;
  }
}

export function buildUiBundleManifest(
  uiDistDir: string = UI_DIST,
  repoRoot: string = farmslotRoot(),
): UiBundleManifest | null {
  const signature = bundleSignature(uiDistDir);
  if (!signature) return null;

  const cached = manifestCache.get(uiDistDir);
  if (cached && cached.signature === signature) return cached.manifest;

  const realRoot = realpathSync(uiDistDir);
  const indexStat = statSync(join(realRoot, 'index.html'));
  const files = collectBundleFiles(realRoot);
  if (!files.some((file) => file.path === 'index.html')) return null;

  const buildInfo = readBundleBuildInfo(realRoot);
  const manifest: UiBundleManifest = {
    hash: computeUiBundleHash(files),
    commitSha: buildInfo.commitSha ?? readGitCommitSha(repoRoot),
    builtAt: buildInfo.builtAt ?? indexStat.mtime.toISOString(),
    files,
  };
  manifestCache.set(uiDistDir, { signature, manifest });
  return manifest;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headOnly = false): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(headOnly ? undefined : body);
}

/**
 * Serve read-only UI bundle endpoints for Farmslot Desktop sync:
 * - GET /api/ui-bundle/manifest
 * - GET /api/ui-bundle/files/<relative-path>
 * Returns true if the request path matched a bundle route.
 */
export function serveUiBundleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  options?: { uiDistDir?: string; repoRoot?: string },
): boolean {
  const urlPath = (req.url ?? '').split('?')[0];
  if (urlPath !== UI_BUNDLE_MANIFEST_PATH && !urlPath.startsWith(UI_BUNDLE_FILES_PREFIX)) {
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

  if (urlPath === UI_BUNDLE_MANIFEST_PATH) {
    const manifest = buildUiBundleManifest(uiDistDir, repoRoot);
    if (!manifest) {
      sendJson(res, 404, { error: 'UI bundle not available' }, headOnly);
      return true;
    }
    sendJson(res, 200, manifest, headOnly);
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

  if (!existsSync(join(uiDistDir, 'index.html'))) {
    sendJson(res, 404, { error: 'UI bundle not available' }, headOnly);
    return true;
  }

  const realRoot = realpathSync(uiDistDir);
  const candidate = resolve(realRoot, relPath);
  if (!candidate.startsWith(realRoot + sep)) {
    sendJson(res, 403, { error: 'Forbidden path' }, headOnly);
    return true;
  }

  let linkStat;
  try {
    linkStat = lstatSync(candidate);
  } catch {
    sendJson(res, 404, { error: 'Bundle file not found' }, headOnly);
    return true;
  }
  if (linkStat.isSymbolicLink()) {
    sendJson(res, 403, { error: 'Symlinks are not served from UI bundle' }, headOnly);
    return true;
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    sendJson(res, 404, { error: 'Bundle file not found' }, headOnly);
    return true;
  }
  if (!realTarget.startsWith(realRoot + sep)) {
    sendJson(res, 403, { error: 'Forbidden path' }, headOnly);
    return true;
  }
  const targetStat = statSync(realTarget);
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
  if (headOnly) {
    res.end();
    return true;
  }
  const stream = createReadStream(realTarget);
  stream.on('error', (err) => {
    console.error(`[static-ui] bundle file read error ${realTarget}: ${err.message}`);
    res.end();
  });
  stream.pipe(res);
  return true;
}

/**
 * Serve a GET request from the built UI bundle. Returns false (caller 404s) when
 * no bundle exists. With a bundle present, real files are served directly and any
 * other path falls back to index.html so the SPA's client-side routes resolve.
 */
export function serveStaticUi(req: IncomingMessage, res: ServerResponse): boolean {
  if (!existsSync(INDEX_HTML)) return false;

  let requestPath: string;
  try {
    requestPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    // Malformed percent-encoding is never a real asset — let the caller 404.
    return false;
  }

  const candidate = normalize(join(UI_DIST, requestPath));
  // Reject path traversal: the resolved file must stay inside UI_DIST.
  const inside = candidate === UI_DIST || candidate.startsWith(UI_DIST + sep);
  const isFile = inside && existsSync(candidate) && statSync(candidate).isFile();
  const target = isFile ? candidate : INDEX_HTML;

  // Vite fingerprints asset filenames (immutable); index.html must revalidate so
  // a fresh build is picked up on the next load.
  res.writeHead(200, {
    'Content-Type': mimeForPath(target),
    'Cache-Control': target === INDEX_HTML ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  const stream = createReadStream(target);
  stream.on('error', (err) => {
    console.error(`[static-ui] read error ${target}: ${err.message}`);
    res.end();
  });
  stream.pipe(res);
  return true;
}
