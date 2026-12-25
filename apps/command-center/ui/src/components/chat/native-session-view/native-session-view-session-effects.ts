import {
  Methods,
  type NativeChatAttachmentRef,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  normalizeNativeSessionName,
  recordedApprovalMode,
} from '@farmslot/protocol';
import { nativeImplementPrompt, nativeImplementSession } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { GatewayRequestTimeoutError } from '../../../gateway-request-timeout.js';
import { safeLsGet, safeLsRemove, safeLsSet } from '../../../utils/storage.js';
import { saveDraftFiles } from '../composer-file-storage.js';
import { composeDraftMessage, markFiles, orderDraftItems } from '../inline-token-draft.js';
import { type DraftNativeAttachment, uploadNativeAttachment } from '../native-attachments.js';
import {
  draftAttachmentsKey,
  keepSentPreviews,
  putDraftAttachments,
  readDraftAttachments,
  releaseDraftAttachments,
  showRecoveredDraft,
} from '../native-draft-attachments-store.js';
import { pastedDraftItem, splitDraftItems } from '../native-pasted-text.js';

import { rememberCreatedChat } from './native-session-view-launch-memory.js';
import { applyMessageContextPrefix, isLaunchReady } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

function validateLaunchSessionName(
  host: NativeSessionViewState,
  resume: NativeSessionInfo | undefined,
): boolean {
  if (resume || host.fixedTarget) return true;
  const rawName = (host.sessionName ?? '').trim();
  if (!rawName) return true;
  const validated = normalizeNativeSessionName(rawName);
  if (!validated.ok) {
    host.error = validated.error;
    return false;
  }
  return true;
}

function canStartResume(host: NativeSessionViewState): boolean {
  if (host.busy || host.worker || !host.connected || !host.historyCurrent) return false;
  if (host.compact && !(host.fixedTarget && host.ensureSession)) return false;
  return true;
}

function canStartCreate(
  host: NativeSessionViewState,
  resume: NativeSessionInfo | undefined,
  firstPrompt: string,
  pendingNewAttachments: readonly DraftNativeAttachment[],
): boolean {
  if (resume) return canStartResume(host);
  if (host.busy || host.worker || !host.connected) return false;
  if (
    (!firstPrompt && !pendingNewAttachments.length) ||
    (!host.ensureSession && !isLaunchReady(host))
  ) {
    return false;
  }
  if (!host.ensureSession && !host.fixture && !host.catalogCurrent) {
    return false;
  }
  if (
    !host.ensureSession &&
    (!host.profileReady || (host.profile && host.profileNodeId !== host.executionNodeId))
  ) {
    host.error = 'Select a ready account profile for this node';
    return false;
  }
  const target = host.catalog?.executionNodes?.find(
    (node) => node.executionNodeId === host.executionNodeId,
  );
  if (target?.unavailableReason) {
    host.error = target.unavailableReason;
    return false;
  }
  return validateLaunchSessionName(host, resume);
}

function buildCreateSessionParams(
  host: NativeSessionViewState,
  resume?: NativeSessionInfo,
): NativeSessionCreateParams {
  if (resume) {
    return {
      executionNodeId: resume.executionNodeId,
      runner: resume.runner,
      model: resume.model,
      mode: resume.mode,
      approvalMode: recordedApprovalMode(resume),
      cwd: resume.cwd,
      resumeSessionId: resume.nativeSessionId,
      ...(resume.profileId
        ? { profileId: resume.profileId, accountContextId: resume.accountContextId }
        : {}),
    };
  }
  const trimmedName = !host.fixedTarget ? (host.sessionName ?? '').trim() : '';
  return {
    executionNodeId: host.executionNodeId,
    runner: host.runner,
    model: host.model || undefined,
    effort: host.executionPicker.toSelection().effort ?? undefined,
    mode: host.mode,
    approvalMode: host.approvalMode,
    cwd: host.cwd,
    ...(trimmedName ? { name: trimmedName } : {}),
    ...(host.observableWork && !host.fixedTarget ? { observableWork: true } : {}),
    ...(host.profile
      ? { profileId: host.profile.id, accountContextId: host.profile.accountContextId }
      : {}),
  };
}

