import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import {
  type ChatArtifactKind,
  type ChatArtifactSourceKind,
  type CopilotArtifactsGetParams,
  type CopilotArtifactsGetResult,
  type CopilotArtifactsListParams,
  type CopilotArtifactsListResult,
  type CopilotArtifactsRegisterParams,
  type CopilotArtifactsRegisterResult,
  type InteractiveVisualCard,
  isSafeInteractiveArtifactPath,
  MAX_PERSISTED_CHAT_ARTIFACTS,
  MAX_STANDALONE_HTML_ARTIFACT_BYTES,
  MAX_VISUAL_HTML_BYTES,
  MAX_VISUAL_SUMMARY_CHARS,
  MAX_VISUAL_TITLE_CHARS,
  parseInteractiveCards,
  type PersistedChatArtifactRecord,
  type PersistedChatArtifactSummary,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { farmslotRoot } from '../projects/repo-root.js';
import {
  readRetainedRunTextBounded,
  retainedRunBundleRef,
} from '../run-completion/retained-artifacts.js';
import { getRunWithArchived } from '../runs/store.js';

import type { CopilotRuntimeStore } from './session-store.js';

const SAFE_ARTIFACT_ID_RE = /^[a-f0-9-]{36}$/i;
const SAFE_BLOB_NAME_RE = /^[a-f0-9-]{36,64}\.(?:json|html)$/i;
const SAFE_INDEX_TMP_FILE_RE = /^recent-artifacts\.json\.tmp\.\d+\.[a-f0-9-]{36}$/i;
const SAFE_BLOB_TMP_FILE_RE = /^[a-f0-9-]{36,64}\.(?:json|html)\.tmp\.\d+\.[a-f0-9-]{36}$/i;
const HTML_EXT_RE = /\.html$/i;
const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const SAFE_BUNDLE_DIGEST_RE = /^(?:sha256:)?[a-f0-9]{64}$/i;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
/**
 * Worst-case UTF-8 JSON envelope size for a max-size 128 KiB `InteractiveVisualCard` after 6x
 * `\uXXXX` escaping plus card metadata fields.
 */
const MAX_VISUAL_JSON_BLOB_BYTES = MAX_VISUAL_HTML_BYTES * 6 + 32_768;
/** Bounded cap for reading `recent-artifacts.json` (30 summaries easily fit well under 512 KiB). */
const MAX_INDEX_FILE_BYTES = 512 * 1024;

interface StoredArtifactIndexEntry {
  sourceKey: string;
  /** Content-addressed immutable filename inside `artifacts/` (`<sha256>.(json|html)`). */
  blobName?: string;
  summary: PersistedChatArtifactSummary;
}

interface PersistedRecentArtifactsDocument {
  schemaVersion: 1;
  entries: StoredArtifactIndexEntry[];
}

interface StoredVisualPayload {
  schemaVersion: 1;
  card: InteractiveVisualCard;
}

export interface RetainedRunHtmlLookup {
  runId: string;
  artifactPath: string;
  bundleDigest?: string;
}

export interface RetainedRunHtmlContent {
  html: string;
  bundleDigest?: string;
  title?: string;
}

export type RetainedRunHtmlReader = (
  lookup: RetainedRunHtmlLookup,
) => Promise<RetainedRunHtmlContent>;

export interface CopilotArtifactsStoreOptions {
  /** Base directory containing `recent-artifacts.json` and `artifacts/` blobs. */
  dir: string;
  /** Maximum number of persisted recent artifacts (defaults to 30). */
  maxItems?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
  /** Allowlisted filesystem roots for `copilot.artifacts.register({ filePath })`. */
  allowlistedRoots?: () => readonly string[];
  /** Optional base directory used to resolve relative `filePath` arguments. */
  checkoutDir?: () => string;
  /** Reader for retained run `.html` artifacts (injectable for hermetic unit tests). */
  readRetainedRunHtml?: RetainedRunHtmlReader;
}

export interface RecordVisualArtifactInput {
  sessionId?: string;
  entryKey?: number;
  cardIndex?: number;
  card: InteractiveVisualCard;
  at?: string;
}

export interface LinkRunHtmlReportInput {
  runId: string;
  reportPath: string;
  bundleDigest?: string;
  title?: string;
  summary?: string;
  html?: string;
  byteLength?: number;
  at?: string;
}

interface ResolvedRootPair {
  rawResolved: string;
  canonical: string;
}

interface AncestorIdentity {
  dirPath: string;
  dev: number;
  ino: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function clampSingleLine(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractHtmlTitle(html: string): string | undefined {
  const match = HTML_TITLE_RE.exec(html);
  if (!match?.[1]) return undefined;
  const decoded = match[1]
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const cleaned = clampSingleLine(decoded, MAX_VISUAL_TITLE_CHARS);
  return cleaned || undefined;
}

function normalizeBundleDigest(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!SAFE_BUNDLE_DIGEST_RE.test(trimmed)) return undefined;
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidKind(value: unknown): value is ChatArtifactKind {
  return value === 'visual' || value === 'html';
}

function isValidSourceKind(value: unknown): value is ChatArtifactSourceKind {
  return value === 'chat-visual' || value === 'run-report' || value === 'registered-html';
}

function isValidSummary(value: unknown): value is PersistedChatArtifactSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    SAFE_ARTIFACT_ID_RE.test(value.id) &&
    isValidKind(value.kind) &&
    typeof value.title === 'string' &&
    value.title.length > 0 &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.byteLength === 'number' &&
    Number.isFinite(value.byteLength) &&
    value.byteLength >= 0 &&
    isValidSourceKind(value.sourceKind) &&
    typeof value.httpPath === 'string' &&
    value.httpPath.startsWith('/api/copilot-artifact?id=')
  );
}

function isValidStoredVisualPayload(value: unknown): value is StoredVisualPayload {
  if (!isRecord(value) || value.schemaVersion !== 1) return false;
  if (!isRecord(value.card)) return false;
  const card = value.card;
  return (
    card.version === 1 &&
    card.kind === 'visual' &&
    typeof card.title === 'string' &&
    card.title.length > 0 &&
    typeof card.html === 'string' &&
    card.html.length > 0 &&
    typeof card.annotatable === 'boolean' &&
    (card.id === undefined || typeof card.id === 'string') &&
    (card.summary === undefined || typeof card.summary === 'string') &&
    (card.detail === undefined || typeof card.detail === 'string') &&
    (card.height === undefined || (typeof card.height === 'number' && Number.isFinite(card.height)))
  );
}

function buildArtifactHttpPath(id: string): string {
  return `/api/copilot-artifact?id=${encodeURIComponent(id)}`;
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof GatewayMethodError) return error.code;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/**
 * Convert unexpected filesystem or retained-store errors into sanitized `GatewayMethodError`
 * instances so raw host filesystem paths never leak to RPC or HTTP clients.
 */
function sanitizeStoreError(error: unknown, fallbackMessage: string): GatewayMethodError {
  if (error instanceof GatewayMethodError) return error;
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new GatewayMethodError('NOT_FOUND', fallbackMessage);
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
    return new GatewayMethodError('INVALID_PARAMS', fallbackMessage);
  }
  console.warn(
    `[copilot-artifacts] ${fallbackMessage}:`,
    error instanceof Error ? error.message : String(error),
  );
  return new GatewayMethodError('INTERNAL_ERROR', fallbackMessage);
}

