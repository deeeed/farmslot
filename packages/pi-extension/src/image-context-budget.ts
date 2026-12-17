import type { PiAgentMessage, PiContextEventResult } from './pi-types.js';
import type { EnvRecord } from './profile.js';

export const IMAGE_CONTEXT_BUDGET_ENABLED_ENV = 'FARMSLOT_PI_CONTEXT_IMAGE_BUDGET' as const;
export const IMAGE_CONTEXT_MAX_IMAGES_ENV = 'FARMSLOT_PI_CONTEXT_MAX_IMAGES' as const;
export const IMAGE_CONTEXT_MAX_BYTES_ENV = 'FARMSLOT_PI_CONTEXT_MAX_IMAGE_BYTES' as const;
export const IMAGE_CONTEXT_SINGLE_MAX_BYTES_ENV =
  'FARMSLOT_PI_CONTEXT_SINGLE_IMAGE_MAX_BYTES' as const;
export const SHARED_MAX_IMAGES_ENV = 'FARMSLOT_PI_MAX_IMAGES' as const;
export const SHARED_MAX_IMAGE_BYTES_ENV = 'FARMSLOT_PI_MAX_IMAGE_BYTES' as const;

/** Default number of most recent inline image blocks preserved across turns. */
export const DEFAULT_IMAGE_CONTEXT_MAX_IMAGES = 2;

/** Default cumulative base64/encoded inline image payload budget (750 KiB). */
export const DEFAULT_IMAGE_CONTEXT_MAX_BYTES = 750 * 1024;

/** Default single-image hard ceiling when the default 750 KiB budget is active (1.5 MiB). */
export const DEFAULT_IMAGE_CONTEXT_SINGLE_MAX_BYTES = DEFAULT_IMAGE_CONTEXT_MAX_BYTES * 2;

export const EARLIER_IMAGE_OMITTED_TEXT =
  '[Earlier image omitted from prompt context to stay within request size limits. Do not re-read unchanged images in a loop; use your notes if you already saw it, or read fewer or smaller images at once]';

export const OVERSIZED_IMAGE_OMITTED_TEXT =
  '[Image omitted from prompt context: encoded payload exceeds single-image size limit; resize it or read a smaller image instead of re-reading this one]';

export interface ImageContextBudgetOptions {
  /** Enable or disable cross-turn image-payload budgeting (default `true`). */
  enabled?: boolean;
  /** Maximum recent inline image blocks to keep (`0` disables count limit, default `2`). */
  maxImages?: number;
  /** Maximum cumulative encoded inline image payload bytes (`0` disables byte limit, default `768000`). */
  maxBytes?: number;
  /**
   * Hard per-image ceiling in encoded bytes (`0` disables the ceiling).
   * Images between `maxBytes` and `singleImageMaxBytes` are preserved only while they are the
   * sole latest image and are pruned as soon as a newer image supersedes them.
   * Defaults to `maxBytes * 2` when `maxBytes > 0`, or `0` when byte budgeting is disabled.
   */
  singleImageMaxBytes?: number;
}

export interface ResolvedImageContextBudget {
  enabled: boolean;
  maxImages: number;
  maxBytes: number;
  singleImageMaxBytes: number;
}

export interface ImageContextBudgetResult {
  messages: PiAgentMessage[];
  totalImages: number;
  keptImages: number;
  prunedImages: number;
  oversizedPrunedImages: number;
  totalBytes: number;
  keptBytes: number;
  prunedBytes: number;
}

interface InlineImageEntry {
  key: string;
  bytes: number;
}

const IMAGE_DATA_URL_RE = /^data:image\/[^;,\s]+(?:;[^,]*)?,(.*)$/i;
const VIDEO_DATA_URL_RE = /^data:video\//i;

function extractUrlString(block: Record<string, unknown>): string | undefined {
  for (const field of ['image_url', 'url'] as const) {
    const value = block[field];
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nestedUrl = (value as Record<string, unknown>).url;
      if (typeof nestedUrl === 'string') return nestedUrl;
    }
  }
  return undefined;
}

function blockMimeType(block: Record<string, unknown>): string | undefined {
  const source =
    block.source && typeof block.source === 'object' && !Array.isArray(block.source)
      ? (block.source as Record<string, unknown>)
      : undefined;
  const direct = block.mimeType ?? block.media_type ?? source?.media_type;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim().toLowerCase();
  }
  return undefined;
}

