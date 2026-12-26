import { NATIVE_ATTACHMENT_MAX_COUNT, type NativeSessionInfo } from '@farmslot/protocol';

import type { InlineTokenComposer } from '../inline-token-composer.js';
import type { TokenActionDetail, TokensChangedDetail } from '../inline-token-composer.js';
import { composeDraftMessage, orderDraftItems, placeDraftTokens } from '../inline-token-draft.js';
import type { DraftNativeAttachment } from '../native-attachments.js';
import {
  discardDraftAttachments,
  draftAttachmentsKey,
  patchDraftAttachment,
  putDraftAttachments,
} from '../native-draft-attachments-store.js';
import { commentDraftItem, splitDraftItems } from '../native-pasted-text.js';

import { applyMessageContextPrefix } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** The message box of the open conversation, or of the New Chat form. */
export function composerField(
  host: NativeSessionViewState,
  forNewSession: boolean,
): InlineTokenComposer | null {
  return (
    host.renderRoot?.querySelector<InlineTokenComposer>(
      `[data-testid="${forNewSession ? 'native-prompt' : 'native-message'}"]`,
    ) ?? null
  );
}

export const composerItems = (host: NativeSessionViewState, forNewSession: boolean) =>
  (forNewSession ? host.newSessionAttachments : host.draftAttachments) ?? [];

/** What the message box shows: the draft with every held item in it. */
export function composerDraft(host: NativeSessionViewState, forNewSession: boolean): string {
  return placeDraftTokens(
    forNewSession ? host.prompt : host.draft,
    composerItems(host, forNewSession),
  );
}

/** Holds new items and puts their chips at the caret; without a box they join the draft's end. */
export function addComposerItems(
  host: NativeSessionViewState,
  added: readonly DraftNativeAttachment[],
  forNewSession: boolean,
): void {
  const field = composerField(host, forNewSession);
  putDraftAttachments(draftAttachmentsKey(host, forNewSession), added);
  if (!field) return;
  field.items = composerItems(host, forNewSession);
  field.insertItems(added.map((item) => item.attachmentId));
}

/** Swaps an item for text where it stands, by hand of the preview dialog. */
export function replaceComposerItem(
  host: NativeSessionViewState,
  id: string,
  text: string,
  forNewSession: boolean,
): void {
  const field = composerField(host, forNewSession);
  if (field) field.replaceItem(id, text);
  else discardDraftAttachments(draftAttachmentsKey(host, forNewSession), id);
}

/** Rewrites the note of a diff comment; its chip stays where it is. */
export function editComposerComment(
  host: NativeSessionViewState,
  id: string,
  note: string,
  forNewSession: boolean,
): void {
  const comment = composerItems(host, forNewSession).find((i) => i.attachmentId === id)?.comment;
  if (!comment || !note.trim()) return;
  patchDraftAttachment(
    draftAttachmentsKey(host, forNewSession),
    id,
    commentDraftItem({ ...comment, note: note.trim() }, id),
  );
}

export function handleTokensChanged(
  host: NativeSessionViewState,
  { removed, restored }: TokensChangedDetail,
  forNewSession: boolean,
): void {
  const key = draftAttachmentsKey(host, forNewSession);
  for (const id of removed) discardDraftAttachments(key, id);
  if (!restored.length) return;
  const existingFiles = splitDraftItems(composerItems(host, forNewSession)).files.length;
  let remainingFileSlots = Math.max(0, NATIVE_ATTACHMENT_MAX_COUNT - existingFiles);
  const accepted: DraftNativeAttachment[] = [];
  const rejectedIds: string[] = [];
  for (const item of restored) {
    if (item.pastedText === undefined) {
      if (remainingFileSlots <= 0) {
        rejectedIds.push(item.attachmentId);
        continue;
      }
      remainingFileSlots -= 1;
    }
    accepted.push({
      ...item,
      // Removing it revoked the preview.
      previewUrl: item.previewUrl && URL.createObjectURL(item.file),
      ...(item.status === 'uploading' && !item.stored ? { status: 'pending', progress: 0 } : {}),
    });
  }
  if (accepted.length) putDraftAttachments(key, accepted);
  if (rejectedIds.length) {
    composerField(host, forNewSession)?.dropItems(rejectedIds);
    host.error = `At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message.`;
  }
}

export function handleTokenAction(
  host: NativeSessionViewState,
  { id, action }: TokenActionDetail,
  retry: (id: string) => void,
): void {
  if (action === 'open') host.pastePreviewId = id;
  else retry(id);
}

/** Resolves ordered attachments and composed first prompt for New Chat or Resume. */
export function resolveCreateDraft(
  host: NativeSessionViewState,
  resume?: NativeSessionInfo,
  resumeDraft?: { text: string; attachments?: DraftNativeAttachment[] },
): {
  items: DraftNativeAttachment[];
  pendingNewAttachments: DraftNativeAttachment[];
  firstPrompt: string;
} | null {
  const held = resume ? (resumeDraft?.attachments ?? []) : (host.newSessionAttachments ?? []);
  if (held.some((item) => item.stored)) {
    host.error = 'Wait for restored attachments, or remove the ones that could not be read back.';
    return null;
  }
  const items = orderDraftItems(resume ? (resumeDraft?.text ?? '') : host.prompt, held);
  const pendingNewAttachments = splitDraftItems(items).files;
  // A resume's text already holds its pastes and reply. Files are still tokens in both.
  const firstPrompt = resume
    ? (resumeDraft?.text ?? '')
    : applyMessageContextPrefix(host, composeDraftMessage({ draft: host.prompt, items }));
  return { items, pendingNewAttachments, firstPrompt };
}
