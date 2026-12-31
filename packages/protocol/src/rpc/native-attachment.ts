// Native chat multimodal attachments — shared contract for Command Center and
// Companion attachment upload, capability gating, and turn delivery across
// local and remote execution nodes.

import type { NativeSessionCapabilities, NativeSessionTargetParams } from './native-session.js';

/** Upper bound for a single staged native chat attachment (16 MiB). */
export const NATIVE_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Raw bytes carried by one upload frame (256 KiB). Keeps base64 JSON frames well
 * under the 1 MiB native host IPC socket limit and gives smooth upload progress.
 */
export const NATIVE_ATTACHMENT_CHUNK_BYTES = 256 * 1024;

/** Upper bound on attachments included in a single turn. */
export const NATIVE_ATTACHMENT_MAX_COUNT = 8;

/** Upper bound for inlining binary bytes (base64) into runner content blocks; larger files pass by staged path. */
export const NATIVE_ATTACHMENT_INLINE_MAX_BYTES = 5 * 1024 * 1024;

/** Upper bound on operator-visible attachment display names. */
export const NATIVE_ATTACHMENT_FILENAME_MAX_CHARS = 255;

export const NATIVE_ATTACHMENT_KINDS = ['image', 'audio', 'document'] as const;
export type NativeAttachmentKind = (typeof NATIVE_ATTACHMENT_KINDS)[number];

export const NATIVE_ATTACHMENT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export const NATIVE_ATTACHMENT_AUDIO_MIME_TYPES = [
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'audio/flac',
] as const;

export const NATIVE_ATTACHMENT_DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'text/xml',
  'application/xml',
] as const;

export const NATIVE_ATTACHMENT_MIME_TYPES = [
  ...NATIVE_ATTACHMENT_IMAGE_MIME_TYPES,
  ...NATIVE_ATTACHMENT_AUDIO_MIME_TYPES,
  ...NATIVE_ATTACHMENT_DOCUMENT_MIME_TYPES,
] as const;

export type NativeAttachmentMime = (typeof NATIVE_ATTACHMENT_MIME_TYPES)[number];

const MIME_EXTENSIONS: Record<NativeAttachmentMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'text/xml': 'xml',
  'application/xml': 'xml',
};

const MIME_ALIASES: Record<string, NativeAttachmentMime> = {
  'image/jpg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/mp4',
  'audio/x-flac': 'audio/flac',
  'text/x-markdown': 'text/markdown',
  'application/x-markdown': 'text/markdown',
};

const EXTENSION_MIMES: Record<string, NativeAttachmentMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
};

export function isNativeAttachmentKind(value: unknown): value is NativeAttachmentKind {
  return (NATIVE_ATTACHMENT_KINDS as readonly unknown[]).includes(value);
}

export function isNativeAttachmentMime(mime: string): mime is NativeAttachmentMime {
  return (NATIVE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mime);
}

/**
 * Normalize browser/platform MIME strings and fall back to the filename extension when the
 * platform reports an empty or generic `application/octet-stream` type.
 */
