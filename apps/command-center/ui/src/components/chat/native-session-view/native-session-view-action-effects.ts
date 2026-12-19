import {
  Methods,
  type NativeApprovalMode,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionRenameResult,
  type NativeSessionResponse,
  normalizeNativeSessionName,
} from '@farmslot/protocol';

import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { safeLsGet, safeLsSet } from '../../../utils/storage.js';
import { discardDraftAttachments, draftAttachmentsKey } from '../native-draft-attachments-store.js';
import { buildCompactSlashPrompt } from '../native-slash-commands.js';

import { sendInteractiveReply } from './native-session-view-card-attachment-effects.js';
import { refreshConflictingApprovalHistory } from './native-session-view-history-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

function applyConfirmedApprovalMode(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  confirmed: NativeSessionInfo,
  approvalMode: NativeApprovalMode,
  revision: number,
  subscriptionId: string | undefined,
): void {
  const current = host.session;
  const history = host.historyObservation.data;
  if (
    confirmed.state !== 'idle' ||
    session.id !== confirmed.id ||
    session.executionNodeId !== confirmed.executionNodeId ||
    session.generation !== confirmed.generation ||
    (current && current.generation !== confirmed.generation)
  ) {
    return;
  }
  const currentHistory = host.historyCurrent && history;
  const currentSubscriptionId = host.historyObservation.subscriptionId;
  if (
    currentHistory &&
    current &&
    !current.approvalModePending &&
    current.approvalMode === confirmed.approvalMode
  ) {
    return;
  }
  if (
    !currentHistory ||
    current?.state !== 'idle' ||
    currentSubscriptionId !== subscriptionId ||
    (current !== session && current.approvalModePending !== approvalMode)
  ) {
    host.approvalAcknowledgement = { revision, subscriptionId, confirmed };
    refreshConflictingApprovalHistory(host);
    return;
  }
  // Keep the rendered history coherent until the active stream delivers the confirmation.
  const updated: NativeSessionInfo = {
    ...current,
    approvalMode: confirmed.approvalMode,
    approvalModePending: confirmed.approvalModePending,
  };
  host.approvalAcknowledgement = {
    revision,
    subscriptionId,
    observed: current,
    confirmed: updated,
  };
  host.historyObservation = {
    ...host.historyObservation,
    data: { ...currentHistory, session: updated },
  };
  host.session = updated;
}

export async function setSessionApprovalMode(
  host: NativeSessionViewState,
  approvalMode: NativeApprovalMode,
): Promise<void> {
  const session = host.session;
  if (!session || host.worker || !host.canChangeApprovalMode) return;
  host.busy = true;
  host.error = '';
  const revision = host.revision;
  const subscriptionId = host.historyObservation.subscriptionId;
  try {
    const result = await host.api.request<{ session: NativeSessionInfo }>(
      Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
      { sessionId: session.id, executionNodeId: session.executionNodeId, approvalMode },
    );
    if (revision !== host.revision) return;
    if (host.fixture && !host.fixture.conversations) {
      host.session = result.session;
      host.schedule(0);
      return;
    }
    applyConfirmedApprovalMode(
      host,
      session,
      result.session,
      approvalMode,
      revision,
      subscriptionId,
    );
  } catch (error) {
    if (revision === host.revision) host.error = (error as Error).message;
  } finally {
    if (revision === host.revision) host.busy = false;
  }
}

export async function runSessionAction(
  host: NativeSessionViewState,
  method:
    | typeof Methods.NATIVE_SESSION_INTERRUPT
    | typeof Methods.NATIVE_SESSION_CLOSE
    | typeof Methods.NATIVE_SESSION_CANCEL,
  params: { commandId?: string } = {},
): Promise<void> {
  if (!host.session || host.busy || !host.connected || !host.inputAllowed) return;
  const revision = host.revision;
  const closing = method === Methods.NATIVE_SESSION_CLOSE ? draftAttachmentsKey(host, false) : '';
  host.busy = true;
  host.error = '';
  try {
    await host.api.request(method, {
      sessionId: host.session.id,
      executionNodeId: host.session.executionNodeId,
      ...params,
      ...(host.worker ? { worker: host.workerControl } : {}),
    });
    if (closing) discardDraftAttachments(closing);
  } catch (error) {
    if (revision === host.revision) host.error = (error as Error).message;
  } finally {
    if (revision === host.revision) host.busy = false;
    host.schedule(0);
  }
}

export async function dispatchCompactPrompt(host: NativeSessionViewState): Promise<void> {
  host.contextPopoverOpen = false;
  if (!host.canSend || !host.session) return;
  await sendInteractiveReply(
    host,
    buildCompactSlashPrompt('', {
      supportsNativeCompaction: Boolean(host.session.capabilities.contextCompaction),
    }),
  );
}

