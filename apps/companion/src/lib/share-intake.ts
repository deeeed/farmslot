import type { SharedFileItem, SharedPayload } from '@farmslot/mobile-share-intake';
import { NATIVE_ATTACHMENT_MAX_COUNT, type NativeMultimodalCapabilities } from '@farmslot/protocol';

import {
  type PickedAttachmentPayload,
  readPickedAttachmentAsset,
  remainingAttachmentSlots,
} from './native-attachments';

export type { SharedFileItem, SharedPayload };

export const MAX_QUEUED_COPILOT_SHARES = 8;
export const MAX_SEEN_SHARE_IDS = 64;
export const MAX_SHARED_DRAFT_TEXT_CHARS = 4_000;
export const COLD_START_SHARE_MAX_AGE_MS = 60_000;
export const SHARED_CACHE_PATH_SEGMENT = '/farmslot-shared/';

export interface QueuedCopilotShareEntry {
  id: string;
  authorityEpoch: string;
  text?: string;
  files: SharedFileItem[];
  skippedCount?: number;
  skippedReason?: string;
  receivedAtMs: number;
}

type ShareQueueListener = () => void;

const pendingShares: QueuedCopilotShareEntry[] = [];
const seenShareIds = new Set<string>();
const queueListeners = new Set<ShareQueueListener>();

function emitQueueChange(): void {
  for (const listener of queueListeners) {
    listener();
  }
}

function recordSeenShareId(id: string): void {
  seenShareIds.add(id);
  while (seenShareIds.size > MAX_SEEN_SHARE_IDS) {
    const oldest = seenShareIds.values().next().value;
    if (oldest === undefined) break;
    seenShareIds.delete(oldest);
  }
}

function cleanupEntryFiles(
  entry: Pick<QueuedCopilotShareEntry, 'files'>,
  deleteFile?: (uri: string) => Promise<void>,
): void {
  if (!deleteFile || entry.files.length === 0) return;
  for (const file of entry.files) {
    if (file.uri) {
      void deleteFile(file.uri).catch(() => {});
    }
  }
}

export function isManagedSharedCacheUri(uri: string | undefined): boolean {
  return Boolean(uri && uri.includes(SHARED_CACHE_PATH_SEGMENT));
}

/**
 * Only cold-start shares received moments before connecting to the initial saved profile may bind
 * automatically; older payloads or shares drained after a profile switch are discarded.
 */
export function isEligibleColdStartShare(
  payload: Pick<SharedPayload, 'receivedAtMs'>,
  options: {
    authorityEpoch: number;
    nowMs?: number;
    maxAgeMs?: number;
  },
): boolean {
  if (options.authorityEpoch > 1) return false;
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? COLD_START_SHARE_MAX_AGE_MS;
  if (!Number.isFinite(payload.receivedAtMs)) return false;
  const ageMs = nowMs - payload.receivedAtMs;
  return ageMs >= -5_000 && ageMs <= maxAgeMs;
}

/**
 * Combines optional Android `EXTRA_SUBJECT` and `EXTRA_TEXT` into a single composer draft string
 * without duplicating the subject if the text already starts with or includes it.
 */
export function buildSharedDraftText(
  payload: Pick<SharedPayload, 'subject' | 'text'>,
  maxLength = MAX_SHARED_DRAFT_TEXT_CHARS,
): string | undefined {
  const subject = payload.subject?.replace(/\r\n?/g, '\n').trim() ?? '';
  const text = payload.text?.replace(/\r\n?/g, '\n').trim() ?? '';
  let combined = '';
  if (subject && text) {
    combined = text.toLowerCase().includes(subject.toLowerCase()) ? text : `${subject}\n${text}`;
  } else {
    combined = text || subject;
  }
  if (!combined) return undefined;
  if (combined.length <= maxLength) return combined;
  if (maxLength <= 1) return combined.slice(0, Math.max(0, maxLength));
  return `${combined.slice(0, maxLength - 1).trimEnd()}…`;
}

export function subscribeCopilotShareQueue(listener: ShareQueueListener): () => void {
  queueListeners.add(listener);
  return () => {
    queueListeners.delete(listener);
  };
}

