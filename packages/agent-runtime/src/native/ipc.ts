import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

import {
  type NativeApprovalMode,
  type NativeChatAttachmentInput,
  type NativeContextCompactionRequest,
  type NativeConversationCursor,
  type NativeSessionCreateParams,
  type NativeSessionEnsureParams,
  type NativeSessionRequester,
  type NativeSessionResponse,
  normalizeNativeSessionName,
} from '@farmslot/protocol';
import { isNativeResultSchema } from '@farmslot/protocol/recipe/pipeline-visual-judgments';

import type { NativeAttachmentPiece } from './attachment-read.js';
import type { NativeAttachmentChunkPayload } from './attachments.js';
import {
  applyCreateEnv,
  applyObservableWork,
  decodeArchiveIds,
  decodeAttachmentChunk,
  decodeAttachmentInputs,
  decodeAttachmentPiece,
  decodeCloseGuard,
  decodeQueuedOrLifecycleRequest,
  decodeQuotaRequest,
  decodeSessionSend,
  decodeWorkerSource,
  decodeWorkerTarget,
  type QuotaRequest,
  sendText,
  type SessionSendRequest,
  type WorkerContinuation,
} from './ipc-decoders.js';
import { parseNativeSessionRequester } from './requester.js';
import { withEnsureSafeReadRoots } from './safe-read-approval.js';
import type { BetweenTurnsRequest } from './session-model-target.js';
import {
  decodeNativeWorkerLaunch,
  decodeNativeWorkerResumeChanges,
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CANCEL_COMMAND,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_COMPACT,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_INTERRUPT,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESPOND,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_TRANSFER,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
  type NativeWorkerFilesystemPolicy,
  type NativeWorkerLaunch,
  type NativeWorkerResumeParams,
  validateNativeWorkerFilesystemPolicy,
} from './worker-launch.js';

/**
 * Version of what a blind eval trial relies on in the host: the eval capsule, the sandbox and the
 * blind boundary. Bump it only for a breaking change there; a host on another version is refused
 * native eval trials until it refreshes, while other build drift is allowed.
 */
export const NATIVE_HOST_EVAL_CAPSULE_VERSION = 1;