async function assertRegularFileOrMissing(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Refusing to access symlinked artifact file');
    }
    if (!info.isFile()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact path is not a regular file');
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw sanitizeStoreError(error, 'Artifact file cannot be accessed');
  }
}

/**
 * Read at most `maxBytes` raw bytes from an already-open file handle without ever allocating an
 * unbounded buffer. Throws `GatewayMethodError('INVALID_PARAMS', ...)` as soon as a byte beyond
 * `maxBytes` is observed or if UTF-8 decoding expands past `maxBytes`.
 */
async function readHandleBoundedUtf8(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
  label: string,
): Promise<string> {
  const info = await handle.stat();
  if (!info.isFile()) {
    throw new GatewayMethodError('INVALID_PARAMS', `${label} is not a regular file`);
  }
  if (info.size > maxBytes) {
    throw new GatewayMethodError('INVALID_PARAMS', `${label} exceeds ${maxBytes}-byte limit`);
  }
  const chunkSize = Math.min(65_536, maxBytes + 1);
  const chunks: Buffer[] = [];
  let totalRead = 0;
  while (totalRead <= maxBytes) {
    const remaining = maxBytes + 1 - totalRead;
    const toRead = Math.min(chunkSize, remaining);
    const chunk = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(chunk, 0, toRead, null);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
    if (totalRead > maxBytes) {
      throw new GatewayMethodError('INVALID_PARAMS', `${label} exceeds ${maxBytes}-byte limit`);
    }
    chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
  }
  const decoded = Buffer.concat(chunks, totalRead).toString('utf8');
  if (Buffer.byteLength(decoded, 'utf8') > maxBytes) {
    throw new GatewayMethodError('INVALID_PARAMS', `${label} exceeds ${maxBytes}-byte limit`);
  }
  return decoded;
}

async function readRegularFileUtf8NoFollow(
  filePath: string,
  maxBytes: number,
  label = 'Artifact',
): Promise<string | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new GatewayMethodError('INVALID_PARAMS', 'Refusing to read symlinked artifact file');
    }
    throw sanitizeStoreError(error, `${label} could not be read`);
  }
  try {
    return await readHandleBoundedUtf8(handle, maxBytes, label);
  } catch (error) {
    throw sanitizeStoreError(error, `${label} could not be read`);
  } finally {
    await handle.close();
  }
}

async function atomicWriteFile0600(
  dir: string,
  targetPath: string,
  content: string,
): Promise<void> {
  await assertRegularFileOrMissing(targetPath);
  const temporaryPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  let file;
  try {
    file = await open(temporaryPath, 'wx', 0o600);
  } catch (error) {
    throw sanitizeStoreError(error, 'Artifact store could not write file');
  }
  try {
    await file.writeFile(content, 'utf8');
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(temporaryPath).catch(() => undefined);
    throw sanitizeStoreError(error, 'Artifact store could not write file');
  }
  await file.close();
  try {
    await assertRegularFileOrMissing(targetPath);
    await rename(temporaryPath, targetPath);
    await chmod(targetPath, 0o600);
    const directory = await open(dir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw sanitizeStoreError(error, 'Artifact store could not commit file');
  }
}

function isRetainedNotFoundError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'NOT_FOUND' || code === 'RUN_ARTIFACTS_NOT_RETAINED' || code === 'ENOENT') {
    return true;
  }
  // `packages/run-bundle/src/retained.ts` throws plain Error instances (without `.code`) when a
  // requested entry is absent from the manifest or pruned/missing from disk.
  if (error instanceof Error) {
    return (
      error.message.startsWith('Artifact was not retained:') ||
      error.message.startsWith('Artifact not retained (') ||
      error.message.startsWith('Retained artifact is missing, pruned or changed:')
    );
  }
  return false;
}

/**
 * O(1) bounded retained run `.html` reader: checks entry metadata size via `resolveEntry` before
 * reading/hashing, never scans the full manifest, and never leaks raw host paths in errors.
 */
