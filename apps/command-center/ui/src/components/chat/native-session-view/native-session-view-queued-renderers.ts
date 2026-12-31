import { html, type TemplateResult } from 'lit';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';
import {
  canSteerAllQueuedFollowUps,
  type NativeOutboxItem,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { createLazyViewRegistry } from '../../../utils/lazy-views.js';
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

const attachmentsLazy = createLazyViewRegistry({
  row: {
    label: 'Queued attachments',
    tagName: 'native-queued-attachments',
    load: () => import('../native-queued-attachments.js'),
  },
});

/**
 * Loaded with the first queued file. Without it, or when an older host cannot give back a file
 * this tab no longer holds, the row keeps the attachment count.
 */
function renderQueuedAttachments(
  host: NativeSessionViewState,
  { attachments = [], attachmentsReadable }: NativeQueuedFollowUp,
): TemplateResult | undefined {
  const held = attachments.every((each) => host.sentAttachmentPreviews.has(each.attachmentId));
  if (!attachmentsReadable && !held) return undefined;
  const { status } = attachmentsLazy.getState('row');
  // Another pane may have started the load: each one still redraws itself when it ends.
  if (status === 'idle' || status === 'loading')
    void attachmentsLazy.ensure('row').then(() => host.requestUpdate());
  if (status !== 'loaded') return undefined;
  return html`<native-queued-attachments
    data-testid="native-queued-attachment-list"
    .view=${host}
    .items=${attachments}
  ></native-queued-attachments>`;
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
    renderAttachments: (item) => renderQueuedAttachments(host, item),
  });
}
