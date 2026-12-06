import type {
  RoadmapItem,
  RoadmapPromotionDraftGetResult,
  RoadmapPromotionDraftListResult,
  RoadmapPromotionDraftSaveResult,
  RoadmapPromptGetResult,
  RoadmapRefinementSessionGetResult,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { tagsFromInput } from '../../shared/planning-badges.js';
import { readStored } from '../../shared/read-current.js';
import {
  parsePromotionDraftAttachment,
  type PromotionDraft,
  type PromotionDraftAttachment,
  promotionDraftAttachment,
} from '../roadmap-panel-model.js';

import { getSelectedRoadmapItem } from './selection-model.js';
import type { RoadmapPanelHost } from './types.js';

export async function loadRefinementSessionStatus(
  host: RoadmapPanelHost,
  item: RoadmapItem,
): Promise<void> {
  if (host._refinementSessionLoading === item.id) return;
  host._refinementSessionLoading = item.id;
  try {
    const applyStored = (result: RoadmapRefinementSessionGetResult) => {
      if (getSelectedRoadmapItem(host)?.id !== item.id) return;
      host._existingRefinementSession = result;
    };
    applyStored(
      await readStored<RoadmapRefinementSessionGetResult>(
        resourceQuery<RoadmapRefinementSessionGetResult>(Methods.ROADMAP_REFINEMENT_SESSION_GET, {
          itemId: item.id,
        }),
        applyStored,
      ),
    );
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    if (host._refinementSessionLoading === item.id) host._refinementSessionLoading = '';
  }
}

export async function loadPromotionDraftAttachments(
  host: RoadmapPanelHost,
  item: RoadmapItem,
): Promise<void> {
  if (host._promotionDraftAttachmentLoading === item.id) return;
  host._promotionDraftAttachmentLoading = item.id;
  try {
    const listed = await gateway.request<RoadmapPromotionDraftListResult>(
      Methods.ROADMAP_PROMOTION_DRAFT_LIST,
      { itemId: item.id },
    );
    if (!listed.drafts.length) return;
    const loaded = await Promise.all(
      listed.drafts.map((draft) =>
        gateway.request<RoadmapPromotionDraftGetResult>(Methods.ROADMAP_PROMOTION_DRAFT_GET, {
          path: draft.path,
        }),
      ),
    );
    if (getSelectedRoadmapItem(host)?.id !== item.id) return;
    host._promotionDraftAttachments = loaded.map((draft) => ({
      filename: draft.filename,
      virtualPath: draft.path,
      content: draft.content,
      contentHash: draft.contentHash,
    }));
    host._promotionDrafts = loaded.map((draft) =>
      parsePromotionDraftAttachment(draft.path, draft.content),
    );
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    if (host._promotionDraftAttachmentLoading === item.id) {
      host._promotionDraftAttachmentLoading = '';
    }
  }
}

export async function loadPromptPreview(host: RoadmapPanelHost, promptPath: string): Promise<void> {
  if (host._promptPreviewLoading === promptPath || host._promptPreviews[promptPath]) return;
  host._promptPreviewLoading = promptPath;
  try {
    const result = await gateway.request<RoadmapPromptGetResult>(Methods.ROADMAP_PROMPT_GET, {
      path: promptPath,
    });
    host._promptPreviews = {
      ...host._promptPreviews,
      [result.path]: {
        absolutePath: result.absolutePath,
        content: result.content,
      },
    };
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    if (host._promptPreviewLoading === promptPath) host._promptPreviewLoading = '';
  }
}

export function openPromptViewer(host: RoadmapPanelHost, promptPath: string): void {
  host._promptViewerPath = promptPath;
  host._promptViewerMode = 'raw';
  if (!host._promptPreviews[promptPath]) void loadPromptPreview(host, promptPath);
}

export function openPromotionAttachmentViewer(
  host: RoadmapPanelHost,
  attachment: PromotionDraftAttachment,
): void {
  host._promotionAttachmentViewer = attachment;
  host._promptViewerMode = 'markdown';
}

export function promotionAttachmentsForItem(
  host: RoadmapPanelHost,
  item: RoadmapItem,
): PromotionDraftAttachment[] {
  return host._promotionDraftAttachments.length
    ? host._promotionDraftAttachments
    : host._promotionDrafts.map((draft, index) =>
        promotionDraftAttachment(item, draft, index, tagsFromInput(host._editTags)),
      );
}

export function promotionDraftMarkdown(spec: PromotionDraft, index: number): string {
  return [
    `# ${spec.title || `Draft ${index + 1}`}`,
    '',
    `Project: ${spec.project || '(unassigned)'}`,
    '',
    spec.body || '(empty draft)',
  ].join('\n');
}

export function promotionDraftContent(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  spec: PromotionDraft,
  index: number,
): string {
  return promotionDraftAttachment(item, spec, index, tagsFromInput(host._editTags)).content;
}

export function promotionDraftAttachmentChanged(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  spec: PromotionDraft,
  index: number,
): boolean {
  const attachment = host._promotionDraftAttachments[index];
  if (!attachment) return false;
  return promotionDraftContent(host, item, spec, index) !== attachment.content;
}

export async function savePromotionDraftAttachment(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  index: number,
): Promise<void> {
  const spec = host._promotionDrafts[index];
  const attachment = host._promotionDraftAttachments[index];
  if (!spec || !attachment) return;
  host._busy = `promotion-draft-save-${index}`;
  host._error = '';
  host._message = '';
  try {
    const result = await gateway.request<RoadmapPromotionDraftSaveResult>(
      Methods.ROADMAP_PROMOTION_DRAFT_SAVE,
      {
        path: attachment.virtualPath,
        content: promotionDraftContent(host, item, spec, index),
        ...(attachment.contentHash ? { expectedHash: attachment.contentHash } : {}),
      },
    );
    host._promotionDraftAttachments = host._promotionDraftAttachments.map((candidate, i) =>
      i === index
        ? {
            filename: result.filename,
            virtualPath: result.path,
            content: result.content,
            contentHash: result.contentHash,
          }
        : candidate,
    );
    host._promotionDrafts = host._promotionDrafts.map((candidate, i) =>
      i === index ? parsePromotionDraftAttachment(result.path, result.content) : candidate,
    );
    host._message = `Saved draft attachment: ${result.filename}`;
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}
