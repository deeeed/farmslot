import type { NativeStructuredResult } from '../recipe/pipeline-visual-judgments.js';

import type { NativeChatAttachmentRef } from './native-attachment.js';

export type NativeCommandState = 'pending' | 'unknown' | 'accepted' | 'failed' | 'completed';

export interface NativeCommandReceipt {
  generation: string;
  commandId: string;
  state: NativeCommandState;
  submitted: boolean;
  accepted: boolean;
  queued?: boolean;
  /** Added to the running turn; it completes with that turn. */
  steered?: true;
  /** `cancelled`: removed from the queue by `native.session.cancel` or `native.session.steerAllQueued` before submission. */
  outcome?: 'completed' | 'failed' | 'interrupted' | 'cancelled';
  /** Set when cancelled as part of `native.session.steerAllQueued`, naming the combined steer command. */
  mergedIntoCommandId?: string;
  structuredResult?: NativeStructuredResult;
  /**
   * Bounded preview of the queued prompt text (up to 4 KiB UTF-8).
   * Populated only while actively queued and unsubmitted so settled receipts stay compact.
   */
  text?: string;
  /** True when `text` was truncated to fit the queued receipt preview budget. */
  textTruncated?: boolean;
  /** Count of queued attachments (> 0), populated only while actively queued and unsubmitted. */
  attachmentCount?: number;
  /**
   * What each queued attachment is, at most `NATIVE_ATTACHMENT_MAX_COUNT`, populated with
   * `attachmentCount`. Absent on older hosts. The bytes come from `native.session.attachment.read`.
   */
  attachmentRefs?: NativeChatAttachmentRef[];
}
