import { randomUUID } from 'node:crypto';

import type {
  NativeApprovalMode,
  NativeChatAttachmentInput,
  NativeCommandObservation,
  NativeCommandReceipt,
  NativeContextCompactionRecord,
  NativeContextCompactionRequest,
  NativeSessionArchiveReceipt,
  NativeSessionAttachmentReadResult,
  NativeSessionAttachmentUploadResult,
  NativeSessionCreateParams,
  NativeSessionEnsureParams,
  NativeSessionInfo,
  NativeSessionRequester,
  NativeSessionResponse,
  NativeSessionRestoreFilesResult,
  NativeSessionSendResult,
  NativeSessionSteerAllQueuedResult,
  NativeSessionSummary,
} from '@farmslot/protocol';

import { prepareIdleRunnerUpgrade, prepareUpgrade } from './manager/admission.js';
import { closeSession } from './manager/close.js';
import { openConversation } from './manager/conversation-view.js';
import { openDormantConversation } from './manager/dormant-conversation.js';
import { appendSessionEvent } from './manager/events.js';
import { restoreSessionFiles } from './manager/file-restore.js';
import { HostStoppedSessions, readGracefulRetireHostPid } from './manager/host-stop.js';
import {
  cancelSessionCommand,
  interruptSession,
  readSessionAttachment,
  respondToRequest,
  scheduleQueuedInput,
  sendSessionInput,
  uploadSessionAttachment,
} from './manager/input-queue.js';
import { archiveSessions, loadPersistedSessions, sessionRecord } from './manager/journal.js';
import {
  setSessionModel,
  switchSessionProfile,
  type SwitchSessionProfileTarget,
} from './manager/profile-switch.js';
import { editQueuedCommand, steerAllQueuedCommands } from './manager/queued-controls.js';
import {
  commandStatus,
  compactWorkerSession,
  inspectSession,
  listSessions,
  readSession,
  readWorkerSession,
  renameSession,
  setSessionApprovalMode,
  waitCommandStatus,
} from './manager/session-control.js';
import { assertLastCommand, listQuotaStates, readSessionQuota } from './manager/session-quota.js';
import { listSessionWaits } from './manager/session-waits.js';
import {
  continueWorkerSession,
  createSession,
  ensureSession,
  resumeWorkerSession,
} from './manager/startup.js';
import { steerSessionInput } from './manager/steer.js';
import type { ManagerState, SessionRecord } from './manager/types.js';
import {
  assertUnmanagedSession,
  assertWorkerLease,
  cancelWorker,
  closeWorker,
  confirmWorkerStopped,
  transferWorker,
} from './manager/worker-lifecycle.js';
import type { NativeAttachmentPiece } from './attachment-read.js';
import { type NativeAttachmentChunkPayload, NativeAttachmentStore } from './attachments.js';
import type { NativeConversationJournal } from './conversation.js';
import type { WorkerContinuation } from './ipc-decoders.js';
import type { SessionModelTarget } from './session-model-target.js';
import { privateRootDirectory } from './storage.js';
import type { NativeEventInput } from './types.js';
import type {
  NativeWorkerCancelResult,
  NativeWorkerFilesystemPolicy,
  NativeWorkerLaunch,
  NativeWorkerResumeParams,
} from './worker-launch.js';

export { compactEventDiagnostics } from './manager/diagnostics.js';
export { resolveNativeExecutable } from './manager/environment.js';

