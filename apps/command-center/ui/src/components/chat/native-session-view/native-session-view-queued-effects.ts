import {
  Methods,
  type NativeCommandReceipt,
  type NativeSessionEditQueuedResult,
  type NativeSessionInfo,
  type NativeSessionSteerAllQueuedResult,
} from '@farmslot/protocol';
import type { NativeQueuedFollowUp } from '@farmslot/protocol/native-session-models/queued-followups';

import { safeLsSet } from '../../../utils/storage.js';
import type { QueuedFollowUpEditState } from '../native-queued-controls-ui.js';
import type { NativeSessionApi } from '../native-workspace.js';

import { updateQueuedCommandText } from './native-session-view-sent-commands.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

export interface QueuedEffectsHost {
  api: NativeSessionApi;
  session?: NativeSessionInfo;
  connected: boolean;
  inputAllowed: boolean;
  busy: boolean;
  error: string;
  revision: number;
  receipts: NativeCommandReceipt[];
  localCommand?: LocalCommand;
  queuedCommands: LocalCommand[];
  worker?: NativeSessionViewState['worker'];
  workerControl?: NativeSessionViewState['workerControl'];
  queuedEdit?: NativeSessionViewState['queuedEdit'];
  steeringAllRevision?: number;
  renderRoot?: HTMLElement | DocumentFragment | ShadowRoot | null | undefined;
  updateComplete?: Promise<boolean>;
  sessionKey(suffix: string): string;
  schedule(delay?: number): void;
}

export function activeQueuedEdit(host: QueuedEffectsHost): QueuedFollowUpEditState | undefined {
  const edit = host.queuedEdit;
  if (!edit || edit.revision !== host.revision) return undefined;
  return edit;
}

export function isSteeringAllQueued(host: QueuedEffectsHost): boolean {
  return host.steeringAllRevision !== undefined && host.steeringAllRevision === host.revision;
}

export function startQueuedEdit(host: QueuedEffectsHost, item: NativeQueuedFollowUp): void {
  if (!item.inlineEditable || !host.session || !host.connected || !host.inputAllowed) return;
  host.queuedEdit = {
    revision: host.revision,
    commandId: item.commandId,
    draft: item.text ?? '',
    saving: false,
    error: '',
  };
  void host.updateComplete?.then(() => {
    const input = host.renderRoot?.querySelector<HTMLTextAreaElement>(
      '[data-testid="native-queued-edit-input"]',
    );
    input?.focus();
    if (input) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
  });
}

export function updateQueuedEditDraft(host: QueuedEffectsHost, draft: string): void {
  const current = activeQueuedEdit(host);
  if (!current || current.saving) return;
  host.queuedEdit = { ...current, revision: host.revision, draft, error: '' };
}

export function cancelQueuedEdit(host: QueuedEffectsHost): void {
  host.queuedEdit = undefined;
}

export async function saveQueuedEdit(host: QueuedEffectsHost): Promise<void> {
  const current = activeQueuedEdit(host);
  const session = host.session;
  if (!current || current.saving || !session || !host.connected || !host.inputAllowed) return;
  const text = current.draft;
  if (!text.trim()) {
    host.queuedEdit = { ...current, revision: host.revision, error: 'Message cannot be empty.' };
    return;
  }
  const revision = host.revision;
  host.queuedEdit = { ...current, revision, saving: true, error: '' };
  try {
    const result = await host.api.request<NativeSessionEditQueuedResult>(
      Methods.NATIVE_SESSION_EDIT_QUEUED,
      {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        commandId: current.commandId,
        text,
      },
    );
    if (revision !== host.revision) return;
    if (host.localCommand?.commandId === current.commandId) {
      const { editedText: _previous, ...original } = host.localCommand;
      const updatedLocal = { ...original, text };
      host.localCommand = updatedLocal;
      safeLsSet(host.sessionKey(`command:${updatedLocal.sessionId}`), JSON.stringify(updatedLocal));
    }
    updateQueuedCommandText(host, current.commandId, text);
    if (result?.receipt) {
      host.receipts = host.receipts.map((entry) =>
        entry.commandId === result.receipt.commandId ? result.receipt : entry,
      );
    }
    host.queuedEdit = undefined;
  } catch (error) {
    if (revision !== host.revision) return;
    const message = error instanceof Error ? error.message : String(error);
    const stillQueued = host.receipts.some(
      (entry) => entry.commandId === current.commandId && entry.queued && !entry.submitted,
    );
    if (stillQueued) {
      host.queuedEdit = { ...current, revision, saving: false, error: message };
    } else {
      host.queuedEdit = undefined;
      host.error = message;
    }
  } finally {
    host.schedule(0);
  }
}

export async function steerAllQueuedFollowUps(
  host: QueuedEffectsHost,
  items: readonly NativeQueuedFollowUp[],
): Promise<void> {
  const session = host.session;
  if (
    !session ||
    !host.connected ||
    !host.inputAllowed ||
    host.busy ||
    isSteeringAllQueued(host) ||
    items.length < 2
  ) {
    return;
  }
  const revision = host.revision;
  host.steeringAllRevision = revision;
  host.error = '';
  host.queuedEdit = undefined;
  try {
    await host.api.request<NativeSessionSteerAllQueuedResult>(
      Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
      {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        commandIds: items.map((item) => item.commandId),
      },
    );
  } catch (error) {
    if (revision === host.revision) {
      host.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (host.steeringAllRevision === revision) host.steeringAllRevision = undefined;
    host.schedule(0);
  }
}

export async function clearAllQueuedFollowUps(
  host: QueuedEffectsHost,
  items: readonly NativeQueuedFollowUp[],
): Promise<void> {
  const session = host.session;
  if (!session || !host.connected || !host.inputAllowed || host.busy || isSteeringAllQueued(host)) {
    return;
  }
  const targets = items.filter((item) => item.cancelable);
  if (!targets.length) return;
  const revision = host.revision;
  host.busy = true;
  host.error = '';
  host.queuedEdit = undefined;
  try {
    // Cancel in reverse FIFO order so an active turn finishing mid-loop cannot prematurely pick a later item.
    for (const item of [...targets].reverse()) {
      await host.api.request(Methods.NATIVE_SESSION_CANCEL, {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        commandId: item.commandId,
        ...(host.worker ? { worker: host.workerControl } : {}),
      });
    }
  } catch (error) {
    if (revision === host.revision) {
      host.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (revision === host.revision) host.busy = false;
    host.schedule(0);
  }
}