async function defaultReadRetainedRunHtml(
  lookup: RetainedRunHtmlLookup,
): Promise<RetainedRunHtmlContent> {
  const run = await getRunWithArchived(lookup.runId);
  if (!run) {
    throw new GatewayMethodError('NOT_FOUND', 'Run not found');
  }
  let ref;
  try {
    ref = retainedRunBundleRef(run, undefined, lookup.bundleDigest);
  } catch (error) {
    if (errorCode(error) === 'RUN_ARTIFACTS_OFFLINE') {
      throw new GatewayMethodError(
        'RUN_ARTIFACTS_OFFLINE',
        'Retained run artifact bundle is currently offline',
      );
    }
    if (isRetainedNotFoundError(error)) {
      throw new GatewayMethodError('NOT_FOUND', 'Run has no retained artifact bundle');
    }
    throw sanitizeStoreError(error, 'Run artifact bundle could not be resolved');
  }
  let html: string;
  try {
    html = await readRetainedRunTextBounded(
      run,
      lookup.artifactPath,
      MAX_STANDALONE_HTML_ARTIFACT_BYTES,
      ref,
    );
  } catch (error) {
    if (errorCode(error) === 'RUN_ARTIFACTS_OFFLINE') {
      throw new GatewayMethodError(
        'RUN_ARTIFACTS_OFFLINE',
        'Retained run artifact bundle is currently offline',
      );
    }
    if (error instanceof GatewayMethodError) throw error;
    if (isRetainedNotFoundError(error)) {
      throw new GatewayMethodError('NOT_FOUND', 'Retained HTML artifact not found');
    }
    throw sanitizeStoreError(error, 'Retained HTML artifact could not be read');
  }
  return {
    html,
    bundleDigest: ref.bundleDigest,
    title: run.ticketOrPr ? `${run.ticketOrPr} · ${path.basename(lookup.artifactPath)}` : undefined,
  };
}

function defaultAllowlistedRoots(storeDir: string, checkoutDir?: () => string): string[] {
  const roots: string[] = [storeDir, farmslotRoot(), currentFarmPaths('gateway').home];
  const checkout = checkoutDir?.();
  if (checkout) roots.push(checkout);
  const envRoots = process.env.FARMSLOT_ARTIFACT_ALLOWED_ROOTS;
  if (envRoots) {
    for (const segment of envRoots.split(path.delimiter)) {
      const trimmed = segment.trim();
      if (trimmed) roots.push(trimmed);
    }
  }
  return roots;
}

async function resolveRootPairs(roots: readonly string[]): Promise<ResolvedRootPair[]> {
  const resolved: ResolvedRootPair[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const rawResolved = path.resolve(root);
    try {
      const canonical = await realpath(rawResolved);
      const key = `${rawResolved}\0${canonical}`;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push({ rawResolved, canonical });
      }
    } catch (error) {
      // Skip roots that do not exist yet on this machine; sanitize all other FS errors.
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw sanitizeStoreError(error, 'Allowlisted artifact roots could not be resolved');
    }
  }
  return resolved;
}

function isStrictlyInsideRoot(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(normalizedRoot);
}

/**
 * Walk every path segment under an allowlisted root using `lstat` (recording ancestor `(dev, ino)`
 * identities and rejecting both leaf and ancestor symlinks), open the verified path with
 * `O_NOFOLLOW`, assert `fstat` `(dev, ino)` matches the walked leaf, re-verify every ancestor's
 * `(dev, ino)` + `realpath` after `open`, and read bounded UTF-8 without exposing raw host paths
 * in errors.
 *
 * Confinement boundary: Node.js `node:fs` does not expose POSIX `openat(dirfd, name, O_NOFOLLOW)`,
 * so we combine pre-open ancestor `(dev, ino)` verification, `O_NOFOLLOW` leaf open, `fstat`
 * `(dev, ino)` matching, post-open ancestor `(dev, ino)` + `realpath` verification, and (on Linux)
 * `/proc/self/fd/<fd>` canonical path verification.
 */
async function readConfinedHtmlFile(
  candidatePath: string,
  rootPairs: readonly ResolvedRootPair[],
  maxBytes: number,
): Promise<{ html: string; canonicalPath: string }> {
  let matchedRoot: ResolvedRootPair | undefined;
  let relativePath: string | undefined;
  for (const pair of rootPairs) {
    if (isStrictlyInsideRoot(candidatePath, pair.canonical)) {
      matchedRoot = pair;
      relativePath = path.relative(pair.canonical, candidatePath);
      break;
    }
    if (isStrictlyInsideRoot(candidatePath, pair.rawResolved)) {
      matchedRoot = pair;
      relativePath = path.relative(pair.rawResolved, candidatePath);
      break;
    }
  }
  if (!matchedRoot || !relativePath) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Artifact path is outside allowlisted directories',
    );
  }
  const segments = relativePath.split(path.sep).filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Artifact path is outside allowlisted directories',
    );
  }

  const ancestors: AncestorIdentity[] = [];
  let rootStat;
  try {
    rootStat = await lstat(matchedRoot.canonical);
  } catch (error) {
    throw sanitizeStoreError(error, 'Allowlisted artifact root cannot be accessed');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Artifact path is outside allowlisted directories',
    );
  }
  ancestors.push({ dirPath: matchedRoot.canonical, dev: rootStat.dev, ino: rootStat.ino });

  let current = matchedRoot.canonical;
  let leafInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx]!;
    const isLeaf = idx === segments.length - 1;
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new GatewayMethodError('NOT_FOUND', 'HTML artifact file not found');
      }
      throw sanitizeStoreError(error, 'HTML artifact file could not be inspected');
    }
    if (info.isSymbolicLink()) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        isLeaf
          ? 'Refusing to register symlinked HTML artifact'
          : 'Refusing to traverse symlinked artifact directory',
      );
    }
    if (isLeaf) {
      if (!info.isFile()) {
        throw new GatewayMethodError(
          'INVALID_PARAMS',
          'Artifact path must be a regular .html file',
        );
      }
      leafInfo = info;
    } else {
      if (!info.isDirectory()) {
        throw new GatewayMethodError('NOT_FOUND', 'HTML artifact file not found');
      }
      ancestors.push({ dirPath: current, dev: info.dev, ino: info.ino });
    }
  }

  if (!leafInfo || !HTML_EXT_RE.test(current)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Only .html files may be registered');
  }

  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(current, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new GatewayMethodError('NOT_FOUND', 'HTML artifact file not found');
    }
    if (code === 'ELOOP') {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Refusing to register symlinked HTML artifact',
      );
    }
    throw sanitizeStoreError(error, 'HTML artifact file could not be opened');
  }

  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact path must be a regular .html file');
    }
    if (fdInfo.dev !== leafInfo.dev || fdInfo.ino !== leafInfo.ino) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Artifact file changed while validating confinement',
      );
    }
    // Re-verify every ancestor directory identity after open() to block ancestor-swap TOCTOU.
    for (const ancestor of ancestors) {
      const check = await lstat(ancestor.dirPath);
      if (
        check.isSymbolicLink() ||
        !check.isDirectory() ||
        check.dev !== ancestor.dev ||
        check.ino !== ancestor.ino
      ) {
        throw new GatewayMethodError(
          'INVALID_PARAMS',
          'Artifact directory changed while validating confinement',
        );
      }
    }
    const verifiedCanonical = await realpath(current);
    if (
      verifiedCanonical !== current ||
      !isStrictlyInsideRoot(verifiedCanonical, matchedRoot.canonical) ||
      !HTML_EXT_RE.test(verifiedCanonical)
    ) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Artifact path is outside allowlisted directories',
      );
    }
    if (process.platform === 'linux') {
      try {
        const fdCanonical = await realpath(`/proc/self/fd/${handle.fd}`);
        if (fdCanonical !== verifiedCanonical) {
          throw new GatewayMethodError(
            'INVALID_PARAMS',
            'Artifact path changed while validating confinement',
          );
        }
      } catch (error) {
        if (error instanceof GatewayMethodError) throw error;
        // Skip `/proc/self/fd` verification only when procfs is absent in restricted containers.
        if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTDIR') throw error;
      }
    }
    const html = await readHandleBoundedUtf8(handle, maxBytes, 'HTML artifact');
    return { html, canonicalPath: verifiedCanonical };
  } catch (error) {
    throw sanitizeStoreError(error, 'HTML artifact file could not be read');
  } finally {
    await handle.close();
  }
}