/** Whether the view still shows the conversation it shows now. */
function openConversation(host: NativeSessionViewState): () => boolean {
  const { selectedId, selectedNodeId } = host;
  return () => host.selectedId === selectedId && host.selectedNodeId === selectedNodeId;
}

const filesOf = (items: readonly DraftNativeAttachment[]) => splitDraftItems(items).files;

/**
 * Where a first message is kept, read before any upload: the view may show a session on another
 * node by the time one ends. `source` is where its pastes were written.
 */
interface FirstPromptKeys {
  source: string;
  draft: string;
  text: string;
}

/** Empties the creation form, unless the reader has typed another first message since. */
function clearFirstPrompt(
  host: NativeSessionViewState,
  form: string,
  keys: FirstPromptKeys,
  items: readonly DraftNativeAttachment[],
): void {
  const pastes = items.filter((item) => item.pastedText !== undefined);
  releaseDraftAttachments(keys.source, pastes);
  // A fixed target may have recovered them into its composer when it opened.
  releaseDraftAttachments(keys.draft, pastes);
  if (host.prompt === form) host.prompt = '';
  if (safeLsGet(host.key('new-prompt')) === form) safeLsRemove(host.key('new-prompt'));
}

/**
 * Leaves a message that could not go out in the started session's composer. When neither the view
 * nor storage can take its text, it waits there as a chip, which cannot hold files of its own.
 */
function keepUnsentFirstPrompt(
  host: NativeSessionViewState,
  firstPrompt: string,
  keys: FirstPromptKeys,
  isOpen: boolean,
): void {
  if (!firstPrompt) return;
  const saved = safeLsSet(keys.text, firstPrompt);
  if (isOpen) host.draft = firstPrompt;
  else if (!saved)
    putDraftAttachments(keys.draft, [pastedDraftItem(markFiles(firstPrompt, []).trim())]);
}

async function uploadFirstPromptAttachments(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  firstPrompt: string,
  form: string,
  keys: FirstPromptKeys,
  items: readonly DraftNativeAttachment[],
): Promise<{
  ok: boolean;
  uploadedRefs: NativeChatAttachmentRef[];
  migratedDrafts: DraftNativeAttachment[];
}> {
  const stillOpen = openConversation(host);
  const uploadedRefs: NativeChatAttachmentRef[] = [];
  const migratedDrafts: DraftNativeAttachment[] = filesOf(items).map((item) => ({ ...item }));
  for (let i = 0; i < migratedDrafts.length; i += 1) {
    const item = migratedDrafts[i]!;
    try {
      const ref = await uploadNativeAttachment(
        host.api,
        { sessionId: session.id, executionNodeId: session.executionNodeId },
        item,
      );
      migratedDrafts[i] = {
        ...item,
        status: 'uploaded',
        progress: 1,
        error: undefined,
        ref,
        staged: { generation: session.generation, at: Date.now() },
      };
      uploadedRefs.push(ref);
    } catch (uploadError) {
      const uploadMessage =
        uploadError instanceof Error ? uploadError.message : String(uploadError);
      migratedDrafts[i] = { ...item, status: 'error', error: uploadMessage };
      // Migrate prompt + attachments into the started session's composer, so Retry / Send work
      // cleanly instead of stranding them in the hidden creation form.
      putDraftAttachments(keys.draft, migratedDrafts);
      keepUnsentFirstPrompt(host, firstPrompt, keys, stillOpen());
      showRecoveredDraft(keys.draft, firstPrompt);
      clearFirstPrompt(host, form, keys, items);
      if (stillOpen()) {
        host.error = `The session started, but uploading "${item.filename}" failed: ${uploadMessage}`;
      }
      await host.refreshSessions();
      return { ok: false, uploadedRefs, migratedDrafts };
    }
  }
  return { ok: true, uploadedRefs, migratedDrafts };
}

