import { loadDraftFiles, readDraftFile, saveDraftFiles } from './composer-file-storage.js';
import type { DraftNativeAttachment } from './native-attachments.js';
import { loadPastes, savePastes } from './native-pasted-text.js';

/**
 * Unsent composer attachments, which this module owns and every view mirrors. A reload reads pasted
 * text back from localStorage at once and files from IndexedDB a moment later.
 * A preview URL is revoked only when its attachment is removed, its session is closed, or, once
 * sent, when the view drops the sent copy.
 */
const drafts = new Map<string, readonly DraftNativeAttachment[]>();
const boundHosts = new Set<DraftAttachmentsHost>();

export interface DraftAttachmentsHost {
  selectedId: string;
  draft: string;
  draftAttachments: DraftNativeAttachment[];
  newSessionAttachments: DraftNativeAttachment[];
  sentAttachmentPreviews?: Map<string, string>;
  isConnected: boolean;
  key(suffix: string): string;
  sessionKey(suffix: string): string;
}

/** Storage key beside the matching draft text; empty while no session is selected. */
export function draftAttachmentsKey(host: DraftAttachmentsHost, forNewSession: boolean): string {
  if (forNewSession) return host.key('new-attachments');
  return host.selectedId ? host.sessionKey(`draft-attachments:${host.selectedId}`) : '';
}

function mirror(host: DraftAttachmentsHost): void {
  host.draftAttachments = [...readDraftAttachments(draftAttachmentsKey(host, false))];
  host.newSessionAttachments = [...readDraftAttachments(draftAttachmentsKey(host, true))];
}

/** Loads the attachments of the conversation the view now shows. */
export function restoreDraftAttachments(host: DraftAttachmentsHost): void {
  mirror(host);
}

/** Keeps a mounted view in step with uploads, removals and sends made through another view. */
export function bindDraftAttachments(host: DraftAttachmentsHost): void {
  boundHosts.add(host);
  mirror(host);
}

/** Unmounting drops the mirror's subscription only; the drafts and their previews stay. */
export function unbindDraftAttachments(host: DraftAttachmentsHost): void {
  boundHosts.delete(host);
}

export function readDraftAttachments(key: string): readonly DraftNativeAttachment[] {
  if (!key) return [];
  let items = drafts.get(key);
  if (!items) {
    const files = loadDraftFiles(key);
    drafts.set(key, (items = [...loadPastes(key), ...files]));
    for (const file of files) void restoreFile(key, file);
  }
  return items;
}

async function restoreFile(key: string, item: DraftNativeAttachment): Promise<void> {
  const restored = await readDraftFile(key, item);
  // It may have moved to another conversation meanwhile, or been removed.
  for (const [holder, items] of drafts) {
    if (items.some((held) => held.attachmentId === item.attachmentId && held.stored)) {
      patchDraftAttachment(holder, item.attachmentId, restored);
      return;
    }
  }
  if (restored.previewUrl) URL.revokeObjectURL(restored.previewUrl);
}

export function updateDraftAttachments(
  key: string,
  update: (items: readonly DraftNativeAttachment[]) => readonly DraftNativeAttachment[],
  options?: { keepStoredFiles?: boolean },
): void {
  if (!key) return;
  const previous = readDraftAttachments(key);
  const next = update(previous);
  drafts.set(key, next);
  savePastes(key, next);
  if (!options?.keepStoredFiles) saveDraftFiles(key, previous, next);
  for (const host of boundHosts) {
    if (draftAttachmentsKey(host, false) === key) host.draftAttachments = [...next];
    if (draftAttachmentsKey(host, true) === key) host.newSessionAttachments = [...next];
  }
}

export function patchDraftAttachment(
  key: string,
  attachmentId: string,
  patch: Partial<DraftNativeAttachment>,
): void {
  updateDraftAttachments(key, (items) =>
    items.map((item) => (item.attachmentId === attachmentId ? { ...item, ...patch } : item)),
  );
}

/** Adds attachments, replacing any with the same id. */
export function putDraftAttachments(key: string, added: readonly DraftNativeAttachment[]): void {
  const ids = new Set(added.map((item) => item.attachmentId));
  updateDraftAttachments(key, (items) => [
    ...items.filter((item) => !ids.has(item.attachmentId)),
    ...added,
  ]);
}

/** Shows text returned with its attachments in any other view of them that has no text yet. */
export function showRecoveredDraft(key: string, text: string): void {
  for (const host of boundHosts) {
    if (draftAttachmentsKey(host, false) === key && !host.draft) host.draft = text;
  }
}

/** Clears text from any mounted view that reopened a resuming conversation mid-upload. */
export function clearRecoveredDraft(key: string, text: string): void {
  for (const host of boundHosts) {
    if (draftAttachmentsKey(host, false) === key && host.draft === text) host.draft = '';
  }
}

/** Takes attachments out of the composer without revoking previews: the caller now owns them. */
export function releaseDraftAttachments(
  key: string,
  released: readonly Pick<DraftNativeAttachment, 'attachmentId'>[],
  options?: { keepStoredFiles?: boolean },
): void {
  const ids = new Set(released.map((item) => item.attachmentId));
  updateDraftAttachments(
    key,
    (items) => items.filter((item) => !ids.has(item.attachmentId)),
    options,
  );
}

function revokePreviews(items: readonly DraftNativeAttachment[]): void {
  for (const item of items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
}

/** Removes attachments for good and revokes their previews; without an id, all of them. */
export function discardDraftAttachments(key: string, attachmentId?: string): void {
  const discarded = readDraftAttachments(key).filter(
    (item) => !attachmentId || item.attachmentId === attachmentId,
  );
  releaseDraftAttachments(key, discarded);
  revokePreviews(discarded);
}

/** Hands sent previews to the timeline, or revokes them when the view is already gone. */
export function keepSentPreviews(
  host: DraftAttachmentsHost,
  items: readonly DraftNativeAttachment[],
): void {
  if (!host.isConnected) {
    revokePreviews(items);
    return;
  }
  for (const item of items) {
    if (item.previewUrl) {
      (host.sentAttachmentPreviews ??= new Map()).set(item.attachmentId, item.previewUrl);
    }
  }
}
