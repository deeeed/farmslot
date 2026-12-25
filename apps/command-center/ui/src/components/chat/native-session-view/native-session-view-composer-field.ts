import { NATIVE_ATTACHMENT_MAX_COUNT } from '@farmslot/protocol';

import type { InlineTokenComposer } from '../inline-token-composer.js';
import type { TokenActionDetail, TokensChangedDetail } from '../inline-token-composer.js';
import { placeDraftTokens } from '../inline-token-draft.js';
import type { DraftNativeAttachment } from '../native-attachments.js';
import {
  discardDraftAttachments,
  draftAttachmentsKey,
  putDraftAttachments,
} from '../native-draft-attachments-store.js';
import { splitDraftItems } from '../native-pasted-text.js';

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
