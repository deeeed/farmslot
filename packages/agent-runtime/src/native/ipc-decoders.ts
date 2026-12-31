import {
  isPrivacyTier,
  NATIVE_ATTACHMENT_MAX_COUNT,
  NATIVE_QUEUED_EDIT_MAX_BYTES,
  NATIVE_SESSION_ARCHIVE_LIMIT,
  type NativeChatAttachmentInput,
  type NativeSessionCreateParams,
  type NativeSessionRequester,
  normalizeNativeSessionEnv,
  type PrivacyTier,
} from '@farmslot/protocol';

import type { NativeAttachmentPiece } from './attachment-read.js';
import type { NativeAttachmentChunkPayload } from './attachments.js';
import { parseSessionModelTarget } from './session-model-target.js';
import { NATIVE_WORKER_CLOSE } from './worker-launch.js';

export const NATIVE_QUEUED_STEER_ALL_MAX_IDS = 100;

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected IPC object');
  return value as Record<string, unknown>;
}

function nonemptyString(p: Record<string, unknown>, key: string): string {
  if (typeof p[key] !== 'string' || !p[key].trim()) throw new Error(`Invalid IPC ${key}`);
  return p[key];
}

/** Copies a create request's Observable Work choice. A run worker reports its own checklist. */
export function applyObservableWork(
  params: NativeSessionCreateParams,
  value: unknown,
  isWorker = false,
): void {
  if (value === undefined) return;
  if (typeof value !== 'boolean' || isWorker)
    throw Object.assign(
      new Error(
        isWorker
          ? 'Worker sessions do not accept observableWork'
          : 'observableWork must be true or false',
      ),
      { code: 'INVALID_PARAMS' },
    );
  params.observableWork = value;
}

export function applyCreateEnv(
  params: NativeSessionCreateParams,
  raw: Record<string, unknown>,
  isWorker: boolean,
): void {
  if (raw.env === undefined) return;
  if (isWorker) throw new Error('Worker sessions do not accept standalone env overrides');
  const parsed = normalizeNativeSessionEnv(raw.env);
  if (!parsed.ok) throw new Error(parsed.error);
  if (parsed.env !== undefined) params.env = parsed.env;
}

export function decodeArchiveIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length > NATIVE_SESSION_ARCHIVE_LIMIT ||
    !ids.every(
      (id) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id),
    )
  )
    throw new Error('Invalid IPC ids');
  return ids as string[];
}

export interface WorkerContinuation {
  method: 'continueWorker';
  owner: string;
  requester: NativeSessionRequester;
  source: ReturnType<typeof decodeWorkerSource>;
}

export function decodeWorkerSource(p: Record<string, unknown>) {
  return {
    workerOwner: nonemptyString(p, 'workerOwner'),
    sessionId: nonemptyString(p, 'sessionId'),
    generation: nonemptyString(p, 'generation'),
    leaseId: nonemptyString(p, 'leaseId'),
    runner: nonemptyString(p, 'runner'),
    runnerSessionId: nonemptyString(p, 'runnerSessionId'),
    stateDirectory:
      p.stateDirectory === undefined ? undefined : nonemptyString(p, 'stateDirectory'),
  };
}

/** The exact worker process and lease a control request addresses. */
export function decodeWorkerTarget(owner: string, id: string, p: Record<string, unknown>) {
  return {
    owner,
    id,
    generation: nonemptyString(p, 'generation'),
    leaseId: nonemptyString(p, 'leaseId'),
  };
}

/** A close that applies only while this failed command is still the worker's last input. */
export function decodeCloseGuard(method: unknown, p: Record<string, unknown>) {
  return method === NATIVE_WORKER_CLOSE && p.ifFailedCommandId !== undefined
    ? { ifFailedCommandId: nonemptyString(p, 'ifFailedCommandId') }
    : {};
}

export function decodeAttachmentInputs(value: unknown): NativeChatAttachmentInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > NATIVE_ATTACHMENT_MAX_COUNT)
    throw new Error('Invalid IPC attachments');
  if (value.length === 0) return undefined;
  return value.map((item) => {
    const entry = objectValue(item);
    return { attachmentId: nonemptyString(entry, 'attachmentId') };
  });
}

export function decodeAttachmentPiece(entry: Record<string, unknown>): NativeAttachmentPiece {
  if (typeof entry.chunkIndex !== 'number') throw new Error('Invalid IPC attachment chunk');
  const worker = entry.worker === undefined ? undefined : objectValue(entry.worker);
  return {
    attachmentId: nonemptyString(entry, 'attachmentId'),
    chunkIndex: entry.chunkIndex,
    ...(worker
      ? {
          worker: {
            leaseId: nonemptyString(worker, 'leaseId'),
            generation: nonemptyString(worker, 'generation'),
          },
        }
      : {}),
  };
}

export function decodeAttachmentChunk(value: unknown): NativeAttachmentChunkPayload {
  const entry = objectValue(value);
  if (
    typeof entry.filename !== 'string' ||
    typeof entry.mimeType !== 'string' ||
    typeof entry.byteLength !== 'number' ||
    typeof entry.chunkIndex !== 'number' ||
    typeof entry.chunkCount !== 'number' ||
    typeof entry.contentBase64 !== 'string'
  )
    throw new Error('Invalid IPC attachment chunk');
  return {
    attachmentId: nonemptyString(entry, 'attachmentId'),
    filename: entry.filename,
    mimeType: entry.mimeType,
    byteLength: entry.byteLength,
    chunkIndex: entry.chunkIndex,
    chunkCount: entry.chunkCount,
    contentBase64: entry.contentBase64,
  };
}