export function normalizeNativeAttachmentMime(
  mime: string | undefined,
  filename?: string,
): NativeAttachmentMime | null {
  const cleaned = (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (cleaned && isNativeAttachmentMime(cleaned)) return cleaned;
  if (cleaned && Object.hasOwn(MIME_ALIASES, cleaned)) return MIME_ALIASES[cleaned]!;
  if (!cleaned || cleaned === 'application/octet-stream') {
    const ext = filename
      ?.trim()
      .toLowerCase()
      .match(/\.([a-z0-9]+)$/)?.[1];
    if (ext && Object.hasOwn(EXTENSION_MIMES, ext)) return EXTENSION_MIMES[ext]!;
  }
  return null;
}

export function nativeAttachmentKindForMime(mime: NativeAttachmentMime): NativeAttachmentKind {
  if ((NATIVE_ATTACHMENT_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return 'image';
  if ((NATIVE_ATTACHMENT_AUDIO_MIME_TYPES as readonly string[]).includes(mime)) return 'audio';
  return 'document';
}

export function nativeAttachmentExtension(mime: NativeAttachmentMime): string {
  return MIME_EXTENSIONS[mime];
}

export function nativeAttachmentChunkCount(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / NATIVE_ATTACHMENT_CHUNK_BYTES));
}

export function sanitizeNativeAttachmentFilename(
  filename: string | undefined,
  mimeType: NativeAttachmentMime,
): string {
  const raw = (filename ?? '').replace(/[\r\n\0/\\]+/g, ' ').trim();
  if (!raw) return `attachment.${nativeAttachmentExtension(mimeType)}`;
  return raw.length > NATIVE_ATTACHMENT_FILENAME_MAX_CHARS
    ? raw.slice(0, NATIVE_ATTACHMENT_FILENAME_MAX_CHARS)
    : raw;
}

export function formatNativeAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Reference supplied by clients on `native.session.send`; the host resolves staged bytes by id. */
export interface NativeChatAttachmentInput {
  attachmentId: string;
}

/** Safe attachment metadata carried on upload results and journaled user message events. */
export interface NativeChatAttachmentRef {
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  sha256?: string;
}

export interface NativeSessionAttachmentUploadParams extends NativeSessionTargetParams {
  /** Client-generated idempotency key; repeated uploads of the same id reuse the staged file. */
  attachmentId: string;
  /** Operator-visible source name. Never used to build the stored filesystem path. */
  filename: string;
  mimeType: string;
  /** Total byte size of the whole file, not of this chunk. */
  byteLength: number;
  /** 0-based index of this chunk. Re-sending the same index is idempotent. */
  chunkIndex: number;
  chunkCount: number;
  /** Base64 of this chunk's raw bytes. */
  contentBase64: string;
}

export interface NativeSessionAttachmentUploadResult {
  attachmentId: string;
  /** False while chunks are still outstanding — nothing has been written to disk yet. */
  complete: boolean;
  /** Bytes accepted so far; clients render determinate progress from this. */
  receivedBytes: number;
  byteLength: number;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  storedName?: string;
  sha256?: string;
  /** True when the completed upload overwrote an already-staged attachment id. */
  reused?: boolean;
}

export interface NativeSessionAttachmentReadParams extends NativeSessionTargetParams {
  attachmentId: string;
  /** 0-based index of the `NATIVE_ATTACHMENT_CHUNK_BYTES` piece to read. */
  chunkIndex: number;
}

/** One piece of a file still staged for the session, described from the host's own record of it. */
export interface NativeSessionAttachmentReadResult extends NativeChatAttachmentRef {
  chunkIndex: number;
  chunkCount: number;
  contentBase64: string;
}

export interface NativeMultimodalCapabilities {
  supported: boolean;
  kinds: NativeAttachmentKind[];
  reason?: string;
}

const CANONICAL_ATTACHMENT_KINDS: readonly NativeAttachmentKind[] = ['image', 'audio', 'document'];

function normalizeDeclaredAttachmentKinds(
  declared: readonly NativeAttachmentKind[] | undefined,
): NativeAttachmentKind[] {
  if (!declared?.length) return [];
  const allowed = new Set(declared);
  return CANONICAL_ATTACHMENT_KINDS.filter((kind) => allowed.has(kind));
}

/**
 * Declarative launch-time hints used only before a live session exists to report
 * its authoritative `session.capabilities.attachments`.
 * Adapters with fixed multimodal protocols (Claude, Codex) declare `image` + `document`.
 * Dynamic adapters (Pi, ACP) depend on runtime model/agent capabilities, so launch-time
 * hints fail closed on vision/audio (`document` only) until the running session advertises them.
 */
const LAUNCH_DECLARED_ATTACHMENT_KINDS: Readonly<Record<string, readonly NativeAttachmentKind[]>> =
  {
    claude: ['image', 'document'],
    codex: ['image', 'document'],
    antigravity: ['document'],
    cursor: ['document'],
    pi: ['document'],
    opencode: ['document'],
    grok: ['document'],
  };

/**
 * Single source of truth for multimodal chat attachment support across Command Center,
 * Companion, Gateway, and execution nodes.
 *
 * Active sessions MUST pass `sessionCapabilities`; `sessionCapabilities.attachments` is
 * authoritative and fails closed when absent or empty (never guessing from runner/model names).
 */
export function nativeMultimodalCapabilities(
  runner: string | undefined,
  _model?: string | null,
  sessionCapabilities?: Pick<NativeSessionCapabilities, 'attachments'>,
): NativeMultimodalCapabilities {
  const normalizedRunner = (runner ?? '').trim().toLowerCase();

  if (sessionCapabilities !== undefined) {
    const kinds = normalizeDeclaredAttachmentKinds(sessionCapabilities.attachments);
    if (kinds.length === 0) {
      return {
        supported: false,
        kinds: [],
        reason: normalizedRunner
          ? `This ${normalizedRunner} session does not advertise attachment support.`
          : 'This session does not advertise attachment support.',
      };
    }
    return { supported: true, kinds };
  }

  if (!normalizedRunner) {
    return {
      supported: false,
      kinds: [],
      reason: 'Select a runner to check attachment support.',
    };
  }

  const launchKinds = normalizeDeclaredAttachmentKinds(
    LAUNCH_DECLARED_ATTACHMENT_KINDS[normalizedRunner],
  );
  if (launchKinds.length === 0) {
    return {
      supported: false,
      kinds: [],
      reason: `Runner "${normalizedRunner}" does not declare native chat attachment support.`,
    };
  }

  return { supported: true, kinds: launchKinds };
}

export function nativeMultimodalSummary(capabilities: NativeMultimodalCapabilities): string {
  if (!capabilities.supported || capabilities.kinds.length === 0) {
    return capabilities.reason ?? 'Attachments are not supported for this runner/model.';
  }
  const labels: Record<NativeAttachmentKind, string> = {
    image: 'images',
    audio: 'audio',
    document: 'documents',
  };
  const parts = capabilities.kinds.map((kind) => labels[kind]);
  const joined =
    parts.length === 1
      ? parts[0]!
      : parts.length === 2
        ? `${parts[0]} and ${parts[1]}`
        : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
  return `Supports ${joined}`;
}

/** Value for `<input type="file" accept="...">` restricted to the supported kinds. */
export function nativeAttachmentAcceptAttribute(kinds: readonly NativeAttachmentKind[]): string {
  const mimes: string[] = [];
  if (kinds.includes('image')) mimes.push(...NATIVE_ATTACHMENT_IMAGE_MIME_TYPES);
  if (kinds.includes('audio')) mimes.push(...NATIVE_ATTACHMENT_AUDIO_MIME_TYPES);
  if (kinds.includes('document')) {
    mimes.push(
      ...NATIVE_ATTACHMENT_DOCUMENT_MIME_TYPES,
      '.md',
      '.txt',
      '.csv',
      '.json',
      '.xml',
      '.pdf',
    );
  }
  return mimes.join(',');
}
