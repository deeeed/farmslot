import {
  formatNativeAttachmentBytes,
  Methods,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  NATIVE_ATTACHMENT_MAX_BYTES,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeAttachmentChunkCount,
  type NativeAttachmentKind,
  nativeAttachmentKindForMime,
  type NativeAttachmentMime,
  type NativeChatAttachmentRef,
  type NativeMultimodalCapabilities,
  type NativeSessionAttachmentUploadResult,
  type NativeSessionTargetParams,
  normalizeNativeAttachmentMime,
  sanitizeNativeAttachmentFilename,
} from '@farmslot/protocol';

export interface CompanionDraftAttachment {
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  base64: string;
  previewUri?: string;
  status: 'pending' | 'uploading' | 'uploaded' | 'error';
  progress: number;
  error?: string;
  ref?: NativeChatAttachmentRef;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function stripDataUriPrefix(input: string): { base64: string; mimeType?: string } {
  const trimmed = input.trim();
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/is.exec(trimmed);
  if (match) {
    return { mimeType: match[1]?.trim().toLowerCase(), base64: match[2]!.replace(/\s+/g, '') };
  }
  return { base64: trimmed.replace(/\s+/g, '') };
}

export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned) return new Uint8Array(0);
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const outputLength = Math.floor((cleaned.length * 3) / 4) - padding;
  const out = new Uint8Array(Math.max(0, outputLength));
  let outIndex = 0;
  let buffer = 0;
  let bits = 0;

  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code === 61 /* '=' */) break;
    const value = code < 256 ? BASE64_LOOKUP[code]! : -1;
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outIndex < out.length) {
        out[outIndex++] = (buffer >> bits) & 0xff;
      }
    }
  }
  return out.subarray(0, outIndex);
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (!bytes.length) return '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    parts.push(
      BASE64_ALPHABET[(triple >> 18) & 0x3f]!,
      BASE64_ALPHABET[(triple >> 12) & 0x3f]!,
      i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : '=',
      i + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f]! : '=',
    );
  }
  return parts.join('');
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytesToBase64(bytes);
}