export function decodeQueuedEditText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw Object.assign(new Error('Queued message text must be a nonempty string'), {
      code: 'INVALID_PARAMS',
    });
  }
  if (Buffer.byteLength(value, 'utf8') > NATIVE_QUEUED_EDIT_MAX_BYTES) {
    throw Object.assign(
      new Error(`Queued message text exceeds ${NATIVE_QUEUED_EDIT_MAX_BYTES} bytes`),
      { code: 'INVALID_PARAMS' },
    );
  }
  return value;
}

/** The journal event a request names, at the route and again at the host. */
export function eventSequence(p: Record<string, unknown>): number {
  if (typeof p.sequence !== 'number' || !Number.isInteger(p.sequence) || p.sequence < 1)
    throw Object.assign(new Error('sequence must be a positive integer'), {
      code: 'INVALID_PARAMS',
    });
  return p.sequence;
}

export function decodeSteerAllCommandIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > NATIVE_QUEUED_STEER_ALL_MAX_IDS ||
    !value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  ) {
    throw Object.assign(
      new Error(
        `commandIds must be an array of up to ${NATIVE_QUEUED_STEER_ALL_MAX_IDS} nonempty strings`,
      ),
      { code: 'INVALID_PARAMS' },
    );
  }
  return value as string[];
}

export function decodeQueuedOrLifecycleRequest(
  method: unknown,
  owner: string,
  id: string,
  p: Record<string, unknown>,
) {
  if (method === 'cancelCommand') {
    return {
      method: 'cancelCommand' as const,
      owner,
      id,
      commandId: nonemptyString(p, 'commandId'),
    };
  }
  if (method === 'editQueued') {
    return {
      method: 'editQueued' as const,
      owner,
      id,
      commandId: nonemptyString(p, 'commandId'),
      text: decodeQueuedEditText(p.text),
    };
  }
  if (method === 'steerAllQueued') {
    const commandIds = decodeSteerAllCommandIds(p.commandIds);
    return { method: 'steerAllQueued' as const, owner, id, ...(commandIds ? { commandIds } : {}) };
  }
  if (method === 'interrupt') return { method: 'interrupt' as const, owner, id };
  if (method === 'close') {
    if (p.ifIdle !== undefined && typeof p.ifIdle !== 'boolean') {
      throw new Error('Invalid native close ifIdle flag');
    }
    return { method: 'close' as const, owner, id, ...(p.ifIdle ? { ifIdle: true } : {}) };
  }
  if (method === 'setModel')
    return { method: 'setModel' as const, owner, id, ...parseSessionModelTarget(p) };
  if (method === 'restoreFiles')
    return { method: 'restoreFiles' as const, owner, id, sequence: eventSequence(p) };
  if (method === 'switchProfile') {
    let profileId: string | null | undefined;
    if (p.profileId === null || p.profileId === undefined) profileId = p.profileId;
    else if (typeof p.profileId === 'string' && p.profileId.trim()) profileId = p.profileId.trim();
    else throw new Error('profileId must be a nonempty string or null');
    const accountContextId =
      p.accountContextId !== undefined ? nonemptyString(p, 'accountContextId') : undefined;
    if (profileId && !accountContextId)
      throw new Error('accountContextId is required when switching to a named profile');
    if (p.privacyTier !== undefined && !isPrivacyTier(p.privacyTier))
      throw new Error('Unknown privacy tier');
    return {
      method: 'switchProfile' as const,
      owner,
      id,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(accountContextId !== undefined ? { accountContextId } : {}),
      ...(p.privacyTier !== undefined ? { privacyTier: p.privacyTier as PrivacyTier } : {}),
    };
  }
  return undefined;
}

export type QuotaRequest =
  | { method: 'quotaStates'; owner: string; ids: string[] }
  | { method: 'quotaRead'; owner: string; id: string };

export function decodeQuotaRequest(
  method: unknown,
  owner: string,
  p: Record<string, unknown>,
): QuotaRequest | undefined {
  if (method === 'quotaRead') return { method, owner, id: nonemptyString(p, 'id') };
  if (method !== 'quotaStates') return undefined;
  const { ids } = p;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string'))
    throw new Error('Invalid native session IDs');
  return { method, owner, ids };
}

export interface SessionSendRequest {
  method: 'send' | 'steer';
  owner: string;
  id: string;
  commandId: string;
  text: string;
  attachments?: NativeChatAttachmentInput[];
  /** `send` only: refuse unless this is still the session's newest command. */
  expectedLastCommandId?: string;
}

export function sessionSendRequest(
  method: SessionSendRequest['method'],
  owner: string,
  id: string,
  commandId: string,
  text: string,
  attachments?: NativeChatAttachmentInput[],
  expectedLastCommandId?: string,
): SessionSendRequest {
  return {
    method,
    owner,
    id,
    commandId,
    text,
    ...(attachments?.length ? { attachments } : {}),
    ...(expectedLastCommandId !== undefined ? { expectedLastCommandId } : {}),
  };
}

export function sendText(
  p: Record<string, unknown>,
  attachments?: NativeChatAttachmentInput[],
): string {
  if (typeof p.text !== 'string') throw new Error('Invalid IPC text');
  if (!p.text.trim() && !attachments?.length) throw new Error('Invalid IPC text');
  return p.text;
}

export function decodeSessionSend(
  method: SessionSendRequest['method'],
  owner: string,
  id: string,
  p: Record<string, unknown>,
): SessionSendRequest {
  const attachments = decodeAttachmentInputs(p.attachments);
  const expected =
    p.expectedLastCommandId === undefined ? undefined : nonemptyString(p, 'expectedLastCommandId');
  const text = sendText(p, attachments);
  return sessionSendRequest(
    method,
    owner,
    id,
    nonemptyString(p, 'commandId'),
    text,
    attachments,
    expected,
  );
}
