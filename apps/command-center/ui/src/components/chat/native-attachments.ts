import { html, nothing } from 'lit';

import {
  formatNativeAttachmentBytes,
  Methods,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  NATIVE_ATTACHMENT_MAX_BYTES,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeAttachmentAcceptAttribute,
  nativeAttachmentChunkCount,
  type NativeAttachmentKind,
  nativeAttachmentKindForMime,
  type NativeAttachmentMime,
  type NativeChatAttachmentRef,
  type NativeMultimodalCapabilities,
  nativeMultimodalSummary,
  type NativeSessionAttachmentUploadResult,
  type NativeSessionTargetParams,
  normalizeNativeAttachmentMime,
  sanitizeNativeAttachmentFilename,
} from '@farmslot/protocol';

import { renderPastedTextChip } from './native-pasted-text.js';
import type { NativeSessionApi } from './native-workspace.js';

export interface DraftNativeAttachment {
  attachmentId: string;
  file: File;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  previewUrl?: string;
  status: 'pending' | 'uploading' | 'uploaded' | 'error';
  progress: number;
  error?: string;
  ref?: NativeChatAttachmentRef;
  /** The host generation holding the uploaded file, and when it got there. */
  staged?: { generation: string; at: number };
  /** Pasted text shown as a chip: it joins the message text and is never uploaded. */
  pastedText?: string;
}

export interface AttachmentValidationResult {
  accepted: DraftNativeAttachment[];
  errors: string[];
}

/** Reuse an upload for less time than the host keeps it (6 hours). */
const STAGED_REUSE_MS = 5 * 60 * 60 * 1000;