/** Runs only inside the local host. Synchronous fsync orders intent before native input. */
export class NativeSessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly state: ManagerState;
  private readonly hostStopped: HostStoppedSessions;

  constructor(root: string, executionNodeId = 'local') {
    privateRootDirectory(root);
    const state: ManagerState = {
      root,
      executionNodeId,
      sessions: this.sessions,
      waitingSessions: new Set(),
      attachments: new NativeAttachmentStore(root),
      conversationGeneration: randomUUID(),
      processObservations: new Map(),
      delivering: new Map(),
      persisted: new WeakMap(),
      archived: new WeakSet(),
      dormant: new WeakMap(),
      upgradePrepared: false,
      pendingAdmissions: 0,
      scheduleQueuedInput: (record) => scheduleQueuedInput(state, record),
    };
    this.state = state;
    this.hostStopped = new HostStoppedSessions(state);
    const retiredHostPid = readGracefulRetireHostPid(state);
    loadPersistedSessions(state, (record) => this.hostStopped.add(record, retiredHostPid));
  }

  /** The new host's first work: the sessions its predecessor's clean stop ended. */
  resumeHostStopped(log: (message: string) => void): Promise<void> {
    return this.hostStopped.resumeAll(log);
  }

  /** Runs `input` now, or once the session lost with the previous host has a runner again. */
  private whenReady<T>(owner: string, id: string, input: () => T): T | Promise<T> {
    const ready = this.hostStopped.ready(owner, id);
    return ready ? ready.then(input) : input();
  }

  /** Atomically fence new admissions only when no live or pre-reservation work exists. */
  prepareUpgrade(): boolean {
    return prepareUpgrade(this.state);
  }

  /**
   * Fence admissions and new input for a refresh that stops idle runners too: a live runner
   * whose session is idle, with nothing being sent, configured, compacted, finished or asked,
   * doesn't block it; the supervisor's cleanup stops that runner. Returns the busy sessions
   * and fences only when there are none.
   */
  prepareIdleRunnerUpgrade(): string[] {
    return prepareIdleRunnerUpgrade(this.state);
  }

  continueWorker(request: WorkerContinuation) {
    return continueWorkerSession(this.state, request);
  }

  create(
    owner: string,
    params: NativeSessionCreateParams,
    workerLaunch?: NativeWorkerLaunch,
    requester?: NativeSessionRequester,
    trustedExecutable?: string,
  ): Promise<NativeSessionInfo> {
    const create = () =>
      createSession(this.state, owner, params, workerLaunch, requester, trustedExecutable);
    return (workerLaunch ? undefined : this.hostStopped.join(owner, params, create)) ?? create();
  }

  ensure(
    owner: string,
    params: NativeSessionEnsureParams,
    workerLaunch?: NativeWorkerLaunch,
    requester?: NativeSessionRequester,
    trustedExecutable?: string,
    sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
  ): Promise<NativeSessionInfo> {
    return ensureSession(
      this.state,
      owner,
      params,
      workerLaunch,
      requester,
      trustedExecutable,
      sessionEnvironmentOverrides,
    );
  }

  resumeWorker(
    owner: string,
    params: NativeWorkerResumeParams,
    launch: NativeWorkerLaunch,
  ): Promise<NativeSessionInfo> {
    return resumeWorkerSession(this.state, owner, params, launch);
  }

  assertWorkerLease(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    closing = false,
  ): void {
    assertWorkerLease(this.state, owner, id, generation, leaseId, closing);
  }

  /** Standalone input only: a worker's input carries its run context, generation and lease. */
  assertUnmanagedSession(owner: string, id: string): void {
    assertUnmanagedSession(this.state, owner, id);
  }

  closeWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    ifFailedCommandId?: string,
  ): Promise<NativeSessionInfo> {
    return closeWorker(this.state, owner, id, generation, leaseId, ifFailedCommandId);
  }

  /** Explicit operator attestation covers legacy journals without descendant evidence. */
  confirmWorkerStopped(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
  ): Promise<NativeSessionInfo> {
    return confirmWorkerStopped(this.state, owner, id, generation, leaseId);
  }

  cancelWorker(
    owner: string,
    id: string,
    leaseId: string,
    generation?: string,
    sourceLeaseId?: string,
    resumeCommandId?: string,
  ): Promise<NativeWorkerCancelResult> {
    return cancelWorker(this.state, owner, id, leaseId, generation, sourceLeaseId, resumeCommandId);
  }

  transferWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    launch: NativeWorkerLaunch,
    previousFilesystemPolicy?: NativeWorkerFilesystemPolicy,
  ): NativeSessionInfo {
    return transferWorker(
      this.state,
      owner,
      id,
      generation,
      leaseId,
      launch,
      previousFilesystemPolicy,
    );
  }

  private append(record: SessionRecord, event: NativeEventInput): void {
    appendSessionEvent(this.state, record, event);
  }

  inspect(owner: string, id: string): NativeSessionInfo {
    return inspectSession(this.state, owner, id);
  }

  commandStatus(owner: string, id: string, commandId: string): NativeCommandObservation {
    return commandStatus(this.state, owner, id, commandId);
  }

  /** Command acceptance observes receipt metadata, never a transcript read or a retry. */
  waitCommandStatus(
    owner: string,
    id: string,
    commandId: string,
    signal: AbortSignal,
  ): Promise<NativeCommandObservation> {
    return waitCommandStatus(this.state, owner, id, commandId, signal);
  }

  /**
   * Move settled sessions' journals out of startup replay into `archive/` beside this root, for
   * run retention. Only a closed or failed session whose process is confirmed stopped, with no
   * pending request, open input or conversation listener, is archived; any other is kept with
   * its reason. Idempotent: an archived session reports so again.
   */
  archiveSessions(owner: string, ids: readonly string[]): NativeSessionArchiveReceipt[] {
    return archiveSessions(this.state, owner, ids);
  }

  quotaStates(owner: string, ids: readonly string[]) {
    return listQuotaStates(this.state, owner, ids);
  }

  quotaRead(owner: string, id: string) {
    return readSessionQuota(this.state, owner, id);
  }

  listWaits(owner: string) {
    return listSessionWaits(this.state, owner);
  }

  list(owner: string, id?: string): NativeSessionSummary[] {
    return listSessions(this.state, owner, id);
  }

  read(owner: string, id: string, after = 0, limit = 200) {
    return readSession(this.state, owner, id, after, limit);
  }

  readWorker(
    owner: string,
    id: string,
    leaseId: string,
    after?: number,
    limit?: number,
    generation?: string,
  ) {
    return readWorkerSession(this.state, owner, id, leaseId, after, limit, generation);
  }

  rename(owner: string, id: string, rawName: string | null): NativeSessionInfo {
    return renameSession(this.state, owner, id, rawName);
  }

  setApprovalMode(owner: string, id: string, mode: NativeApprovalMode): Promise<NativeSessionInfo> {
    return Promise.resolve(
      this.whenReady(owner, id, () => setSessionApprovalMode(this.state, owner, id, mode)),
    );
  }

  switchProfile(
    owner: string,
    id: string,
    target: SwitchSessionProfileTarget,
  ): Promise<NativeSessionInfo> {
    return Promise.resolve(
      this.whenReady(owner, id, () => switchSessionProfile(this.state, owner, id, target)),
    );
  }

  setModel(owner: string, id: string, target: SessionModelTarget): Promise<NativeSessionInfo> {
    return Promise.resolve(
      this.whenReady(owner, id, () => setSessionModel(this.state, owner, id, target)),
    );
  }

  /** Puts the files of a turn back, or undoes an earlier restore. */
  restoreFiles(
    owner: string,
    id: string,
    sequence: number,
  ): Promise<NativeSessionRestoreFilesResult> {
    return Promise.resolve(
      this.whenReady(owner, id, () => restoreSessionFiles(this.state, owner, id, sequence)),
    );
  }

  compactWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    request: NativeContextCompactionRequest,
  ): Promise<NativeContextCompactionRecord> {
    return compactWorkerSession(this.state, owner, id, generation, leaseId, request);
  }

  /** Observation is passive: it neither creates nor resumes the runner. */
  conversation(
    owner: string,
    id: string,
    leaseId?: string,
    generation?: string,
  ): NativeConversationJournal {
    const dormant =
      leaseId || generation ? undefined : openDormantConversation(this.state, owner, id);
    return (
      dormant ??
      openConversation(this.state, sessionRecord(this.state, owner, id), leaseId, generation)
    );
  }

  uploadAttachment(
    owner: string,
    id: string,
    payload: NativeAttachmentChunkPayload,
  ): NativeSessionAttachmentUploadResult | Promise<NativeSessionAttachmentUploadResult> {
    return this.whenReady(owner, id, () => uploadSessionAttachment(this.state, owner, id, payload));
  }

  readAttachment(
    owner: string,
    id: string,
    piece: NativeAttachmentPiece,
  ): NativeSessionAttachmentReadResult {
    return readSessionAttachment(this.state, owner, id, piece);
  }

  send(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
    expectedLastCommandId?: string,
  ): Promise<NativeSessionSendResult> {
    return Promise.resolve(
      this.whenReady(owner, id, () => {
        // Nothing runs between this check and the enqueue, so one of two racing messages is first.
        assertLastCommand(this.state, owner, id, commandId, expectedLastCommandId);
        return sendSessionInput(this.state, owner, id, commandId, text, attachments);
      }),
    );
  }

  /**
   * Steers a running turn. Runners with native mid-turn steer (`capabilities.steer`) receive the
   * message directly into the running turn; runners that support interruption only
   * (`capabilities.interrupt`) durably queue the message with `steered: true` (drained ahead of
   * ordinary queued input) and interrupt the active turn so it runs next, unless async subagents
   * are running. Otherwise it is an ordinary send. The intent is journaled before the runner
   * write, like any submission; a refusal fails the command and nothing is resent.
   */
  steer(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ): Promise<NativeSessionSendResult> {
    return Promise.resolve(
      this.whenReady(owner, id, () =>
        steerSessionInput(this.state, owner, id, commandId, text, attachments, () =>
          steerAllQueuedCommands(this.state, owner, id),
        ),
      ),
    );
  }

  /**
   * Removes a command still waiting in the queue. Synchronous, like the queue's pick and the first
   * step of `submitCommand`: the event loop lets exactly one of removal and submission win.
   */
  cancelCommand(owner: string, id: string, commandId: string): NativeCommandReceipt {
    return cancelSessionCommand(this.state, owner, id, commandId);
  }

  /** Updates an actively queued follow-up prompt in place while preserving FIFO order and attachments. */
  editQueuedCommand(
    owner: string,
    id: string,
    commandId: string,
    text: string,
  ): NativeCommandReceipt {
    return editQueuedCommand(this.state, owner, id, commandId, text);
  }

  /** Coalesces active queued follow-ups in FIFO order and delivers one combined steer turn. */
  steerAllQueued(
    owner: string,
    id: string,
    commandIds?: readonly string[],
  ): Promise<NativeSessionSteerAllQueuedResult> {
    return steerAllQueuedCommands(this.state, owner, id, commandIds);
  }

  respond(
    owner: string,
    id: string,
    requestId: string,
    response: NativeSessionResponse,
  ): Promise<void> {
    return respondToRequest(this.state, owner, id, requestId, response);
  }

  interrupt(owner: string, id: string): Promise<void> {
    return interruptSession(this.state, owner, id);
  }

  close(owner: string, id: string, options?: { ifIdle?: boolean }): Promise<void> {
    this.hostStopped.cancel(owner, id, options);
    return closeSession(this.state, owner, id, options);
  }
}