export function createCompanionDraftAttachment(params: {
  filename: string;
  mimeType?: string;
  base64: string;
  previewUri?: string;
  existingCount: number;
  capabilities: NativeMultimodalCapabilities;
  attachmentId?: string;
}): { attachment?: CompanionDraftAttachment; error?: string } {
  if (!params.capabilities.supported) {
    return {
      error:
        params.capabilities.reason ??
        'Attachments are not supported for the selected runner/model.',
    };
  }
  if (params.existingCount >= NATIVE_ATTACHMENT_MAX_COUNT) {
    return {
      error: `At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message.`,
    };
  }
  const stripped = stripDataUriPrefix(params.base64);
  const mimeType = normalizeNativeAttachmentMime(
    params.mimeType ?? stripped.mimeType,
    params.filename,
  );
  if (!mimeType) {
    return { error: `Unsupported attachment type for "${params.filename || 'file'}".` };
  }
  const kind = nativeAttachmentKindForMime(mimeType);
  if (!params.capabilities.kinds.includes(kind)) {
    return {
      error: `${kind[0]!.toUpperCase()}${kind.slice(1)} attachments are not supported by this runner/model.`,
    };
  }
  const bytes = base64ToBytes(stripped.base64);
  if (bytes.byteLength <= 0) {
    return { error: 'Attachment is empty.' };
  }
  if (bytes.byteLength > NATIVE_ATTACHMENT_MAX_BYTES) {
    return {
      error: `Attachment is ${formatNativeAttachmentBytes(bytes.byteLength)} (limit ${formatNativeAttachmentBytes(NATIVE_ATTACHMENT_MAX_BYTES)}).`,
    };
  }
  const filename = sanitizeNativeAttachmentFilename(params.filename, mimeType);
  const attachmentId =
    params.attachmentId ?? `mob-att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  // Keep previewUri lightweight (file:// cache URI when supplied) instead of duplicating
  // the full base64 payload in React state.
  const previewUri = params.previewUri;

  return {
    attachment: {
      attachmentId,
      filename,
      mimeType,
      kind,
      byteLength: bytes.byteLength,
      base64: stripped.base64,
      previewUri,
      status: 'pending',
      progress: 0,
    },
  };
}

export const MAX_SENT_ATTACHMENT_PREVIEWS = 20;

/**
 * Merge lightweight file:// preview URIs into the sent preview map, skipping inline data: URIs
 * and capping total entries so React state never accumulates multi-MB base64 strings.
 */
export function pruneSentAttachmentPreviews(
  current: Readonly<Record<string, string>>,
  patch: Readonly<Record<string, string>>,
  maxEntries = MAX_SENT_ATTACHMENT_PREVIEWS,
): Record<string, string> {
  const next: Record<string, string> = { ...current };
  for (const [id, uri] of Object.entries(patch)) {
    if (!uri || uri.startsWith('data:')) continue;
    delete next[id];
    next[id] = uri;
  }
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    for (const staleKey of keys.slice(0, keys.length - maxEntries)) {
      delete next[staleKey];
    }
  }
  return next;
}

export interface StoppableAudioRecorder {
  stopRecording: () => Promise<{ fileUri?: string } | null | undefined>;
}

/**
 * Stop an active recording and remove its temporary WAV file when discarding a recording
 * (e.g. closing the picker modal or unmounting while recording is still active).
 */
export async function stopAndDeleteRecording(
  recorder: StoppableAudioRecorder,
  deleteFile: (fileUri: string) => Promise<void>,
): Promise<void> {
  const result = await recorder.stopRecording();
  if (result?.fileUri) {
    await deleteFile(result.fileUri);
  }
}

/**
 * Read a recorded WAV file as base64 and always delete the temporary file afterwards.
 */
export async function readAndDeleteRecordedAudio(
  fileUri: string,
  readAsBase64: (uri: string) => Promise<string>,
  deleteFile: (uri: string) => Promise<void>,
): Promise<string> {
  try {
    return await readAsBase64(fileUri);
  } finally {
    await deleteFile(fileUri);
  }
}

export interface CompanionRpcClient {
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

export async function uploadCompanionAttachment(
  client: CompanionRpcClient,
  target: NativeSessionTargetParams,
  draft: CompanionDraftAttachment,
  onProgress?: (progress: number) => void,
): Promise<NativeChatAttachmentRef> {
  const bytes = base64ToBytes(draft.base64);
  const byteLength = bytes.byteLength;
  const chunkCount = nativeAttachmentChunkCount(byteLength);
  let lastResult: NativeSessionAttachmentUploadResult | undefined;

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * NATIVE_ATTACHMENT_CHUNK_BYTES;
    const end = Math.min(byteLength, start + NATIVE_ATTACHMENT_CHUNK_BYTES);
    const chunkBase64 = bytesToBase64(bytes.subarray(start, end));
    lastResult = await client.request<NativeSessionAttachmentUploadResult>(
      Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD,
      {
        ...target,
        attachmentId: draft.attachmentId,
        filename: draft.filename,
        mimeType: draft.mimeType,
        byteLength,
        chunkIndex,
        chunkCount,
        contentBase64: chunkBase64,
      },
      30_000,
    );
    onProgress?.(Math.min(1, lastResult.receivedBytes / Math.max(1, byteLength)));
  }

  if (!lastResult?.complete) {
    throw new Error(`Upload did not complete for "${draft.filename}"`);
  }

  return {
    attachmentId: lastResult.attachmentId,
    filename: lastResult.filename,
    mimeType: lastResult.mimeType,
    kind: lastResult.kind,
    byteLength: lastResult.byteLength,
    ...(lastResult.sha256 ? { sha256: lastResult.sha256 } : {}),
  };
}

export function companionAttachmentKindBadge(
  attachment: Pick<NativeChatAttachmentRef, 'kind' | 'mimeType'>,
): string {
  if (attachment.kind === 'audio') return 'AUD';
  if (attachment.mimeType === 'application/pdf') return 'PDF';
  if (attachment.kind === 'image') return 'IMG';
  return 'DOC';
}