function validateOptionalStringParam(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new GatewayMethodError('INVALID_PARAMS', `${name} must be a string`);
  }
  return value;
}

function parseTimestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Insert an entry in descending `updatedAt` order so historical replay entries slot cleanly behind
 * newer HTML/run reports while normal live arrivals land at index 0.
 */
function insertChronologicallyDescending(
  entries: StoredArtifactIndexEntry[],
  entry: StoredArtifactIndexEntry,
): void {
  const targetMs = parseTimestampMs(entry.summary.updatedAt);
  if (!Number.isFinite(targetMs)) {
    entries.unshift(entry);
    return;
  }
  const insertIdx = entries.findIndex((existing) => {
    const existingMs = parseTimestampMs(existing.summary.updatedAt);
    return !Number.isFinite(existingMs) || targetMs >= existingMs;
  });
  if (insertIdx === -1) {
    entries.push(entry);
  } else {
    entries.splice(insertIdx, 0, entry);
  }
}

/**
 * Atomic, capped durable index of recent visual diagrams and standalone `.html` viewer artifacts.
 * Persists at `<copilotRuntimeDir>/recent-artifacts.json` (`0600`) with content-addressed immutable
 * payload blobs in `<copilotRuntimeDir>/artifacts/` so items survive gateway restarts and Co-Pilot
 * auto-rollovers without mutating live blobs before index commit.
 */
export class CopilotArtifactsStore {
  readonly dir: string;
  readonly indexPath: string;
  readonly blobsDir: string;
  readonly maxItems: number;
  private readonly now: () => Date;
  private readonly allowlistedRoots: () => readonly string[];
  private readonly checkoutDir?: () => string;
  private readonly readRetainedRunHtml: RetainedRunHtmlReader;
  private entries: StoredArtifactIndexEntry[] | null = null;
  private sweptOrphans = false;
  private skipSweepAfterCorruptRecovery = false;
  private serialQueue: Promise<void> = Promise.resolve();

  constructor(options: CopilotArtifactsStoreOptions) {
    this.dir = options.dir;
    this.indexPath = path.join(this.dir, 'recent-artifacts.json');
    this.blobsDir = path.join(this.dir, 'artifacts');
    this.maxItems = Math.max(1, options.maxItems ?? MAX_PERSISTED_CHAT_ARTIFACTS);
    this.now = options.now ?? (() => new Date());
    this.checkoutDir = options.checkoutDir;
    this.allowlistedRoots =
      options.allowlistedRoots ?? (() => defaultAllowlistedRoots(this.dir, options.checkoutDir));
    this.readRetainedRunHtml = options.readRetainedRunHtml ?? defaultReadRetainedRunHtml;
  }

  static forRuntimeStore(
    store: CopilotRuntimeStore,
    options: Omit<CopilotArtifactsStoreOptions, 'dir'> = {},
  ): CopilotArtifactsStore {
    return new CopilotArtifactsStore({ ...options, dir: store.dir });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.serialQueue.then(task, task);
    this.serialQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureDirs(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
      await mkdir(this.blobsDir, { recursive: true, mode: 0o700 });
      await chmod(this.blobsDir, 0o700);
    } catch (error) {
      throw sanitizeStoreError(error, 'Artifact store directory could not be prepared');
    }
  }

  private blobNameForEntry(entry: StoredArtifactIndexEntry): string {
    if (entry.blobName && SAFE_BLOB_NAME_RE.test(entry.blobName)) {
      return entry.blobName;
    }
    return `${entry.summary.id}.${entry.summary.kind === 'visual' ? 'json' : 'html'}`;
  }

  private blobPathByName(blobName: string): string {
    if (!SAFE_BLOB_NAME_RE.test(blobName)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid artifact blob name');
    }
    return path.join(this.blobsDir, blobName);
  }

