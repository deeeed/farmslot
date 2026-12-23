import {
  CopilotConversationAlertTracker as SharedCopilotAlertTracker,
  type CopilotConversationSnapshotInput,
} from '@farmslot/protocol';

import { followSessionCardReceipts } from './native-card-receipt-sync.js';
import {
  cachedPersistedCardReceipts,
  subscribeCardReceiptListeners,
} from './native-session-card-receipts.js';

export { type CopilotAlertEvent, type CopilotConversationSnapshotInput } from '@farmslot/protocol';

/** The shared tracker, closing cards against this browser's card receipts (Dismiss, Send). */
export class CopilotConversationAlertTracker extends SharedCopilotAlertTracker {
  private last?: CopilotConversationSnapshotInput;

  /** `onReceipt` gets the attention left by a receipt from any chat view, until `reset`. */
  constructor(onReceipt?: (needsAttention: boolean) => void) {
    super();
    if (onReceipt)
      subscribeCardReceiptListeners(() => {
        if (this.last) onReceipt(this.needsAttention(this.last));
      });
  }

  override needsAttention(snapshot: CopilotConversationSnapshotInput): boolean {
    this.last = snapshot;
    return super.needsAttention(snapshot, cachedPersistedCardReceipts());
  }

  /** The Co-Pilot's receipts from other devices, also while no chat view is open. */
  readonly followReceipts = followSessionCardReceipts;

  override reset(): void {
    this.last = undefined;
    super.reset();
  }
}
