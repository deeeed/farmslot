import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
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
  readRetainedRunText,
  retainedRunArtifactManifest,
  retainedRunBundleRef,
} from '../run-completion/retained-artifacts.js';
import { getRunWithArchived } from '../runs/store.js';

import type { CopilotRuntimeStore } from './session-store.js';

const SAFE_ARTIFACT_ID_RE = /^[a-f0-9-]{36}$/i;
const HTML_EXT_RE = /\.html$/i;
const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const SAFE_BUNDLE_DIGEST_RE = /^(?:sha256:)?[a-f0-9]{64}$/i;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

interface StoredArtifactIndexEntry {
  sourceKey: string;
  summary: PersistedChatArtifactSummary;
}

interface PersistedRecentArtifactsDocument {
  schemaVersion: 1;
  entries: StoredArtifactIndexEntry[];
}

interface StoredVisualPayload {
  schemaVersion: 1;
  html: string;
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

function buildArtifactHttpPath(id: string): string {
  return `/api/copilot-artifact?id=${encodeURIComponent(id)}`;
}

async function assertRegularFileOrMissing(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked artifact store file: ${filePath}`);
    }
    if (!info.isFile()) {
      throw new Error(`Artifact store path is not a regular file: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function readRegularFileUtf8NoFollow(
  filePath: string,
  maxBytes?: number,
): Promise<string | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new GatewayMethodError('INVALID_PARAMS', 'Refusing to read symlinked artifact file');
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact path is not a regular file');
    }
    if (maxBytes !== undefined && info.size > maxBytes) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `HTML artifact exceeds ${maxBytes}-byte limit (${info.size} bytes)`,
      );
    }
    const buf = await handle.readFile();
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `HTML artifact exceeds ${maxBytes}-byte limit (${buf.byteLength} bytes)`,
      );
    }
    return buf.toString('utf8');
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
  const file = await open(temporaryPath, 'wx', 0o600);
  try {
    await file.writeFile(content, 'utf8');
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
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
    throw error;
  }
}

async function defaultReadRetainedRunHtml(
  lookup: RetainedRunHtmlLookup,
): Promise<RetainedRunHtmlContent> {
  const run = await getRunWithArchived(lookup.runId);
  if (!run) {
    throw new GatewayMethodError('NOT_FOUND', `Run not found: ${lookup.runId}`);
  }
  let ref;
  try {
    ref = retainedRunBundleRef(run, undefined, lookup.bundleDigest);
  } catch (error) {
    throw new GatewayMethodError(
      'NOT_FOUND',
      error instanceof Error
        ? error.message
        : `Run ${lookup.runId} has no retained artifact bundle`,
    );
  }
  const manifest = await retainedRunArtifactManifest(run, ref);
  const matched = manifest.find(
    (entry) => entry.path === lookup.artifactPath && entry.availability === 'available',
  );
  if (!matched) {
    throw new GatewayMethodError(
      'NOT_FOUND',
      `Retained HTML artifact not found in run ${lookup.runId}: ${lookup.artifactPath}`,
    );
  }
  if (
    typeof matched.sizeBytes === 'number' &&
    matched.sizeBytes > MAX_STANDALONE_HTML_ARTIFACT_BYTES
  ) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `HTML artifact exceeds ${MAX_STANDALONE_HTML_ARTIFACT_BYTES}-byte limit (${matched.sizeBytes} bytes)`,
    );
  }
  const html = await readRetainedRunText(run, lookup.artifactPath, ref);
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength > MAX_STANDALONE_HTML_ARTIFACT_BYTES) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `HTML artifact exceeds ${MAX_STANDALONE_HTML_ARTIFACT_BYTES}-byte limit (${byteLength} bytes)`,
    );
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

async function resolveCanonicalRoots(roots: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    try {
      const canonical = await realpath(root);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        resolved.push(canonical);
      }
    } catch (error) {
      // Skip roots that do not exist yet on this machine; all other FS errors propagate.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw error;
    }
  }
  return resolved;
}

function isStrictlyInsideRoot(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(normalizedRoot);
}