/**
 * Measure the encoded inline payload byte length of an inline binary image block, or return
 * `undefined` if `block` is not an inline binary image (for example text, video, or an external
 * HTTP image URL without embedded binary data).
 */
export function measureInlineImageBytes(block: unknown): number | undefined {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return undefined;
  const record = block as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== 'string') return undefined;

  const mime = blockMimeType(record);
  if (mime?.startsWith('video/')) return undefined;

  if (type === 'image') {
    const source =
      record.source && typeof record.source === 'object' && !Array.isArray(record.source)
        ? (record.source as Record<string, unknown>)
        : undefined;
    const raw = record.data ?? source?.data;
    if (typeof raw === 'string' && raw.length > 0) return raw.length;
    if (raw instanceof Uint8Array && raw.byteLength > 0) return raw.byteLength;
    return undefined;
  }

  if (type === 'image_url' || type === 'input_image') {
    const url = extractUrlString(record);
    if (!url || VIDEO_DATA_URL_RE.test(url)) return undefined;
    if (!IMAGE_DATA_URL_RE.test(url)) return undefined;
    return Buffer.byteLength(url, 'utf8');
  }

  return undefined;
}

function parseNonNegativeInt(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  }
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseDisabledFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  return undefined;
}

/**
 * Resolve cross-turn image-payload budget limits from explicit options and environment variables.
 *
 * Precedence (highest first):
 * 1. Explicit `options` passed to `createFarmslotPiExtension({ imageContextBudget })`
 * 2. Context-budget env vars (`FARMSLOT_PI_CONTEXT_IMAGE_BUDGET`, `FARMSLOT_PI_CONTEXT_MAX_IMAGES`,
 *    `FARMSLOT_PI_CONTEXT_MAX_IMAGE_BYTES`, `FARMSLOT_PI_CONTEXT_SINGLE_IMAGE_MAX_BYTES`)
 * 3. Shared runner env vars (`FARMSLOT_PI_MAX_IMAGES`, `FARMSLOT_PI_MAX_IMAGE_BYTES`)
 * 4. Built-in defaults (`maxImages = 2`, `maxBytes = 768000`, `singleImageMaxBytes = maxBytes * 2`)
 */
export function resolveImageContextBudget(
  env: EnvRecord = process.env,
  options?: ImageContextBudgetOptions | false,
): ResolvedImageContextBudget {
  if (options === false) {
    return { enabled: false, maxImages: 0, maxBytes: 0, singleImageMaxBytes: 0 };
  }

  const enabled =
    options?.enabled ?? parseDisabledFlag(env[IMAGE_CONTEXT_BUDGET_ENABLED_ENV]) ?? true;
  if (!enabled) {
    return { enabled: false, maxImages: 0, maxBytes: 0, singleImageMaxBytes: 0 };
  }

  const maxImages =
    parseNonNegativeInt(options?.maxImages) ??
    parseNonNegativeInt(env[IMAGE_CONTEXT_MAX_IMAGES_ENV]) ??
    parseNonNegativeInt(env[SHARED_MAX_IMAGES_ENV]) ??
    DEFAULT_IMAGE_CONTEXT_MAX_IMAGES;

  const maxBytes =
    parseNonNegativeInt(options?.maxBytes) ??
    parseNonNegativeInt(env[IMAGE_CONTEXT_MAX_BYTES_ENV]) ??
    parseNonNegativeInt(env[SHARED_MAX_IMAGE_BYTES_ENV]) ??
    DEFAULT_IMAGE_CONTEXT_MAX_BYTES;

  const singleImageMaxBytes =
    parseNonNegativeInt(options?.singleImageMaxBytes) ??
    parseNonNegativeInt(env[IMAGE_CONTEXT_SINGLE_MAX_BYTES_ENV]) ??
    (maxBytes > 0 ? maxBytes * 2 : 0);

  return {
    enabled: maxImages > 0 || maxBytes > 0 || singleImageMaxBytes > 0,
    maxImages,
    maxBytes,
    singleImageMaxBytes,
  };
}