/** The ref to send, unless the session restarted or the host has dropped the file since. */
export function currentUploadRef(
  draft: DraftNativeAttachment,
  generation: string,
  now = Date.now(),
): NativeChatAttachmentRef | undefined {
  return draft.status === 'uploaded' &&
    draft.staged?.generation === generation &&
    now - draft.staged.at < STAGED_REUSE_MS
    ? draft.ref
    : undefined;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

export function extractFilesFromDataTransfer(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const files: File[] = [];
  if (transfer.items && transfer.items.length > 0) {
    for (const item of Array.from(transfer.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && transfer.files && transfer.files.length > 0) {
    files.push(...Array.from(transfer.files));
  }
  return files;
}

export function validateDraftAttachments(
  files: readonly File[],
  existingCount: number,
  capabilities: NativeMultimodalCapabilities,
  options?: { createPreviewUrl?: (file: File) => string | undefined; createId?: () => string },
): AttachmentValidationResult {
  const accepted: DraftNativeAttachment[] = [];
  const errors: string[] = [];
  if (!files.length) return { accepted, errors };

  if (!capabilities.supported) {
    errors.push(
      capabilities.reason ?? 'Attachments are not supported for the selected runner/model.',
    );
    return { accepted, errors };
  }

  let count = existingCount;
  const makeId = options?.createId ?? (() => crypto.randomUUID());
  const makePreview =
    options?.createPreviewUrl ??
    ((file: File) =>
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined);

  for (const file of files) {
    if (count >= NATIVE_ATTACHMENT_MAX_COUNT) {
      errors.push(`At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message.`);
      break;
    }
    const mimeType = normalizeNativeAttachmentMime(file.type, file.name);
    if (!mimeType) {
      errors.push(`Unsupported file type for "${file.name || 'file'}".`);
      continue;
    }
    const kind = nativeAttachmentKindForMime(mimeType);
    if (!capabilities.kinds.includes(kind)) {
      errors.push(
        `${kind[0]!.toUpperCase()}${kind.slice(1)} attachments are not supported for this runner/model.`,
      );
      continue;
    }
    if (file.size <= 0) {
      errors.push(`"${file.name || 'file'}" is empty.`);
      continue;
    }
    if (file.size > NATIVE_ATTACHMENT_MAX_BYTES) {
      errors.push(
        `"${file.name || 'file'}" is ${formatNativeAttachmentBytes(file.size)} (limit ${formatNativeAttachmentBytes(NATIVE_ATTACHMENT_MAX_BYTES)}).`,
      );
      continue;
    }
    const filename = sanitizeNativeAttachmentFilename(file.name, mimeType);
    accepted.push({
      attachmentId: makeId(),
      file,
      filename,
      mimeType,
      kind,
      byteLength: file.size,
      previewUrl: kind === 'image' ? makePreview(file) : undefined,
      status: 'pending',
      progress: 0,
    });
    count += 1;
  }

  return { accepted, errors };
}

export async function uploadNativeAttachment(
  api: NativeSessionApi,
  target: NativeSessionTargetParams,
  draft: DraftNativeAttachment,
  onProgress?: (progress: number) => void,
): Promise<NativeChatAttachmentRef> {
  const buffer = new Uint8Array(await draft.file.arrayBuffer());
  const byteLength = buffer.byteLength;
  const chunkCount = nativeAttachmentChunkCount(byteLength);
  let lastResult: NativeSessionAttachmentUploadResult | undefined;

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * NATIVE_ATTACHMENT_CHUNK_BYTES;
    const end = Math.min(byteLength, start + NATIVE_ATTACHMENT_CHUNK_BYTES);
    const slice = buffer.subarray(start, end);
    lastResult = await api.request<NativeSessionAttachmentUploadResult>(
      Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD,
      {
        ...target,
        attachmentId: draft.attachmentId,
        filename: draft.filename,
        mimeType: draft.mimeType,
        byteLength,
        chunkIndex,
        chunkCount,
        contentBase64: bytesToBase64(slice),
      },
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

function attachmentKindBadge(
  attachment: Pick<NativeChatAttachmentRef, 'kind' | 'mimeType'>,
): string {
  if (attachment.kind === 'audio') return 'AUD';
  if (attachment.mimeType === 'application/pdf') return 'PDF';
  if (attachment.kind === 'image') return 'IMG';
  return 'DOC';
}

export function renderComposerAttachmentStrip(
  attachments: readonly DraftNativeAttachment[],
  onRemove: (attachmentId: string) => void,
  onRetry?: (attachmentId: string) => void,
) {
  if (!attachments.length) return nothing;
  return html`<div class="att-strip" data-testid="native-attachment-strip">
    ${attachments.map((att) =>
      att.pastedText !== undefined
        ? renderPastedTextChip(att, onRemove)
        : html`<div
            class="att-chip ${att.status === 'error' ? 'att-chip-error' : ''}"
            data-testid="native-attachment-chip"
            data-attachment-id=${att.attachmentId}
            data-status=${att.status}
          >
            ${att.kind === 'image' && att.previewUrl
              ? html`<img class="att-thumb" src=${att.previewUrl} alt=${att.filename} />`
              : html`<span class="att-icon" aria-hidden="true">${attachmentKindBadge(att)}</span>`}
            <span class="att-meta">
              <span class="att-name" title=${att.filename}>${att.filename}</span>
              <span class="att-sub">
                ${att.status === 'uploading'
                  ? `Uploading ${Math.round(att.progress * 100)}%`
                  : att.status === 'error'
                    ? (att.error ?? 'Upload failed')
                    : formatNativeAttachmentBytes(att.byteLength)}
              </span>
            </span>
            ${att.status === 'error' && onRetry
              ? html`<button
                  type="button"
                  class="att-retry"
                  title="Retry upload"
                  @click=${() => onRetry(att.attachmentId)}
                >
                  Retry
                </button>`
              : nothing}
            <button
              type="button"
              class="att-remove"
              aria-label=${`Remove ${att.filename}`}
              @click=${() => onRemove(att.attachmentId)}
            >
              ×
            </button>
          </div>`,
    )}
  </div>`;
}

export function renderMessageAttachments(
  attachments: readonly NativeChatAttachmentRef[] | undefined,
  previewUrls?: ReadonlyMap<string, string>,
) {
  if (!attachments?.length) return nothing;
  return html`<div class="msg-attachments" data-testid="native-message-attachments">
    ${attachments.map((att) => {
      const preview = att.kind === 'image' ? previewUrls?.get(att.attachmentId) : undefined;
      return html`<span
        class="msg-att-pill"
        data-testid="native-message-attachment"
        data-kind=${att.kind}
        title=${`${att.filename} (${att.mimeType}, ${formatNativeAttachmentBytes(att.byteLength)})`}
      >
        ${preview
          ? html`<img class="msg-att-thumb" src=${preview} alt=${att.filename} />`
          : html`<span class="att-icon att-icon-sm" aria-hidden="true"
              >${attachmentKindBadge(att)}</span
            >`}
        <span class="msg-att-name">${att.filename}</span>
        <span class="msg-att-size">${formatNativeAttachmentBytes(att.byteLength)}</span>
      </span>`;
    })}
  </div>`;
}

export function renderAttachButton(options: {
  capabilities: NativeMultimodalCapabilities;
  disabled: boolean;
  count: number;
  inputTestId: string;
  onTrigger: () => void;
  onFiles: (files: File[]) => void;
}) {
  const summary = nativeMultimodalSummary(options.capabilities);
  const blocked =
    options.disabled ||
    !options.capabilities.supported ||
    options.count >= NATIVE_ATTACHMENT_MAX_COUNT;
  return html`<button
      type="button"
      class="attach-btn"
      data-testid="native-attach-button"
      data-tooltip=${summary}
      aria-label=${options.capabilities.supported ? `Attach file (${summary})` : summary}
      ?disabled=${blocked}
      @click=${options.onTrigger}
    >
      + Attach
    </button>
    <input
      type="file"
      multiple
      hidden
      data-testid=${options.inputTestId}
      accept=${nativeAttachmentAcceptAttribute(options.capabilities.kinds)}
      @change=${(event: Event) => {
        const input = event.target as HTMLInputElement;
        if (input.files?.length) options.onFiles(Array.from(input.files));
        input.value = '';
      }}
    />
    ${!options.capabilities.supported
      ? html`<span class="attach-hint" data-testid="native-attach-unsupported"
          >${options.capabilities.reason ?? 'Attachments unavailable for this model'}</span
        >`
      : nothing}`;
}