export interface HostIdentity {
  /** Version loaded by the detached supervisor, not its current files on disk. */
  runtimeVersion?: string;
  /** Content hash of the runtime code the host loaded (runtime-build.ts). */
  runtimeBuild?: string;
  /** SHA-256 digest of provider and GUI-session environment keys inherited by the supervisor. */
  runtimeEnvFingerprint?: string;
  /** Explicit native-host IPC protocol version served by this supervisor. */
  protocolVersion?: number;
  /** Oldest client/node protocol version this host declares it supports. */
  minSupportedProtocolVersion?: number;
  /** NATIVE_HOST_EVAL_CAPSULE_VERSION the host loaded; absent on hosts from before it existed. */
  evalCapsuleVersion?: number;
  supportsRuntimeUpgrade?: boolean;
  /** prepareUpgrade can fence with idle live runners and name the busy sessions. */
  supportsIdleRunnerUpgrade?: boolean;
  supportsApprovalMode?: boolean;
  conversationStreaming?: 1;
  supportsStandaloneDelegation?: boolean;
  executionNodeId?: string;
  supportsEnsure?: boolean;
  supportsWorkers?: boolean;
  supportsWorkerResumeFence?: boolean;
  supportsWorkerCompaction?: boolean;
  supportsWorkerStopAttestation?: boolean;
  supportsStructuredResults?: boolean;
  supportsWorkerRelocation?: boolean;
  supportsWorkerAccountSwitch?: boolean;
  supportsProfiles?: boolean;
  /** archiveSessions moves settled sessions' journals out of startup replay. */
  supportsSessionArchive?: boolean;
  /** Host supports multimodal chat attachment staging and turn delivery. */
  supportsAttachments?: boolean;
  /** Host supports atomic idle-guarded `close` (`ifIdle: true`) returning `NATIVE_SESSION_BUSY`. */
  supportsGuardedClose?: boolean;
  /** Host supports optional `env` process environment overrides on standalone creation. */
  supportsSessionEnv?: boolean;
  /** Host supports `setModel`: a new model or effort between turns. */
  supportsSetModel?: boolean;
  /** Host supports `restoreFiles`: a turn's files put back from its checkpoints. */
  supportsFileRestore?: boolean;
  /** Host supports `expectedLastCommandId` on `send`, and the chat quota reads. */
  supportsSendGuard?: boolean;
  pid: number;
  token: string;
  socket: string;
}
export type HostRequest =
  | WorkerContinuation
  | { method: 'prepareUpgrade'; owner: string; idleRunners?: boolean }
  | {
      method: typeof NATIVE_WORKER_COMPACT;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      compaction: NativeContextCompactionRequest;
    }
  | { method: 'setApprovalMode'; owner: string; id: string; approvalMode: NativeApprovalMode }
  | BetweenTurnsRequest
  | { method: 'restoreFiles'; owner: string; id: string; sequence: number }
  | { method: 'rename'; owner: string; id: string; name: string | null }
  | {
      method: 'subscribe';
      owner: string;
      id: string;
      leaseId?: string;
      generation?: string;
      after?: NativeConversationCursor;
    }
  | {
      method: typeof NATIVE_WORKER_READ;
      owner: string;
      id: string;
      leaseId: string;
      generation?: string;
      after?: number;
      limit?: number;
    }
  | {
      method: 'create';
      owner: string;
      params: NativeSessionCreateParams;
      requester?: NativeSessionRequester;
      executable?: string;
    }
  | {
      method: 'ensure';
      owner: string;
      params: NativeSessionEnsureParams;
      requester?: NativeSessionRequester;
      executable?: string;
      /** Strictly allowlisted non-secret CLI routing vars (e.g. Co-Pilot FARMSLOT_HOME/FARMSLOT_URL). */
      environment?: Record<string, string>;
    }
  | {
      method: typeof NATIVE_WORKER_ENSURE;
      owner: string;
      params: NativeSessionEnsureParams;
      launch: NativeWorkerLaunch;
      evalCapsuleVersion?: number; // client-side: see eval-worker-host.ts
    }
  | {
      method: typeof NATIVE_WORKER_RESUME;
      owner: string;
      params: NativeWorkerResumeParams;
      launch: NativeWorkerLaunch;
      evalCapsuleVersion?: number; // client-side: see eval-worker-host.ts
    }
  | {
      method: typeof NATIVE_WORKER_TRANSFER;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      launch: NativeWorkerLaunch;
      previousFilesystemPolicy?: NativeWorkerFilesystemPolicy;
    }
  | {
      method: typeof NATIVE_WORKER_SEND | typeof NATIVE_WORKER_STEER;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      commandId: string;
      text: string;
      attachments?: NativeChatAttachmentInput[];
    }
  | {
      method: typeof NATIVE_WORKER_UPLOAD_ATTACHMENT;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      attachment: NativeAttachmentChunkPayload;
    }
  | {
      method: typeof NATIVE_WORKER_CANCEL_COMMAND;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      commandId: string;
    }
  | {
      method:
        | typeof NATIVE_WORKER_CLOSE
        | typeof NATIVE_WORKER_INTERRUPT
        | typeof NATIVE_WORKER_CONFIRM_STOPPED;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      ifFailedCommandId?: string;
    }
  | {
      method: typeof NATIVE_WORKER_CANCEL;
      owner: string;
      id: string;
      generation?: string;
      leaseId: string;
      sourceLeaseId?: string;
      resumeCommandId?: string;
    }
  | {
      method: typeof NATIVE_WORKER_RESPOND;
      owner: string;
      id: string;
      generation: string;
      leaseId: string;
      requestId: string;
      response: NativeSessionResponse;
    }
  | { method: 'listWaits'; owner: string }
  | QuotaRequest
  | { method: 'list'; owner: string; id?: string } // `id`: only that row; older hosts send all
  | { method: 'archiveSessions'; owner: string; ids: string[] }
  | {
      method: 'commandStatus';
      owner: string;
      id: string;
      commandId: string;
      waitForAcceptance?: boolean;
    }
  | { method: 'inspect'; owner: string; id: string }
  | { method: 'read'; owner: string; id: string; after?: number; limit?: number }
  | SessionSendRequest
  | ({ method: 'readAttachment'; owner: string; id: string } & NativeAttachmentPiece)
  | {
      method: 'uploadAttachment';
      owner: string;
      id: string;
      attachment: NativeAttachmentChunkPayload;
    }
  | { method: 'cancelCommand'; owner: string; id: string; commandId: string }
  | { method: 'editQueued'; owner: string; id: string; commandId: string; text: string }
  | { method: 'steerAllQueued'; owner: string; id: string; commandIds?: string[] }
  | {
      method: 'respond';
      owner: string;
      id: string;
      requestId: string;
      response: NativeSessionResponse;
    }
  | { method: 'interrupt'; owner: string; id: string }
  | { method: 'close'; owner: string; id: string; ifIdle?: boolean };