/**
 * Stages an incoming Android share payload into the in-memory Co-Pilot intake queue scoped to
 * `authorityEpoch`. Deduplicates by payload ID and evicts oldest entries (cleaning up their cache
 * files) when the queue exceeds `MAX_QUEUED_COPILOT_SHARES`.
 */
export function enqueueCopilotShare(
  payload: SharedPayload,
  authorityEpoch: number | string,
  deleteFile?: (uri: string) => Promise<void>,
): QueuedCopilotShareEntry | null {
  const id = payload.id?.trim();
  if (!id || seenShareIds.has(id)) return null;

  const files = Array.isArray(payload.files)
    ? payload.files.filter((file): file is SharedFileItem =>
        Boolean(file && typeof file.uri === 'string' && file.uri.trim().length > 0),
      )
    : [];
  const text = buildSharedDraftText(payload);
  const skippedCount =
    typeof payload.skippedCount === 'number' && payload.skippedCount > 0
      ? Math.floor(payload.skippedCount)
      : undefined;
  const skippedReason = payload.skippedReason?.trim() || undefined;

  if (files.length === 0 && !text && !skippedCount && !skippedReason) {
    return null;
  }

  recordSeenShareId(id);

  const entry: QueuedCopilotShareEntry = {
    id,
    authorityEpoch: String(authorityEpoch),
    ...(text ? { text } : {}),
    files,
    ...(skippedCount ? { skippedCount } : {}),
    ...(skippedReason ? { skippedReason } : {}),
    receivedAtMs:
      typeof payload.receivedAtMs === 'number' && Number.isFinite(payload.receivedAtMs)
        ? payload.receivedAtMs
        : Date.now(),
  };

  pendingShares.push(entry);
  while (pendingShares.length > MAX_QUEUED_COPILOT_SHARES) {
    const evicted = pendingShares.shift();
    if (evicted) cleanupEntryFiles(evicted, deleteFile);
  }
  emitQueueChange();
  return entry;
}

export function peekCopilotShares(
  authorityEpoch: number | string,
): readonly QueuedCopilotShareEntry[] {
  const expected = String(authorityEpoch);
  return pendingShares.filter((entry) => entry.authorityEpoch === expected);
}

/**
 * Atomically drains queued share entries belonging to `authorityEpoch`.
 */
export function takeCopilotShares(authorityEpoch: number | string): QueuedCopilotShareEntry[] {
  const expected = String(authorityEpoch);
  const taken: QueuedCopilotShareEntry[] = [];
  for (let i = pendingShares.length - 1; i >= 0; i -= 1) {
    const entry = pendingShares[i];
    if (entry && entry.authorityEpoch === expected) {
      taken.unshift(entry);
      pendingShares.splice(i, 1);
    }
  }
  if (taken.length > 0) {
    emitQueueChange();
  }
  return taken;
}

/**
 * Removes a single queued share entry by ID once the target composer has accepted it.
 */
export function removeCopilotShareById(shareId: string): boolean {
  const index = pendingShares.findIndex((entry) => entry.id === shareId);
  if (index < 0) return false;
  pendingShares.splice(index, 1);
  emitQueueChange();
  return true;
}

/**
 * Drops queued share entries belonging to any other authority epoch and deletes their staged cache
 * files so shares from one profile/account can never leak into another.
 */
export function pruneCopilotSharesForAuthority(
  currentAuthorityEpoch: number | string,
  deleteFile?: (uri: string) => Promise<void>,
): void {
  const expected = String(currentAuthorityEpoch);
  let removed = false;
  for (let i = pendingShares.length - 1; i >= 0; i -= 1) {
    const entry = pendingShares[i];
    if (entry && entry.authorityEpoch !== expected) {
      pendingShares.splice(i, 1);
      cleanupEntryFiles(entry, deleteFile);
      removed = true;
    }
  }
  if (removed) {
    emitQueueChange();
  }
}

export function clearCopilotShares(deleteFile?: (uri: string) => Promise<void>): void {
  if (pendingShares.length === 0) return;
  const dropped = pendingShares.splice(0, pendingShares.length);
  for (const entry of dropped) {
    cleanupEntryFiles(entry, deleteFile);
  }
  emitQueueChange();
}