function collectInlineImages(messages: readonly PiAgentMessage[]): InlineImageEntry[] {
  const entries: InlineImageEntry[] = [];
  for (let m = 0; m < messages.length; m += 1) {
    const content = messages[m]?.content;
    if (!Array.isArray(content)) continue;
    for (let b = 0; b < content.length; b += 1) {
      const bytes = measureInlineImageBytes(content[b]);
      if (bytes === undefined) continue;
      entries.push({ key: `${m}:${b}`, bytes });
    }
  }
  return entries;
}

function selectKeptImages(
  entries: readonly InlineImageEntry[],
  budget: ResolvedImageContextBudget,
): { kept: Set<string>; oversized: Set<string>; keptBytes: number } {
  const kept = new Set<string>();
  const oversized = new Set<string>();
  let keptCount = 0;
  let keptBytes = 0;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (budget.singleImageMaxBytes > 0 && entry.bytes > budget.singleImageMaxBytes) {
      oversized.add(entry.key);
      continue;
    }
    if (budget.maxImages > 0 && keptCount >= budget.maxImages) {
      break;
    }
    if (budget.maxBytes > 0 && keptBytes + entry.bytes > budget.maxBytes) {
      // Preserve a single latest image above maxBytes (but within singleImageMaxBytes) so the
      // model can still inspect its most recent screenshot; prune it once a newer image arrives.
      if (keptCount === 0) {
        kept.add(entry.key);
        keptBytes = entry.bytes;
      }
      // Stop here so pruning stays strictly oldest-first rather than skipping a newer image
      // to keep an older smaller one.
      break;
    }
    kept.add(entry.key);
    keptCount += 1;
    keptBytes += entry.bytes;
  }

  return { kept, oversized, keptBytes };
}

/**
 * Non-destructively prune older (and individually oversized) inline binary image blocks from a
 * request-time message array to stay within `budget`.
 *
 * Returns `undefined` when nothing needs pruning so callers can leave `messages` untouched.
 * Never mutates input messages, content arrays, or image blocks.
 */
export function budgetContextImages(
  messages: readonly PiAgentMessage[],
  budget: ResolvedImageContextBudget,
): ImageContextBudgetResult | undefined {
  if (!budget.enabled) return undefined;
  const entries = collectInlineImages(messages);
  if (entries.length === 0) return undefined;

  const { kept, oversized, keptBytes } = selectKeptImages(entries, budget);
  if (kept.size === entries.length) return undefined;

  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const prunedKeys = new Set(entries.filter((entry) => !kept.has(entry.key)).map((e) => e.key));
  const earlierPlaceholder = { type: 'text' as const, text: EARLIER_IMAGE_OMITTED_TEXT };
  const oversizedPlaceholder = { type: 'text' as const, text: OVERSIZED_IMAGE_OMITTED_TEXT };

  const nextMessages = messages.map((message, m) => {
    const content = message?.content;
    if (!Array.isArray(content)) return message;
    let changed = false;
    for (let b = 0; b < content.length; b += 1) {
      if (prunedKeys.has(`${m}:${b}`)) {
        changed = true;
        break;
      }
    }
    if (!changed) return message;
    return {
      ...message,
      content: content.map((block, b) => {
        const key = `${m}:${b}`;
        if (!prunedKeys.has(key)) return block;
        return oversized.has(key) ? oversizedPlaceholder : earlierPlaceholder;
      }),
    };
  });

  return {
    messages: nextMessages,
    totalImages: entries.length,
    keptImages: kept.size,
    prunedImages: prunedKeys.size,
    oversizedPrunedImages: oversized.size,
    totalBytes,
    keptBytes,
    prunedBytes: totalBytes - keptBytes,
  };
}

/**
 * Convenience wrapper for Pi `context` handlers that optionally appends a message (such as a
 * post-compaction task anchor) and applies cross-turn image-payload budgeting in one pass.
 */
export function applyContextImageBudget(
  inputMessages: readonly PiAgentMessage[],
  env: EnvRecord,
  budgetOption?: ImageContextBudgetOptions | false,
  appendedMessage?: PiAgentMessage,
): PiContextEventResult | undefined {
  const messages = appendedMessage ? [...inputMessages, appendedMessage] : inputMessages;
  const budgeted = budgetContextImages(messages, resolveImageContextBudget(env, budgetOption));
  if (budgeted) return { messages: budgeted.messages };
  return appendedMessage ? { messages: [...messages] } : undefined;
}