export function socketDirectory(root: string): string {
  return join(
    '/tmp',
    `fsn-${process.getuid?.()}-${createHash('sha256').update(root).digest('hex').slice(0, 20)}`,
  );
}
export function authenticated(actual: unknown, expected: string): boolean {
  return (
    typeof actual === 'string' &&
    Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected IPC object');
  return value as Record<string, unknown>;
}
function string(p: Record<string, unknown>, key: string): string {
  if (typeof p[key] !== 'string' || !p[key].trim()) throw new Error(`Invalid IPC ${key}`);
  return p[key];
}
const ALLOWED_SESSION_ENV_KEYS = new Set(['FARMSLOT_HOME', 'FARMSLOT_URL']);

function parseAllowedSessionEnvironment(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const raw = object(value);
  const parsed: Record<string, string> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!ALLOWED_SESSION_ENV_KEYS.has(key))
      throw new Error(`Unsupported native session environment variable '${key}'`);
    if (typeof entry !== 'string' || !entry.trim() || entry.includes('\0'))
      throw new Error(`Invalid native session environment value for '${key}'`);
    parsed[key] = entry;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function decodeWorkerTransferRequest(
  target: { owner: string; id: string; generation: string; leaseId: string },
  p: Record<string, unknown>,
): HostRequest {
  return {
    method: NATIVE_WORKER_TRANSFER,
    ...target,
    launch: decodeNativeWorkerLaunch(p.launch),
    ...(p.previousFilesystemPolicy !== undefined
      ? {
          previousFilesystemPolicy: validateNativeWorkerFilesystemPolicy(
            p.previousFilesystemPolicy,
          ),
        }
      : {}),
  };
}

export function decodeRequest(value: unknown): HostRequest {
  const p = object(value);
  const owner = string(p, 'owner');
  const method = p.method;
  if (method === 'listWaits') return { method, owner };
  const quota = decodeQuotaRequest(method, owner, p);
  if (quota) return quota;
  if (method === 'list') return { method, owner, id: p.id === undefined ? p.id : string(p, 'id') };
  if (method === 'archiveSessions') return { method, owner, ids: decodeArchiveIds(p.ids) };
  if (method === 'continueWorker') {
    const requester = parseNativeSessionRequester(p.requester);
    if (!requester) throw new Error('Worker continuation requires an operator');
    return { method, owner, requester, source: decodeWorkerSource(object(p.source)) };
  }
  if (method === 'prepareUpgrade')
    return p.idleRunners === true ? { method, owner, idleRunners: true } : { method, owner };
  if (
    method === 'create' ||
    method === 'ensure' ||
    method === NATIVE_WORKER_ENSURE ||
    method === NATIVE_WORKER_RESUME
  ) {
    const v = object(p.params);
    const params: NativeSessionCreateParams = {
      runner: string(v, 'runner'),
      cwd: string(v, 'cwd'),
    };
    if (v.approvalMode !== undefined) {
      if (v.approvalMode !== 'ask' && v.approvalMode !== 'bypass')
        throw new Error('Unknown native approval mode');
      if (method === NATIVE_WORKER_ENSURE || method === NATIVE_WORKER_RESUME)
        throw new Error('Workers retain their launch approval policy');
      params.approvalMode = v.approvalMode;
    }
    if (v.model !== undefined) params.model = string(v, 'model');
    if (v.effort !== undefined) params.effort = string(v, 'effort');
    if (v.resultSchema !== undefined) {
      if (!isNativeResultSchema(v.resultSchema))
        throw new Error('Unsupported native result schema');
      params.resultSchema = v.resultSchema;
    }
    if (v.profileId !== undefined) params.profileId = string(v, 'profileId');
    if (v.accountContextId !== undefined) params.accountContextId = string(v, 'accountContextId');
    if (v.mode !== undefined) {
      if (v.mode !== 'default' && v.mode !== 'plan') throw new Error('Invalid native mode');
      params.mode = v.mode;
    }
    if (v.name !== undefined) {
      if (method === NATIVE_WORKER_ENSURE || method === NATIVE_WORKER_RESUME)
        throw new Error('Worker sessions do not accept custom names');
      const parsed = normalizeNativeSessionName(v.name);
      if (!parsed.ok) throw new Error(parsed.error);
      params.name = parsed.name ?? '';
    }
    const isWorker = method === NATIVE_WORKER_ENSURE || method === NATIVE_WORKER_RESUME;
    applyCreateEnv(params, v, isWorker);
    applyObservableWork(params, v.observableWork, isWorker);
    if (method === 'ensure' || method === NATIVE_WORKER_ENSURE) {
      if (v.resumeSessionId !== undefined) throw new Error('Reserved sessionId is not for resume');
      if (method === NATIVE_WORKER_ENSURE)
        return {
          method,
          owner,
          params: { ...params, sessionId: string(v, 'sessionId') },
          launch: decodeNativeWorkerLaunch(p.launch),
        };
      const environment = parseAllowedSessionEnvironment(p.environment);
      return {
        method,
        owner,
        params: withEnsureSafeReadRoots(params, string(v, 'sessionId'), v.safeReadRoots),
        requester: parseNativeSessionRequester(p.requester),
        ...(p.executable !== undefined ? { executable: string(p, 'executable') } : {}),
        ...(environment ? { environment } : {}),
      };
    }
    if (v.resumeSessionId !== undefined) params.resumeSessionId = string(v, 'resumeSessionId');
    if (method === NATIVE_WORKER_RESUME)
      return {
        method,
        owner,
        params: {
          ...params,
          sessionId: string(v, 'sessionId'),
          resumeSessionId: string(v, 'resumeSessionId'),
          generation: string(v, 'generation'),
          commandId: string(v, 'commandId'),
          ...decodeNativeWorkerResumeChanges(v),
        },
        launch: decodeNativeWorkerLaunch(p.launch),
      };
    return {
      method,
      owner,
      params,
      requester: parseNativeSessionRequester(p.requester),
      ...(p.executable !== undefined ? { executable: string(p, 'executable') } : {}),
    };
  }
  const id = string(p, 'id');
  if (method === 'commandStatus')
    return {
      method,
      owner,
      id,
      commandId: string(p, 'commandId'),
      ...(p.waitForAcceptance === true ? { waitForAcceptance: true } : {}),
    };
  if (method === 'inspect') return { method, owner, id };
  if (method === 'setApprovalMode') {
    if (p.approvalMode !== 'ask' && p.approvalMode !== 'bypass')
      throw new Error('Unknown native approval mode');
    return { method, owner, id, approvalMode: p.approvalMode };
  }
  if (method === 'rename') {
    if (!('name' in p)) throw new Error('name must be a string or null');
    const parsed = normalizeNativeSessionName(p.name);
    if (!parsed.ok) throw new Error(parsed.error);
    return { method, owner, id, name: parsed.name ?? null };
  }
  if (method === 'subscribe') {
    let after: NativeConversationCursor | undefined;
    if (p.after !== undefined) {
      const cursor = object(p.after);
      if (!Number.isSafeInteger(cursor.sequence) || Number(cursor.sequence) < 0)
        throw new Error('Invalid native conversation cursor');
      after = {
        hostGeneration: string(cursor, 'hostGeneration'),
        executionNodeId: string(cursor, 'executionNodeId'),
        sessionId: string(cursor, 'sessionId'),
        generation: string(cursor, 'generation'),
        sequence: Number(cursor.sequence),
      };
    }
    return {
      method,
      owner,
      id,
      after,
      ...(p.leaseId !== undefined ? { leaseId: string(p, 'leaseId') } : {}),
      ...(p.generation !== undefined ? { generation: string(p, 'generation') } : {}),
    };
  }

  if (method === NATIVE_WORKER_CANCEL)
    return {
      method,
      owner,
      id,
      leaseId: string(p, 'leaseId'),
      ...(p.generation !== undefined ? { generation: string(p, 'generation') } : {}),
      ...(p.sourceLeaseId !== undefined ? { sourceLeaseId: string(p, 'sourceLeaseId') } : {}),
      ...(p.resumeCommandId !== undefined ? { resumeCommandId: string(p, 'resumeCommandId') } : {}),
    };
  if (method === NATIVE_WORKER_COMPACT) {
    const value = object(p.compaction);
    const compaction = {
      operationId: string(value, 'operationId'),
      lineageId: string(value, 'lineageId'),
      packetDigest: string(value, 'packetDigest'),
      nativeSessionId: string(value, 'nativeSessionId'),
      focus: string(value, 'focus'),
    };
    if (!/^[a-f0-9]{64}$/.test(compaction.packetDigest) || compaction.focus.length > 16000)
      throw new Error('Invalid context compaction packet/focus');
    return {
      method,
      owner,
      id,
      generation: string(p, 'generation'),
      leaseId: string(p, 'leaseId'),
      compaction,
    };
  }
  if (
    [
      NATIVE_WORKER_SEND,
      NATIVE_WORKER_STEER,
      NATIVE_WORKER_UPLOAD_ATTACHMENT,
      NATIVE_WORKER_CANCEL_COMMAND,
      NATIVE_WORKER_CLOSE,
      NATIVE_WORKER_CONFIRM_STOPPED,
      NATIVE_WORKER_INTERRUPT,
      NATIVE_WORKER_TRANSFER,
    ].includes(String(method))
  ) {
    const target = decodeWorkerTarget(owner, id, p);
    if (method === NATIVE_WORKER_TRANSFER) return decodeWorkerTransferRequest(target, p);
    if (method === NATIVE_WORKER_SEND || method === NATIVE_WORKER_STEER) {
      const attachments = decodeAttachmentInputs(p.attachments);
      return {
        method,
        ...target,
        commandId: string(p, 'commandId'),
        text: sendText(p, attachments),
        ...(attachments ? { attachments } : {}),
      };
    }
    if (method === NATIVE_WORKER_UPLOAD_ATTACHMENT)
      return { method, ...target, attachment: decodeAttachmentChunk(p.attachment) };
    if (method === NATIVE_WORKER_CANCEL_COMMAND)
      return { method, ...target, commandId: string(p, 'commandId') };
    if (
      method === NATIVE_WORKER_CLOSE ||
      method === NATIVE_WORKER_INTERRUPT ||
      method === NATIVE_WORKER_CONFIRM_STOPPED
    )
      return { method, ...target, ...decodeCloseGuard(method, p) };
  }
  if (method === 'read' || method === NATIVE_WORKER_READ) {
    if (
      (p.after !== undefined && typeof p.after !== 'number') ||
      (p.limit !== undefined && typeof p.limit !== 'number')
    )
      throw new Error('Invalid cursor/limit');
    if (method === NATIVE_WORKER_READ)
      return {
        method,
        owner,
        id,
        leaseId: string(p, 'leaseId'),
        after: p.after,
        limit: p.limit,
        ...(p.generation !== undefined ? { generation: string(p, 'generation') } : {}),
      };
    return { method, owner, id, after: p.after, limit: p.limit };
  }
  if (method === 'send' || method === 'steer') return decodeSessionSend(method, owner, id, p);
  if (method === 'readAttachment') return { method, owner, id, ...decodeAttachmentPiece(p) };
  if (method === 'uploadAttachment')
    return { method, owner, id, attachment: decodeAttachmentChunk(p.attachment) };
  const queuedOrLifecycle = decodeQueuedOrLifecycleRequest(method, owner, id, p);
  if (queuedOrLifecycle) return queuedOrLifecycle;
  if (method === 'respond' || method === NATIVE_WORKER_RESPOND) {
    const v = object(p.response);
    const response: NativeSessionResponse = {};
    if (v.decision === 'approve' || v.decision === 'deny') response.decision = v.decision;
    if (v.answers !== undefined) {
      const answers = object(v.answers);
      response.answers = {};
      for (const [id, values] of Object.entries(answers)) {
        if (
          !Array.isArray(values) ||
          !values.every((value): value is string => typeof value === 'string')
        )
          throw new Error('Invalid native answers');
        response.answers[id] = values;
      }
    }
    if (Boolean(response.decision) === Boolean(response.answers))
      throw new Error('Supply a decision or answers');
    if (method === NATIVE_WORKER_RESPOND)
      return {
        method,
        owner,
        id,
        requestId: string(p, 'requestId'),
        response,
        generation: string(p, 'generation'),
        leaseId: string(p, 'leaseId'),
      };
    return { method, owner, id, requestId: string(p, 'requestId'), response };
  }
  throw new Error('Unknown native host method');
}
export { requestHost } from './ipc-transport.js';
