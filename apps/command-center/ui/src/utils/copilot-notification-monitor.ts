import {
  CopilotConversationAlertTracker as SharedCopilotAlertTracker,
  type CopilotConversationSnapshotInput,
} from '@farmslot/protocol';

import { cachedPersistedCardReceipts } from './native-session-card-receipts.js';

export { subscribeCardReceiptListeners } from './native-session-card-receipts.js';
export { type CopilotAlertEvent, type CopilotConversationSnapshotInput } from '@farmslot/protocol';

/** The shared tracker, closing cards against this browser's card receipts (Dismiss, Send). */
export class CopilotConversationAlertTracker extends SharedCopilotAlertTracker {
  override needsAttention(snapshot: CopilotConversationSnapshotInput): boolean {
    return super.needsAttention(snapshot, cachedPersistedCardReceipts());
  }
}