async function deliverCreatedFirstPrompt(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  firstPrompt: string,
  form: string,
  source: string,
  items: readonly DraftNativeAttachment[],
): Promise<boolean> {
  const keys: FirstPromptKeys = {
    source,
    draft: draftAttachmentsKey(host, false),
    text: host.sessionKey(`draft:${session.id}`),
  };
  const commandKey = host.sessionKey(`command:${session.id}`);
  const stillOpen = openConversation(host);
  const pendingFiles = filesOf(items);
  // A Co-Pilot status update may have opened this session first and recovered them into its draft.
  releaseDraftAttachments(keys.draft, pendingFiles, { keepStoredFiles: true });
  // Persist the pending files under the started session before dropping the source's stored copy,
  // so a reload during upload recovers both text and files without losing IndexedDB payloads.
  if (pendingFiles.length) {
    saveDraftFiles(keys.draft, [], pendingFiles);
    if (firstPrompt && !safeLsGet(keys.text)) safeLsSet(keys.text, firstPrompt);
    if (source && source !== keys.draft) {
      saveDraftFiles(source, pendingFiles, readDraftAttachments(source));
    }
  }
  const uploaded = await uploadFirstPromptAttachments(
    host,
    session,
    firstPrompt,
    form,
    keys,
    items,
  );
  if (!uploaded.ok) return false;
  const command: LocalCommand = {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    generation: session.generation,
    commandId: crypto.randomUUID(),
    text: markFiles(firstPrompt, items),
    ...(uploaded.uploadedRefs.length ? { attachments: uploaded.uploadedRefs } : {}),
  };
  if (!safeLsSet(commandKey, JSON.stringify(command))) {
    putDraftAttachments(keys.draft, uploaded.migratedDrafts);
    keepUnsentFirstPrompt(host, firstPrompt, keys, stillOpen());
    clearFirstPrompt(host, form, keys, items);
    if (stillOpen()) {
      host.error =
        'The session started. Browser storage is unavailable; send the prompt from this conversation.';
    }
    return false;
  }
  if (pendingFiles.length) {
    saveDraftFiles(keys.draft, pendingFiles, readDraftAttachments(keys.draft));
  }
  keepSentPreviews(host, uploaded.migratedDrafts);
  if (stillOpen()) host.localCommand = command;
  const recovered = host.recoveredFirstPrompt;
  if (
    recovered?.sessionId === command.sessionId &&
    stillOpen() &&
    // What the form held, without the pastes the sent message adds to it.
    recovered.text === form &&
    host.draft === recovered.visible
  ) {
    host.draft = recovered.previous;
    if (host.draft) safeLsSet(host.sessionKey(`draft:${command.sessionId}`), host.draft);
    else safeLsRemove(host.sessionKey(`draft:${command.sessionId}`));
    host.recoveredFirstPrompt = undefined;
  }
  clearFirstPrompt(host, form, keys, items);
  // A resume keeps the whole message as the stored draft until the pending command holds it.
  if (safeLsGet(keys.text) === firstPrompt) safeLsRemove(keys.text);
  if (stillOpen() && host.draft === firstPrompt) host.draft = '';
  await host.deliver(command);
  return true;
}

function isCreateContinuationValid(
  host: NativeSessionViewState,
  creatingScope: string,
  creatingConnection: number | undefined,
  revision: number,
  created: NativeSessionInfo,
): boolean {
  if (!host.isConnected || creatingScope !== host.storageScope) return false;
  if (!host.fixture && creatingConnection !== gateway.resourceConnectionId) return false;
  // The singleton's status may bind this exact target before ensure's continuation.
  // That is the same creation, not permission to replay into another view or account.
  if (revision === host.revision) return true;
  return (
    host.fixedTarget &&
    host.selectedId === created.id &&
    host.selectedNodeId === created.executionNodeId
  );
}

function shouldReportCreateError(
  host: NativeSessionViewState,
  attempt: { token: symbol; target?: string },
  creatingScope: string,
  creatingConnection: number | undefined,
): boolean {
  return (
    host.creatingAttempt === attempt &&
    host.isConnected &&
    creatingScope === host.storageScope &&
    (Boolean(host.fixture) || creatingConnection === gateway.resourceConnectionId)
  );
}