export async function copySessionCwd(host: NativeSessionViewState): Promise<void> {
  const cwd = host.session?.cwd?.trim();
  if (!cwd) return;
  try {
    await copyTextToClipboard(cwd);
    host.cwdCopied = true;
    if (host.cwdCopyTimer !== undefined) clearTimeout(host.cwdCopyTimer);
    host.cwdCopyTimer = setTimeout(() => {
      host.cwdCopied = false;
      host.cwdCopyTimer = undefined;
    }, 1600);
  } catch (error) {
    host.error = error instanceof Error ? error.message : String(error);
  }
}

export function startSessionRename(host: NativeSessionViewState): void {
  const session = host.session;
  if (!session || host.worker || host.fixedTarget || session.workerManaged) return;
  host.renameDraft = session.name ?? '';
  host.renameError = '';
  host.renameOpen = true;
  void host.updateComplete?.then(() => {
    const input = host.renderRoot?.querySelector<HTMLInputElement>(
      '[data-testid="native-session-rename-input"]',
    );
    input?.focus();
    input?.select();
  });
}

export function cancelSessionRename(host: NativeSessionViewState): void {
  host.renameOpen = false;
  host.renameDraft = '';
  host.renameError = '';
  host.renameSaving = false;
}

export async function saveSessionRename(host: NativeSessionViewState): Promise<void> {
  const session = host.session;
  if (!session || host.worker || host.fixedTarget || session.workerManaged || host.renameSaving) {
    return;
  }
  const raw = host.renameDraft;
  const trimmed = raw.trim();
  const payloadName: string | null = trimmed ? trimmed : null;
  if (payloadName !== null) {
    const validated = normalizeNativeSessionName(payloadName);
    if (!validated.ok) {
      host.renameError = validated.error;
      return;
    }
  }
  const revision = host.revision;
  host.renameSaving = true;
  host.renameError = '';
  try {
    const result = await host.api.request<NativeSessionRenameResult>(
      Methods.NATIVE_SESSION_RENAME,
      {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        name: payloadName,
      },
    );
    if (revision !== host.revision) return;
    const renamed = result.session;
    host.session = renamed;
    host.sessions = host.sessions.map((item) =>
      item.id === renamed.id && item.executionNodeId === renamed.executionNodeId ? renamed : item,
    );
    if (
      host.historyObservation.data?.session.id === renamed.id &&
      host.historyObservation.data.session.executionNodeId === renamed.executionNodeId
    ) {
      host.historyObservation = {
        ...host.historyObservation,
        data: { ...host.historyObservation.data, session: renamed },
      };
    }
    host.renameOpen = false;
    host.renameDraft = '';
    host.renameError = '';
    void host.refreshSessions();
  } catch (error) {
    if (revision === host.revision) {
      host.renameError = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (revision === host.revision) host.renameSaving = false;
  }
}

export function isResponseDisabled(
  host: NativeSessionViewState,
  event: NativeSessionEvent,
): boolean {
  return (
    !host.connected ||
    !host.inputAllowed ||
    !host.requests.some(
      (current) =>
        current.request?.id === event.request?.id && current.generation === event.generation,
    ) ||
    event.generation !== host.session?.generation ||
    !!event.responseState ||
    host.responseAttempts.has(event.request?.id ?? '') ||
    !!safeLsGet(host.sessionKey(`response:${event.sessionId}:${event.request?.id}`))
  );
}

export async function respondToRequest(
  host: NativeSessionViewState,
  event: NativeSessionEvent,
  response: NativeSessionResponse,
): Promise<void> {
  const request = event.request;
  if (
    !request ||
    !host.session ||
    event.sessionId !== host.session.id ||
    event.generation !== host.session.generation ||
    host.responseDisabled(event)
  ) {
    return;
  }
  const attempt = host.sessionKey(`response:${event.sessionId}:${request.id}`);
  if (!safeLsSet(attempt, 'attempted')) {
    host.error = 'Browser storage is unavailable. Enable it before answering.';
    return;
  }
  host.responseAttempts = new Set([...host.responseAttempts, request.id]);
  const revision = host.revision;
  host.error = '';
  try {
    await host.api.request(Methods.NATIVE_SESSION_RESPOND, {
      sessionId: event.sessionId,
      executionNodeId: host.session.executionNodeId,
      requestId: request.id,
      ...response,
      ...(host.worker ? { worker: host.workerControl } : {}),
    });
  } catch (error) {
    if (revision === host.revision)
      host.error = `${(error as Error).message}. The answer will not be resent.`;
  } finally {
    host.schedule(0);
  }
}

export function submitQuestionAnswers(
  host: NativeSessionViewState,
  event: NativeSessionEvent,
  form: HTMLFormElement,
): void {
  const data = new FormData(form);
  const answers: Record<string, string[]> = {};
  for (const question of event.request?.questions ?? []) {
    const values = data.getAll(question.id).map(String).filter(Boolean);
    const free = String(data.get(`free:${question.id}`) ?? '').trim();
    answers[question.id] = free ? [free] : values;
    if (!answers[question.id].length) {
      host.error = 'Answer every question before sending.';
      return;
    }
  }
  void host.respond(event, { answers });
}
