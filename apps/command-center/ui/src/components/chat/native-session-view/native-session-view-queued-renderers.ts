import { html, nothing, type TemplateResult } from 'lit';

import { Methods, type NativeChatAttachmentRef, type NativeSessionInfo } from '@farmslot/protocol';
import {
  canSteerAllQueuedFollowUps,
  type NativeOutboxItem,
} from '@farmslot/protocol/native-session-models/queued-followups';

import {
  type NativeQueuedFollowUp,
  renderQueuedFollowUpsStrip,
} from '../native-composer-actions.js';

import { runSessionAction } from './native-session-view-action-effects.js';
import { cancelQueuedFollowUp } from './native-session-view-composer-effects.js';
import { dismissPendingCommand, retryPendingCommand } from './native-session-view-outbox.js';
import {
  activeQueuedEdit,
  cancelQueuedEdit,
  clearAllQueuedFollowUps,
  isSteeringAllQueued,
  saveQueuedEdit,
  startQueuedEdit,
  steerAllQueuedFollowUps,
  updateQueuedEditDraft,
} from './native-session-view-queued-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** Loaded with the first queued file; until then, or if it cannot load, the count pill shows. */
function renderQueuedAttachments(
  host: NativeSessionViewState,
  attachments: readonly NativeChatAttachmentRef[],
  fallback: TemplateResult | typeof nothing,
): TemplateResult {
  void import('../native-queued-attachments.js');
  return html`<native-queued-attachments
    data-testid="native-queued-attachment-list"
    .view=${host}
    .items=${attachments}
    >${fallback}</native-queued-attachments
  >`;
}

/** The follow-ups the host holds, then the messages still on their way to it. */
export function renderSessionQueue(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  items: readonly NativeQueuedFollowUp[],
  outbox: readonly NativeOutboxItem[],
  canStop: boolean,
) {
  return renderQueuedFollowUpsStrip({
    items,
    outbox,
    disabled: !host.connected || !host.inputAllowed || host.busy,
    steeringAll: isSteeringAllQueued(host),
    editState: activeQueuedEdit(host),
    onCancel: (item) => void cancelQueuedFollowUp(host, item),
    onSteer: canStop
      ? () => void runSessionAction(host, Methods.NATIVE_SESSION_INTERRUPT)
      : undefined,
    onEditStart: (item) => startQueuedEdit(host, item),
    onEditDraftChange: (draft) => updateQueuedEditDraft(host, draft),
    onEditSave: () => void saveQueuedEdit(host),
    onEditCancel: () => cancelQueuedEdit(host),
    onSteerAll: canSteerAllQueuedFollowUps(session, items, host.requests)
      ? (targets) => void steerAllQueuedFollowUps(host, targets)
      : undefined,
    onClearAll: (targets) => void clearAllQueuedFollowUps(host, targets),
    onRetry: (commandId) => void retryPendingCommand(host, commandId),
    onDismiss: (commandId) => dismissPendingCommand(host, commandId),
    renderAttachments: (attachments, fallback) =>
      renderQueuedAttachments(host, attachments, fallback),
  });
}