/**
 * Atomic, capped durable index of recent visual diagrams and standalone `.html` viewer artifacts.
 * Persists at `<copilotRuntimeDir>/recent-artifacts.json` (`0600`) with bounded payload blobs in
 * `<copilotRuntimeDir>/artifacts/` so items survive gateway restarts and Co-Pilot auto-rollovers.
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
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    await mkdir(this.blobsDir, { recursive: true, mode: 0o700 });
    await chmod(this.blobsDir, 0o700);
  }

  private blobPath(id: string, kind: ChatArtifactKind): string {
    if (!SAFE_ARTIFACT_ID_RE.test(id)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid artifact ID');
    }
    return path.join(this.blobsDir, `${id}.${kind === 'visual' ? 'json' : 'html'}`);
  }

  private async loadEntriesUnlocked(): Promise<StoredArtifactIndexEntry[]> {
    if (this.entries !== null) return this.entries;
    const raw = await readRegularFileUtf8NoFollow(this.indexPath);
    if (raw === null) {
      this.entries = [];
      return this.entries;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error(`Unsupported Co-Pilot recent-artifacts index at ${this.indexPath}`);
    }
    const valid: StoredArtifactIndexEntry[] = [];
    for (const item of parsed.entries) {
      if (
        isRecord(item) &&
        typeof item.sourceKey === 'string' &&
        item.sourceKey.length > 0 &&
        isValidSummary(item.summary)
      ) {
        valid.push({
          sourceKey: item.sourceKey,
          summary: { ...item.summary, httpPath: buildArtifactHttpPath(item.summary.id) },
        });
      }
    }
    this.entries = valid.slice(0, this.maxItems);
    return this.entries;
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

  private async removeBlobIfPresent(entry: StoredArtifactIndexEntry): Promise<void> {
    if (entry.summary.sourceKind === 'run-report') return;
    const filePath = this.blobPath(entry.summary.id, entry.summary.kind);
    try {
      await unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  async list(params: CopilotArtifactsListParams = {}): Promise<CopilotArtifactsListResult> {
    return this.enqueue(async () => {
      const entries = await this.loadEntriesUnlocked();
      const filtered = params.kind
        ? entries.filter((entry) => entry.summary.kind === params.kind)
        : entries;
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
          ? Math.min(Math.floor(params.limit), this.maxItems)
          : this.maxItems;
      return {
        artifacts: filtered.slice(0, limit).map((entry) => ({ ...entry.summary })),
        maxItems: this.maxItems,
      };
    });
  }

  async get(params: CopilotArtifactsGetParams): Promise<CopilotArtifactsGetResult> {
    const id = typeof params?.id === 'string' ? params.id.trim() : '';
    if (!SAFE_ARTIFACT_ID_RE.test(id)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact id must be a valid opaque UUID');
    }
    const summary = await this.enqueue(async () => {
      const entries = await this.loadEntriesUnlocked();
      const found = entries.find((entry) => entry.summary.id === id);
      return found ? { ...found.summary } : null;
    });
    if (!summary) {
      throw new GatewayMethodError('NOT_FOUND', `Artifact not found: ${id}`);
    }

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
        this.blobPath(id, 'visual'),
        MAX_VISUAL_HTML_BYTES * 2,
      );
      if (raw === null) {
        throw new GatewayMethodError('NOT_FOUND', `Visual artifact payload missing: ${id}`);
      }
      const parsed = JSON.parse(raw) as StoredVisualPayload;
      const artifact: PersistedChatArtifactRecord = {
        ...summary,
        html: parsed.html,
        ...(parsed.card ? { card: parsed.card } : {}),
      };
      return { artifact };
    }

    const html = await readRegularFileUtf8NoFollow(
      this.blobPath(id, 'html'),
      MAX_STANDALONE_HTML_ARTIFACT_BYTES,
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

    return this.enqueue(async () => {
      await this.ensureDirs();
      const entries = [...(await this.loadEntriesUnlocked())];
      const existingIdx = entries.findIndex((entry) => entry.sourceKey === sourceKey);
      const existing = existingIdx >= 0 ? entries[existingIdx]! : undefined;
      const id = existing?.summary.id ?? randomUUID();
      const summaryText = input.card.summary ?? input.card.detail;
      const summary: PersistedChatArtifactSummary = {
        id,
        kind: 'visual',
        title: clampSingleLine(input.card.title, MAX_VISUAL_TITLE_CHARS),
        ...(summaryText ? { summary: clampSingleLine(summaryText, MAX_VISUAL_SUMMARY_CHARS) } : {}),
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
      const payload: StoredVisualPayload = {
        schemaVersion: 1,
        html: input.card.html,
        card: input.card,
      };
      await atomicWriteFile0600(
        this.blobsDir,
        this.blobPath(id, 'visual'),
        `${JSON.stringify(payload)}\n`,
      );
      if (existingIdx >= 0) entries.splice(existingIdx, 1);
      entries.unshift({ sourceKey, summary });
      const evicted = entries.splice(this.maxItems);
      await this.saveEntriesUnlocked(entries);
      for (const dropped of evicted) {
        await this.removeBlobIfPresent(dropped);
      }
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
      throw new GatewayMethodError('INVALID_PARAMS', `Invalid runId: ${input.runId}`);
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
        `HTML artifact exceeds ${MAX_STANDALONE_HTML_ARTIFACT_BYTES}-byte limit (${byteLength} bytes)`,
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
      await this.saveEntriesUnlocked(entries);
      for (const dropped of evicted) {
        await this.removeBlobIfPresent(dropped);
      }
      return { artifact: { ...summary }, created: existing === undefined };
    });
  }

  /**
   * Register either a retained run `.html` artifact (`runId` + `artifactPath`) or a strictly
   * confined local `.html` file (`filePath`). Rejects non-`.html` paths, symlinks, symlink
   * escapes outside allowlisted roots, and files exceeding 2 MiB UTF-8.
   */
  async register(params: CopilotArtifactsRegisterParams): Promise<CopilotArtifactsRegisterResult> {
    if (!params || typeof params !== 'object') {
      throw new GatewayMethodError('INVALID_PARAMS', 'Register parameters are required');
    }
    const hasRunRef = Boolean(params.runId || params.artifactPath);
    const hasFilePath = typeof params.filePath === 'string' && params.filePath.trim().length > 0;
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
      const runId = typeof params.runId === 'string' ? params.runId.trim() : '';
      const artifactPath =
        typeof params.artifactPath === 'string' ? params.artifactPath.trim() : '';
      if (!SAFE_RUN_ID_RE.test(runId)) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Invalid runId');
      }
      if (!isSafeInteractiveArtifactPath(artifactPath) || !HTML_EXT_RE.test(artifactPath)) {
        throw new GatewayMethodError(
          'INVALID_PARAMS',
          'Retained artifactPath must be a safe relative .html path',
        );
      }
      if (params.bundleDigest !== undefined && !normalizeBundleDigest(params.bundleDigest)) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Invalid bundleDigest');
      }
      const linked = await this.linkRunHtmlReport({
        runId,
        reportPath: artifactPath,
        ...(params.bundleDigest ? { bundleDigest: params.bundleDigest } : {}),
        ...(params.title ? { title: params.title } : {}),
        ...(params.summary ? { summary: params.summary } : {}),
      });
      if (!linked) {
        throw new GatewayMethodError('INVALID_PARAMS', 'Only .html artifacts can be registered');
      }
      return linked;
    }

    // Local filePath registration with strict extension, lstat, realpath, allowlist, and size checks.
    const rawPath = params.filePath!.trim();
    if (rawPath.includes('\u0000')) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid artifact filePath');
    }
    if (!HTML_EXT_RE.test(rawPath)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Only .html files may be registered');
    }
    const baseDir = this.checkoutDir?.() ?? farmslotRoot();
    const candidatePath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(baseDir, rawPath);

    let linkInfo;
    try {
      linkInfo = await lstat(candidatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new GatewayMethodError('NOT_FOUND', 'HTML artifact file not found');
      }
      throw error;
    }
    if (linkInfo.isSymbolicLink()) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Refusing to register symlinked HTML artifact',
      );
    }
    if (!linkInfo.isFile()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Artifact path must be a regular .html file');
    }

    const realTarget = await realpath(candidatePath);
    if (!HTML_EXT_RE.test(realTarget)) {
      throw new GatewayMethodError('INVALID_PARAMS', 'Resolved artifact must end in .html');
    }
    const canonicalRoots = await resolveCanonicalRoots(this.allowlistedRoots());
    if (!canonicalRoots.some((root) => isStrictlyInsideRoot(realTarget, root))) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Artifact path is outside allowlisted directories',
      );
    }

    const html = await readRegularFileUtf8NoFollow(realTarget, MAX_STANDALONE_HTML_ARTIFACT_BYTES);
    if (html === null) {
      throw new GatewayMethodError('NOT_FOUND', 'HTML artifact file not found');
    }
    const byteLength = Buffer.byteLength(html, 'utf8');
    if (byteLength === 0 || !html.trim()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'HTML artifact file is empty');
    }

    const title = clampSingleLine(
      params.title?.trim() || extractHtmlTitle(html) || path.basename(realTarget),
      MAX_VISUAL_TITLE_CHARS,
    );
    const summaryText = params.summary?.trim()
      ? clampSingleLine(params.summary.trim(), MAX_VISUAL_SUMMARY_CHARS)
      : path.basename(realTarget);
    // Deduplicate by SHA-256 of canonical path; never persist or return the raw host path.
    const sourceKey = `registered-html:${sha256Hex(realTarget)}`;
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
      await atomicWriteFile0600(this.blobsDir, this.blobPath(id, 'html'), html);
      if (existingIdx >= 0) entries.splice(existingIdx, 1);
      entries.unshift({ sourceKey, summary });
      const evicted = entries.splice(this.maxItems);
      await this.saveEntriesUnlocked(entries);
      for (const dropped of evicted) {
        await this.removeBlobIfPresent(dropped);
      }
      return { artifact: { ...summary }, created: existing === undefined };
    });
  }
}

export async function readArtifactIndexRawForTest(indexPath: string): Promise<string> {
  return readFile(indexPath, 'utf8');
}