/** Test-only helper to reset both queue and seen-ID deduplication state. */
export function resetCopilotShareIntakeForTests(): void {
  pendingShares.splice(0, pendingShares.length);
  seenShareIds.clear();
  queueListeners.clear();
}

export interface StageSharedEntriesResult {
  attachedCount: number;
  appliedText?: string;
  notice?: string;
}

/**
 * Reads queued shared files from cache, validates them against active session multimodal
 * capabilities and remaining attachment slots, attaches valid items, applies optional shared text,
 * and cleans up non-image or rejected cache temp files.
 */
export async function stageSharedEntriesForComposer(params: {
  entries: readonly QueuedCopilotShareEntry[];
  capabilities: NativeMultimodalCapabilities;
  existingAttachmentCount: number;
  getFileSize: (uri: string) => Promise<number | null>;
  readAsBase64: (uri: string) => Promise<string>;
  deleteFile: (uri: string) => Promise<void>;
  onAttach: (payload: PickedAttachmentPayload) => void;
  onApplyDraft: (text: string) => void;
  onNotice?: (message: string) => void;
  shouldContinue?: () => boolean;
  onEntryAccepted?: (entryId: string) => void;
}): Promise<StageSharedEntriesResult> {
  let remaining = remainingAttachmentSlots(params.existingAttachmentCount);
  let attachedCount = 0;
  const textParts: string[] = [];
  const notices: string[] = [];
  const canContinue = () => (params.shouldContinue ? params.shouldContinue() : true);

  for (const entry of params.entries) {
    if (!canContinue()) break;

    const entryPayloads: PickedAttachmentPayload[] = [];
    const entryNotices: string[] = [];
    const filesToDeleteOnAccept: string[] = [];
    let entryRemaining = remaining;

    if (entry.skippedReason) {
      entryNotices.push(entry.skippedReason);
    } else if (entry.skippedCount && entry.skippedCount > 0) {
      entryNotices.push(`${entry.skippedCount} shared file(s) could not be attached.`);
    }

    for (const file of entry.files) {
      if (!canContinue()) break;

      if (entryRemaining <= 0) {
        entryNotices.push(
          `At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message; extra shared files were skipped.`,
        );
        filesToDeleteOnAccept.push(file.uri);
        continue;
      }

      try {
        const outcome = await readPickedAttachmentAsset({
          uri: file.uri,
          fileName: file.filename,
          mimeType: file.mimeType,
          byteLength: file.byteLength > 0 ? file.byteLength : null,
          fallbackPrefix: 'shared',
          capabilities: params.capabilities,
          // Defer temp deletion until the composer actually accepts this entry so a mid-read
          // unmount never destroys cache files for an entry retained in the queue.
          deleteNonImageTempFile: false,
          getFileSize: params.getFileSize,
          readAsBase64: params.readAsBase64,
          deleteFile: params.deleteFile,
        });
        if (outcome.payload) {
          entryPayloads.push(outcome.payload);
          entryRemaining -= 1;
          if (!outcome.payload.previewUri) {
            filesToDeleteOnAccept.push(file.uri);
          }
        } else if (outcome.error) {
          entryNotices.push(outcome.error);
          filesToDeleteOnAccept.push(file.uri);
        }
      } catch (cause) {
        entryNotices.push(cause instanceof Error ? cause.message : String(cause));
        filesToDeleteOnAccept.push(file.uri);
      }
    }

    // If the target composer unmounted or switched sessions mid-read, leave this entry queued.
    if (!canContinue()) break;

    for (const payload of entryPayloads) {
      params.onAttach(payload);
      attachedCount += 1;
    }
    remaining = entryRemaining;

    if (entry.text?.trim()) {
      const trimmed = entry.text.trim();
      textParts.push(trimmed);
      params.onApplyDraft(trimmed);
    }

    for (const message of entryNotices) {
      notices.push(message);
    }

    params.onEntryAccepted?.(entry.id);

    for (const uri of filesToDeleteOnAccept) {
      await params.deleteFile(uri);
    }
  }

  const appliedText = textParts.length > 0 ? textParts.join('\n\n') : undefined;
  const notice = notices[0];
  if (notice && canContinue()) {
    params.onNotice?.(notice);
  }

  return {
    attachedCount,
    ...(appliedText ? { appliedText } : {}),
    ...(notice ? { notice } : {}),
  };
}