  private async sweepAbandonedIndexTempFiles(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      // Strictly scope root-dir temp sweep to `recent-artifacts.json.tmp.*` so sibling runtime
      // temp files (`session.json.tmp.*`, `HANDOVER.md.tmp.*`, etc.) are never touched.
      if (!SAFE_INDEX_TMP_FILE_RE.test(name)) continue;
      try {
        await unlink(path.join(this.dir, name));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }
    }
  }

  private async sweepOrphanBlobsUnlocked(
    entries: readonly StoredArtifactIndexEntry[],
  ): Promise<void> {
    if (this.sweptOrphans) return;
    await this.sweepAbandonedIndexTempFiles();
    const referenced = new Set<string>();
    for (const entry of entries) {
      if (entry.summary.sourceKind !== 'run-report') {
        referenced.add(this.blobNameForEntry(entry));
      }
    }
    let names: string[];
    try {
      names = await readdir(this.blobsDir);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        this.sweptOrphans = true;
        return;
      }
      throw error;
    }
    for (const name of names) {
      if (
        SAFE_BLOB_TMP_FILE_RE.test(name) ||
        (SAFE_BLOB_NAME_RE.test(name) && !referenced.has(name))
      ) {
        try {
          await unlink(path.join(this.blobsDir, name));
        } catch (error) {
          if (errorCode(error) === 'ENOENT') continue;
          throw error;
        }
      }
    }
    // Only mark sweep complete after readdir + cleanup succeeded.
    this.sweptOrphans = true;
  }

  private async loadEntriesUnlocked(): Promise<StoredArtifactIndexEntry[]> {
    if (this.entries !== null) {
      if (!this.sweptOrphans && !this.skipSweepAfterCorruptRecovery) {
        await this.sweepOrphanBlobsUnlocked(this.entries);
      }
      return this.entries;
    }
    let raw: string | null;
    try {
      raw = await readRegularFileUtf8NoFollow(
        this.indexPath,
        MAX_INDEX_FILE_BYTES,
        'Artifact index',
      );
    } catch (error) {
      if (error instanceof GatewayMethodError) {
        // Recover from an oversized/unreadable index file so Co-Pilot startup and listing stay
        // usable; skip sweeping blobs so the quarantined `.corrupt.*` index remains recoverable.
        console.warn(
          '[copilot-artifacts] Recovering from unreadable recent-artifacts index:',
          error.message,
        );
        await this.quarantineCorruptIndex();
        this.skipSweepAfterCorruptRecovery = true;
        this.entries = [];
        return this.entries;
      }
      throw error;
    }
    if (raw === null) {
      this.entries = [];
      await this.sweepOrphanBlobsUnlocked(this.entries);
      return this.entries;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // Recover from a corrupt JSON index rather than permanently bricking Co-Pilot startup, while
      // leaving existing blobs intact so the quarantined `.corrupt.*` index remains recoverable.
      console.warn(
        '[copilot-artifacts] Recovering from corrupt recent-artifacts.json:',
        error instanceof Error ? error.message : String(error),
      );
      await this.quarantineCorruptIndex();
      this.skipSweepAfterCorruptRecovery = true;
      this.entries = [];
      return this.entries;
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
      console.warn('[copilot-artifacts] Recovering from unsupported recent-artifacts.json schema');
      await this.quarantineCorruptIndex();
      this.skipSweepAfterCorruptRecovery = true;
      this.entries = [];
      return this.entries;
    }
    const valid: StoredArtifactIndexEntry[] = [];
    for (const item of parsed.entries) {
      if (
        isRecord(item) &&
        typeof item.sourceKey === 'string' &&
        item.sourceKey.length > 0 &&
        isValidSummary(item.summary)
      ) {
        const blobName =
          typeof item.blobName === 'string' && SAFE_BLOB_NAME_RE.test(item.blobName)
            ? item.blobName
            : undefined;
        valid.push({
          sourceKey: item.sourceKey,
          ...(blobName ? { blobName } : {}),
          summary: { ...item.summary, httpPath: buildArtifactHttpPath(item.summary.id) },
        });
      }
    }
    this.entries = valid.slice(0, this.maxItems);
    await this.sweepOrphanBlobsUnlocked(this.entries);
    return this.entries;
  }

  private async quarantineCorruptIndex(): Promise<void> {
    const quarantinePath = `${this.indexPath}.corrupt.${this.now().getTime()}`;
    try {
      await rename(this.indexPath, quarantinePath);
    } catch (error) {
      // ENOENT means the corrupt index was already removed/moved; log any other quarantine failure.
      if (errorCode(error) !== 'ENOENT') {
        console.warn(
          '[copilot-artifacts] Could not quarantine corrupt recent-artifacts.json:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private async saveEntriesUnlocked(entries: StoredArtifactIndexEntry[]): Promise<void> {
    await this.ensureDirs();
    const doc: PersistedRecentArtifactsDocument = {
      schemaVersion: 1,
      entries,
    };
    await atomicWriteFile0600(this.dir, this.indexPath, `${JSON.stringify(doc, null, 2)}\n`);
    this.entries = entries;
  }

  private async removeUnreferencedBlobsUnlocked(
    candidates: readonly (string | undefined)[],
    liveEntries: readonly StoredArtifactIndexEntry[],
  ): Promise<void> {
    const liveBlobs = new Set<string>();
    for (const entry of liveEntries) {
      if (entry.summary.sourceKind !== 'run-report') {
        liveBlobs.add(this.blobNameForEntry(entry));
      }
    }
    const seen = new Set<string>();
    for (const blobName of candidates) {
      if (!blobName || seen.has(blobName) || liveBlobs.has(blobName)) continue;
      seen.add(blobName);
      if (!SAFE_BLOB_NAME_RE.test(blobName)) continue;
      try {
        await unlink(this.blobPathByName(blobName));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }
    }
  }

  async list(params: CopilotArtifactsListParams = {}): Promise<CopilotArtifactsListResult> {
    if (params !== undefined && !isRecord(params)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'List parameters must be an object');
    }
    if (params.kind !== undefined && !isValidKind(params.kind)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'kind must be "visual" or "html"');
    }
    if (
      params.limit !== undefined &&
      (typeof params.limit !== 'number' || !Number.isFinite(params.limit) || params.limit <= 0)
    ) {
      throw new GatewayMethodError('INVALID_PARAMS', 'limit must be a positive number');
    }
    const kindFilter = params.kind;
    const requestedLimit =
      typeof params.limit === 'number'
        ? Math.min(Math.floor(params.limit), this.maxItems)
        : this.maxItems;
    return this.enqueue(async () => {
      const entries = await this.loadEntriesUnlocked();
      const filtered = kindFilter
        ? entries.filter((entry) => entry.summary.kind === kindFilter)
        : entries;
      return {
        artifacts: filtered.slice(0, requestedLimit).map((entry) => ({ ...entry.summary })),
        maxItems: this.maxItems,
      };
    });
  }

  async get(params: CopilotArtifactsGetParams): Promise<CopilotArtifactsGetResult> {
    if (!isRecord(params) || typeof params.id !== 'string') {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact id must be a valid opaque UUID');
    }
    const id = params.id.trim();
    if (!SAFE_ARTIFACT_ID_RE.test(id)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact id must be a valid opaque UUID');
    }
    const found = await this.enqueue(async () => {
      const entries = await this.loadEntriesUnlocked();
      const match = entries.find((entry) => entry.summary.id === id);
      if (!match) return null;
      return {
        summary: { ...match.summary },
        blobName:
          match.summary.sourceKind === 'run-report' ? undefined : this.blobNameForEntry(match),
      };
    });
    if (!found) {
      throw new GatewayMethodError('NOT_FOUND', `Artifact not found: ${id}`);
    }
    const { summary, blobName } = found;

    if (summary.sourceKind === 'run-report') {
      if (!summary.runId || !summary.reportPath) {
        throw new GatewayMethodError('NOT_FOUND', `Run report reference incomplete for ${id}`);
      }
      const loaded = await this.readRetainedRunHtml({
        runId: summary.runId,
        artifactPath: summary.reportPath,
        ...(summary.bundleDigest ? { bundleDigest: summary.bundleDigest } : {}),
      });
      const artifact: PersistedChatArtifactRecord = {
        ...summary,
        byteLength: Buffer.byteLength(loaded.html, 'utf8'),
        html: loaded.html,
      };
      return { artifact };
    }

    if (summary.kind === 'visual') {
      const raw = await readRegularFileUtf8NoFollow(
        this.blobPathByName(blobName!),
        MAX_VISUAL_JSON_BLOB_BYTES,
        'Visual artifact',
      );
      if (raw === null) {
        throw new GatewayMethodError('NOT_FOUND', `Visual artifact payload missing: ${id}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Corrupt stored blob should surface cleanly as NOT_FOUND instead of leaking parser internals.
        throw new GatewayMethodError('NOT_FOUND', `Visual artifact payload corrupt: ${id}`);
      }
      if (!isValidStoredVisualPayload(parsed)) {
        throw new GatewayMethodError('NOT_FOUND', `Visual artifact payload invalid: ${id}`);
      }
      const artifact: PersistedChatArtifactRecord = {
        ...summary,
        html: parsed.card.html,
        card: parsed.card,
      };
      return { artifact };
    }

    const html = await readRegularFileUtf8NoFollow(
      this.blobPathByName(blobName!),
      MAX_STANDALONE_HTML_ARTIFACT_BYTES,
      'HTML artifact',
    );
    if (html === null) {
      throw new GatewayMethodError('NOT_FOUND', `HTML artifact payload missing: ${id}`);
    }
    return {
      artifact: {
        ...summary,
        html,
      },
    };
  }

  /** Upsert a validated `visual` interactive card emitted by an assistant turn. */
  async recordVisualCard(
    input: RecordVisualArtifactInput,
  ): Promise<{ artifact: PersistedChatArtifactSummary; created: boolean }> {
    const htmlBytes = Buffer.byteLength(input.card.html, 'utf8');
    if (htmlBytes <= 0 || htmlBytes > MAX_VISUAL_HTML_BYTES) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Visual artifact HTML exceeds ${MAX_VISUAL_HTML_BYTES}-byte limit`,
      );
    }
    const contentHash = sha256Hex(`${input.card.title}\0${input.card.html}`).slice(0, 16);
    const sourceKey = [
      'chat-visual',
      input.sessionId ?? 'unknown',
      input.entryKey ?? 'na',
      input.cardIndex ?? 0,
      input.card.id ?? contentHash,
    ].join(':');
    const timestamp = input.at ?? this.now().toISOString();
    const payload: StoredVisualPayload = {
      schemaVersion: 1,
      card: input.card,
    };
    const serializedPayload = `${JSON.stringify(payload)}\n`;
    const blobName = `${sha256Hex(serializedPayload)}.json`;
    const title = clampSingleLine(input.card.title, MAX_VISUAL_TITLE_CHARS);
    const rawSummary = input.card.summary ?? input.card.detail;
    const summaryText = rawSummary
      ? clampSingleLine(rawSummary, MAX_VISUAL_SUMMARY_CHARS)
      : undefined;

    return this.enqueue(async () => {
      await this.ensureDirs();
      const entries = [...(await this.loadEntriesUnlocked())];
      const existingIdx = entries.findIndex((entry) => entry.sourceKey === sourceKey);
      const existing = existingIdx >= 0 ? entries[existingIdx]! : undefined;
      // Idempotent replay: unchanged entries keep their original position so startup replay never
      // re-promotes old visuals ahead of newer HTML reports or triggers spurious evictions.
      if (
        existing &&
        this.blobNameForEntry(existing) === blobName &&
        existing.summary.title === title &&
        existing.summary.summary === summaryText &&
        existing.summary.height === input.card.height &&
        existing.summary.annotatable === input.card.annotatable
      ) {
        return { artifact: { ...existing.summary }, created: false };
      }
      const id = existing?.summary.id ?? randomUUID();
      const summary: PersistedChatArtifactSummary = {
        id,
        kind: 'visual',
        title,
        ...(summaryText ? { summary: summaryText } : {}),
        createdAt: existing?.summary.createdAt ?? timestamp,
        updatedAt: timestamp,
        byteLength: htmlBytes,
        sourceKind: 'chat-visual',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.entryKey !== undefined ? { entryKey: input.entryKey } : {}),
        ...(input.cardIndex !== undefined ? { cardIndex: input.cardIndex } : {}),
        ...(input.card.id ? { cardId: input.card.id } : {}),
        annotatable: input.card.annotatable,
        ...(input.card.height !== undefined ? { height: input.card.height } : {}),
        httpPath: buildArtifactHttpPath(id),
      };
      // If the index is already at capacity and a replayed historical visual is older than the
      // oldest retained entry, skip it rather than evicting newer HTML/run reports.
      if (!existing && entries.length >= this.maxItems) {
        const incomingMs = parseTimestampMs(timestamp);
        const oldestMs = parseTimestampMs(entries[this.maxItems - 1]!.summary.updatedAt);
        if (Number.isFinite(incomingMs) && Number.isFinite(oldestMs) && incomingMs < oldestMs) {
          return { artifact: { ...summary }, created: false };
        }
      }
      // Write immutable content-addressed blob before atomically committing the updated index.
      await atomicWriteFile0600(this.blobsDir, this.blobPathByName(blobName), serializedPayload);
      const staleBlobs: (string | undefined)[] = [];
      if (existing) {
        const previousBlob = this.blobNameForEntry(existing);
        if (previousBlob !== blobName) staleBlobs.push(previousBlob);
        entries.splice(existingIdx, 1);
      }
      insertChronologicallyDescending(entries, { sourceKey, blobName, summary });
      const evicted = entries.splice(this.maxItems);
      for (const dropped of evicted) {
        if (dropped.summary.sourceKind !== 'run-report') {
          staleBlobs.push(this.blobNameForEntry(dropped));
        }
      }
      await this.saveEntriesUnlocked(entries);
      await this.removeUnreferencedBlobsUnlocked(staleBlobs, entries);
      return { artifact: { ...summary }, created: existing === undefined };
    });
  }

  /** Parse an assistant turn's text and persist every valid `visual` `farmslot-card` it contains. */
  async indexVisualCardsFromAssistantText(input: {
    sessionId?: string;
    entryKey?: number;
    text: string;
    at?: string;
  }): Promise<PersistedChatArtifactSummary[]> {
    if (!input.text || !input.text.includes('farmslot-card')) return [];
    const segments = parseInteractiveCards(input.text);
    const recorded: PersistedChatArtifactSummary[] = [];
    for (const segment of segments) {
      if (segment.type !== 'card' || segment.card.kind !== 'visual') continue;
      const result = await this.recordVisualCard({
        sessionId: input.sessionId,
        entryKey: input.entryKey,
        cardIndex: segment.index,
        card: segment.card,
        at: input.at,
      });
      recorded.push(result.artifact);
    }
    return recorded;
  }

  /** Auto-link a completed run's retained `.html` report (`report.html` / `qa-report.html`) into the index. */
  async linkRunHtmlReport(
    input: LinkRunHtmlReportInput,
  ): Promise<CopilotArtifactsRegisterResult | null> {
    if (!SAFE_RUN_ID_RE.test(input.runId)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid runId');
    }
    if (!isSafeInteractiveArtifactPath(input.reportPath) || !HTML_EXT_RE.test(input.reportPath)) {
      return null;
    }
    const bundleDigest = normalizeBundleDigest(input.bundleDigest);
    let html = input.html;
    let resolvedDigest = bundleDigest;
    let derivedTitle = input.title;
    if (html === undefined) {
      const loaded = await this.readRetainedRunHtml({
        runId: input.runId,
        artifactPath: input.reportPath,
        ...(bundleDigest ? { bundleDigest } : {}),
      });
      html = loaded.html;
      resolvedDigest = resolvedDigest ?? loaded.bundleDigest;
      derivedTitle = derivedTitle ?? loaded.title;
    }
    const byteLength = input.byteLength ?? Buffer.byteLength(html, 'utf8');
    if (byteLength <= 0 || byteLength > MAX_STANDALONE_HTML_ARTIFACT_BYTES) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `HTML artifact exceeds ${MAX_STANDALONE_HTML_ARTIFACT_BYTES}-byte limit`,
      );
    }
    const title = clampSingleLine(
      derivedTitle ||
        extractHtmlTitle(html) ||
        `${input.runId} · ${path.basename(input.reportPath)}`,
      MAX_VISUAL_TITLE_CHARS,
    );
    const summaryText = input.summary
      ? clampSingleLine(input.summary, MAX_VISUAL_SUMMARY_CHARS)
      : `Run ${input.runId} · ${path.basename(input.reportPath)}`;
    const sourceKey = `run-report:${input.runId}:${input.reportPath}`;
    const timestamp = input.at ?? this.now().toISOString();

    return this.enqueue(async () => {
      const entries = [...(await this.loadEntriesUnlocked())];
      const existingIdx = entries.findIndex((entry) => entry.sourceKey === sourceKey);
      const existing = existingIdx >= 0 ? entries[existingIdx]! : undefined;
      const id = existing?.summary.id ?? randomUUID();
      const summary: PersistedChatArtifactSummary = {
        id,
        kind: 'html',
        title,
        summary: summaryText,
        createdAt: existing?.summary.createdAt ?? timestamp,
        updatedAt: timestamp,
        byteLength,
        sourceKind: 'run-report',
        runId: input.runId,
        reportPath: input.reportPath,
        ...(resolvedDigest ? { bundleDigest: resolvedDigest } : {}),
        httpPath: buildArtifactHttpPath(id),
      };
      if (existingIdx >= 0) entries.splice(existingIdx, 1);
      entries.unshift({ sourceKey, summary });
      const evicted = entries.splice(this.maxItems);
      const staleBlobs = evicted
        .filter((dropped) => dropped.summary.sourceKind !== 'run-report')
        .map((dropped) => this.blobNameForEntry(dropped));
      await this.saveEntriesUnlocked(entries);
      await this.removeUnreferencedBlobsUnlocked(staleBlobs, entries);
      return { artifact: { ...summary }, created: existing === undefined };
    });
  }

  /**
   * Register either a retained run `.html` artifact (`runId` + `artifactPath`) or a strictly
   * confined local `.html` file (`filePath`). Rejects non-`.html` paths, leaf and ancestor
   * symlinks, escapes outside allowlisted roots, and files exceeding 2 MiB UTF-8.
   */
  async register(params: CopilotArtifactsRegisterParams): Promise<CopilotArtifactsRegisterResult> {
    if (!isRecord(params)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Register parameters are required');
    }
    const rawFilePath = validateOptionalStringParam(params.filePath, 'filePath');
    const rawRunId = validateOptionalStringParam(params.runId, 'runId');
    const rawArtifactPath = validateOptionalStringParam(params.artifactPath, 'artifactPath');
    const rawBundleDigest = validateOptionalStringParam(params.bundleDigest, 'bundleDigest');
    const rawTitle = validateOptionalStringParam(params.title, 'title');
    const rawSummary = validateOptionalStringParam(params.summary, 'summary');

    const hasRunRef = Boolean(rawRunId || rawArtifactPath);
    const hasFilePath = Boolean(rawFilePath && rawFilePath.trim().length > 0);
    if (hasRunRef && hasFilePath) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Specify either filePath or runId + artifactPath, not both',
      );
    }
    if (!hasRunRef && !hasFilePath) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Either filePath or runId + artifactPath is required',
      );
    }

    if (hasRunRef) {
      const runId = rawRunId?.trim() ?? '';
      const artifactPath = rawArtifactPath?.trim() ?? '';
      if (!SAFE_RUN_ID_RE.test(runId)) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Invalid runId');
      }
      if (!isSafeInteractiveArtifactPath(artifactPath) || !HTML_EXT_RE.test(artifactPath)) {
        throw new GatewayMethodError(
          'INVALID_PARAMS',
          'Retained artifactPath must be a safe relative .html path',
        );
      }
      if (rawBundleDigest !== undefined && !normalizeBundleDigest(rawBundleDigest)) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Invalid bundleDigest');
      }
      const linked = await this.linkRunHtmlReport({
        runId,
        reportPath: artifactPath,
        ...(rawBundleDigest ? { bundleDigest: rawBundleDigest } : {}),
        ...(rawTitle?.trim() ? { title: rawTitle.trim() } : {}),
        ...(rawSummary?.trim() ? { summary: rawSummary.trim() } : {}),
      });
      if (!linked) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Only .html artifacts can be registered');
      }
      return linked;
    }

    // Local filePath registration with strict extension, ancestor-walk lstat, O_NOFOLLOW, fstat
    // dev/ino identity check, post-open ancestor re-verification, realpath confinement, and
    // bounded 2 MiB UTF-8 read.
    const trimmedPath = rawFilePath!.trim();
    if (trimmedPath.includes('\u0000')) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid artifact filePath');
    }
    if (!HTML_EXT_RE.test(trimmedPath)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Only .html files may be registered');
    }
    const baseDir = this.checkoutDir?.() ?? farmslotRoot();
    const candidatePath = path.isAbsolute(trimmedPath)
      ? path.resolve(trimmedPath)
      : path.resolve(baseDir, trimmedPath);

    const rootPairs = await resolveRootPairs(this.allowlistedRoots());
    const { html, canonicalPath } = await readConfinedHtmlFile(
      candidatePath,
      rootPairs,
      MAX_STANDALONE_HTML_ARTIFACT_BYTES,
    );
    const byteLength = Buffer.byteLength(html, 'utf8');
    if (byteLength === 0 || !html.trim()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'HTML artifact file is empty');
    }
    if (byteLength > MAX_STANDALONE_HTML_ARTIFACT_BYTES) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `HTML artifact exceeds ${MAX_STANDALONE_HTML_ARTIFACT_BYTES}-byte limit`,
      );
    }

    const title = clampSingleLine(
      rawTitle?.trim() || extractHtmlTitle(html) || path.basename(canonicalPath),
      MAX_VISUAL_TITLE_CHARS,
    );
    const summaryText = rawSummary?.trim()
      ? clampSingleLine(rawSummary.trim(), MAX_VISUAL_SUMMARY_CHARS)
      : path.basename(canonicalPath);
    // Deduplicate by SHA-256 of canonical path; never persist or return the raw host path.
    const sourceKey = `registered-html:${sha256Hex(canonicalPath)}`;
    const blobName = `${sha256Hex(html)}.html`;
    const timestamp = this.now().toISOString();

    return this.enqueue(async () => {
      await this.ensureDirs();
      const entries = [...(await this.loadEntriesUnlocked())];
      const existingIdx = entries.findIndex((entry) => entry.sourceKey === sourceKey);
      const existing = existingIdx >= 0 ? entries[existingIdx]! : undefined;
      const id = existing?.summary.id ?? randomUUID();
      const summary: PersistedChatArtifactSummary = {
        id,
        kind: 'html',
        title,
        summary: summaryText,
        createdAt: existing?.summary.createdAt ?? timestamp,
        updatedAt: timestamp,
        byteLength,
        sourceKind: 'registered-html',
        httpPath: buildArtifactHttpPath(id),
      };
      // Write immutable content-addressed blob before atomically committing the updated index.
      await atomicWriteFile0600(this.blobsDir, this.blobPathByName(blobName), html);
      const staleBlobs: (string | undefined)[] = [];
      if (existing) {
        const previousBlob = this.blobNameForEntry(existing);
        if (previousBlob !== blobName) staleBlobs.push(previousBlob);
        entries.splice(existingIdx, 1);
      }
      entries.unshift({ sourceKey, blobName, summary });
      const evicted = entries.splice(this.maxItems);
      for (const dropped of evicted) {
        if (dropped.summary.sourceKind !== 'run-report') {
          staleBlobs.push(this.blobNameForEntry(dropped));
        }
      }
      await this.saveEntriesUnlocked(entries);
      await this.removeUnreferencedBlobsUnlocked(staleBlobs, entries);
      return { artifact: { ...summary }, created: existing === undefined };
    });
  }
}

export async function readArtifactIndexRawForTest(indexPath: string): Promise<string> {
  return readFile(indexPath, 'utf8');
}