function resolveCreateDraft(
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

export async function createNativeSession(
  host: NativeSessionViewState,
  resume?: NativeSessionInfo,
  resumeDraft?: { text: string; attachments?: DraftNativeAttachment[] },
): Promise<void> {
  const resolved = resolveCreateDraft(host, resume, resumeDraft);
  if (!resolved) return;
  const { items, pendingNewAttachments, firstPrompt } = resolved;
  if (!canStartCreate(host, resume, firstPrompt, pendingNewAttachments)) return;
  const pendingKey = items.length ? draftAttachmentsKey(host, !resume) : '';
  const attempt = { token: Symbol('native first-message intent') };
  host.creatingAttempt = attempt;
  host.busy = true;
  host.error = '';
  let revision = host.revision;
  const creatingScope = host.storageScope;
  const creatingConnection = host.fixture ? undefined : gateway.resourceConnectionId;
  const params = buildCreateSessionParams(host, resume);
  const form = host.prompt;
  try {
    const result = host.ensureSession
      ? { session: await host.ensureSession(resume ? { resume } : undefined) }
      : await host.api.request<{ session: NativeSessionInfo }>(
          Methods.NATIVE_SESSION_CREATE,
          params,
        );
    if (
      !isCreateContinuationValid(host, creatingScope, creatingConnection, revision, result.session)
    ) {
      return;
    }
    rememberCreatedChat(host, result.session, params.cwd, Boolean(resume));
    // The started session owns them from here: its first message, or its composer if that fails.
    // Keep stored files durable until deliverCreatedFirstPrompt copies them to the started session.
    // Pastes wait with their typed text: uploads come first, and a reload may too.
    releaseDraftAttachments(pendingKey, pendingNewAttachments, { keepStoredFiles: true });
    if (host.fixedTarget) host.select(result.session.id, result.session.executionNodeId);
    else host.selectRouted(result.session.id, result.session.executionNodeId);
    host.sessionName = '';
    host.observableWork = false;
    revision = host.revision;
    host.session = result.session;
    host.busy = true;
    if (firstPrompt || pendingNewAttachments.length) {
      if (resume) {
        host.draft = '';
        host.replyTarget = undefined;
        if (safeLsSet(host.sessionKey(`draft:${result.session.id}`), firstPrompt)) {
          releaseDraftAttachments(pendingKey, items);
        }
      }
      const delivered = await deliverCreatedFirstPrompt(
        host,
        result.session,
        firstPrompt,
        form,
        pendingKey,
        items,
      );
      if (!delivered) return;
    }
    await host.refreshSessions();
  } catch (cause) {
    if (shouldReportCreateError(host, attempt, creatingScope, creatingConnection)) {
      revision = host.revision;
      host.error =
        cause instanceof GatewayRequestTimeoutError || !(cause instanceof Error)
          ? 'Session start was not confirmed. Check Sessions before trying again.'
          : cause.message;
    }
  } finally {
    if (host.creatingAttempt === attempt) {
      host.creatingAttempt = undefined;
      if (revision === host.revision) host.busy = false;
    }
  }
}

/**
 * Implement: a new default-mode session like this one, whose first message is the plan. Its
 * delivery is kept like a typed message's, so it shows, and survives a refresh, in the new
 * session.
 */
export async function implementPlan(host: NativeSessionViewState, plan: string): Promise<void> {
  const source = host.session;
  if (
    !source ||
    host.worker ||
    host.compact ||
    host.busy ||
    !host.connected ||
    !host.historyCurrent ||
    !host.inputAllowed ||
    host.localCommand
  ) {
    return;
  }
  const revision = host.revision;
  host.busy = true;
  host.error = '';
  let created: NativeSessionInfo;
  try {
    ({ session: created } = await host.api.request<{ session: NativeSessionInfo }>(
      Methods.NATIVE_SESSION_CREATE,
      nativeImplementSession(source),
    ));
  } catch (error) {
    if (revision === host.revision) {
      host.error = `${(error as Error).message}. Check Sessions before implementing again.`;
      host.busy = false;
    }
    return;
  }
  if (revision !== host.revision || !host.isConnected) return;
  const command: LocalCommand = {
    sessionId: created.id,
    executionNodeId: created.executionNodeId,
    generation: created.generation,
    commandId: crypto.randomUUID(),
    text: nativeImplementPrompt(plan),
  };
  const stored = safeLsSet(host.sessionKey(`command:${created.id}`), JSON.stringify(command));
  host.selectRouted(created.id, created.executionNodeId);
  host.session = created;
  void host.refreshSessions();
  if (!stored) {
    // Nothing can track its delivery: leave the message for the reader to send.
    host.draft = command.text;
    host.error =
      'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
    return;
  }
  await host.deliver(command);
}
