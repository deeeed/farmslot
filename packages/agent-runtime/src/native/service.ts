import {
  NATIVE_ATTACHMENT_MAX_COUNT,
  type NativeChatAttachmentInput,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  type NativeSessionRequester,
  type NativeSessionResponse,
  normalizeNativeSessionEnv,
  normalizeNativeSessionName,
} from '@farmslot/protocol';
import { isNativeResultSchema } from '@farmslot/protocol/recipe/pipeline-visual-judgments';
import { Methods } from '@farmslot/protocol/rpc';

import type { NativeAttachmentChunkPayload } from './attachments.js';
import { nativeTurnDiff } from './checkpoint.js';
import { type NativeSessionClient, observeExistingNativeHost } from './client.js';
import {
  NATIVE_HOST_REPLY_UNKNOWN,
  NATIVE_HOST_UNAVAILABLE,
  NATIVE_HOST_VERSION_SKEW,
  NATIVE_SOURCE_UNAVAILABLE,
  preservedNativeHostCode,
} from './host-unavailable.js';
import { decodeQueuedEditText, decodeSteerAllCommandIds } from './ipc-decoders.js';
import { NATIVE_PROFILE_METHODS, routeNativeProfile } from './profile-service.js';
import { nativeWorkspaceChanges, nativeWorkspaceDiff, nativeWorkspaceList } from './workspace.js';
import { readWorkspaceFile } from './workspace-files.js';

export { parseNativeSessionRequester } from './requester.js';

export class NativeSessionMethodError extends Error {
  constructor(
    readonly code:
      | 'INVALID_PARAMS'
      | 'NATIVE_SESSION_ERROR'
      | 'NATIVE_SESSION_BUSY'
      | 'NOT_FOUND'
      | 'ALREADY_CONSUMED'
      | typeof NATIVE_HOST_UNAVAILABLE
      | typeof NATIVE_HOST_VERSION_SKEW
      | typeof NATIVE_SOURCE_UNAVAILABLE
      | typeof NATIVE_HOST_REPLY_UNKNOWN,
    message: string,
  ) {
    super(message);
    this.name = 'NativeSessionMethodError';
  }
}

/**
 * One changed file's diff between the checkpoints of the `turn.changes` event at `sequence`. A
 * pinned worker reads that event within its own lease, as it reads the rest of its history.
 */
async function turnDiff(
  client: NativeSessionClient,
  principal: string,
  session: NativeSessionInfo,
  params: Record<string, unknown>,
  path: string,
): Promise<string> {
  const sequence = params.sequence;
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'sequence must be a positive integer');
  const lease = session.workerManaged ? session.workerLeaseId : undefined;
  const page = lease
    ? // A sequence outside the lease's window is not this worker's.
      await client
        .readWorker(principal, session.id, lease, sequence - 1, 1)
        .catch((error: unknown) => {
          if (/history cursor/.test((error as Error).message)) return undefined;
          throw error;
        })
    : await client.read(principal, session.id, sequence - 1, 1);
  const [event] = page?.events ?? [];
  const changes = event?.sequence === sequence && event.type === 'turn.changes' && event.changes;
  if (!changes || !changes.from || !changes.to || !changes.files.some((file) => file.path === path))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'That turn lists no such changed file');
  const diff = await nativeTurnDiff(session.cwd, session.id, changes.from, changes.to, path);
  if (diff === undefined)
    throw new NativeSessionMethodError('NOT_FOUND', "This turn's changes are no longer retained");
  return diff;
}

/** A send's `delivery`: `steer`, or none for an ordinary send. */
export function nativeSendDelivery(params: Record<string, unknown>): 'steer' | undefined {
  if (params.delivery === undefined || params.delivery === 'steer') return params.delivery;
  throw new NativeSessionMethodError('INVALID_PARAMS', "delivery must be 'steer'");
}

function string(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value.trim())
    throw new NativeSessionMethodError('INVALID_PARAMS', `${key} must be a nonempty string`);
  return value;
}

function parseAttachmentInputs(
  params: Record<string, unknown>,
): NativeChatAttachmentInput[] | undefined {
  if (params.attachments === undefined) return undefined;
  if (!Array.isArray(params.attachments))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'attachments must be an array');
  if (params.attachments.length > NATIVE_ATTACHMENT_MAX_COUNT)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      `At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message`,
    );
  if (params.attachments.length === 0) return undefined;
  return params.attachments.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new NativeSessionMethodError('INVALID_PARAMS', 'Each attachment must be an object');
    const attachmentId = (item as Record<string, unknown>).attachmentId;
    if (typeof attachmentId !== 'string' || !attachmentId.trim())
      throw new NativeSessionMethodError(
        'INVALID_PARAMS',
        'attachmentId must be a nonempty string',
      );
    return { attachmentId: attachmentId.trim() };
  });
}

function parseAttachmentChunk(params: Record<string, unknown>): NativeAttachmentChunkPayload {
  const attachmentId = string(params, 'attachmentId');
  const filename = typeof params.filename === 'string' ? params.filename : '';
  const mimeType = typeof params.mimeType === 'string' ? params.mimeType : '';
  const byteLength = params.byteLength;
  const chunkIndex = params.chunkIndex;
  const chunkCount = params.chunkCount;
  const contentBase64 = params.contentBase64;
  if (
    typeof byteLength !== 'number' ||
    typeof chunkIndex !== 'number' ||
    typeof chunkCount !== 'number' ||
    typeof contentBase64 !== 'string'
  ) {
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'Attachment upload requires byteLength, chunkIndex, chunkCount, and contentBase64',
    );
  }
  return {
    attachmentId,
    filename,
    mimeType,
    byteLength,
    chunkIndex,
    chunkCount,
    contentBase64,
  };
}

export interface NativeSessionRouteOptions {
  executable?: string;
  resolveExecutable?: (runner: string) => Promise<string | undefined> | string | undefined;
}

const QUEUED_OR_LIFECYCLE_METHODS = new Set<string>([
  Methods.NATIVE_SESSION_INTERRUPT,
  Methods.NATIVE_SESSION_CANCEL,
  Methods.NATIVE_SESSION_EDIT_QUEUED,
  Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
  Methods.NATIVE_SESSION_CLOSE,
]);

function toNativeSessionMethodError(error: unknown): NativeSessionMethodError {
  if (error instanceof NativeSessionMethodError) return error;
  const code = (error as { code?: string }).code;
  const message = (error as Error).message;
  if (
    code === 'NOT_FOUND' ||
    code === 'ALREADY_CONSUMED' ||
    code === 'INVALID_PARAMS' ||
    code === 'NATIVE_SESSION_BUSY'
  ) {
    return new NativeSessionMethodError(code, message);
  }
  const preserved = preservedNativeHostCode(error);
  if (preserved) return new NativeSessionMethodError(preserved, message);
  return new NativeSessionMethodError('NATIVE_SESSION_ERROR', message);
}

async function routeQueuedOrLifecycleMethod(
  client: NativeSessionClient,
  principal: string,
  method: string,
  p: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case Methods.NATIVE_SESSION_INTERRUPT:
      await client.interrupt(principal, string(p, 'sessionId'));
      return { interrupted: true };
    case Methods.NATIVE_SESSION_CANCEL:
      return {
        receipt: await client.cancelCommand(
          principal,
          string(p, 'sessionId'),
          string(p, 'commandId'),
        ),
      };
    case Methods.NATIVE_SESSION_EDIT_QUEUED:
      return {
        receipt: await client.editQueued(
          principal,
          string(p, 'sessionId'),
          string(p, 'commandId'),
          decodeQueuedEditText(p.text),
        ),
      };
    case Methods.NATIVE_SESSION_STEER_ALL_QUEUED:
      return await client.steerAllQueued(
        principal,
        string(p, 'sessionId'),
        decodeSteerAllCommandIds(p.commandIds),
      );
    case Methods.NATIVE_SESSION_CLOSE:
      await client.close(principal, string(p, 'sessionId'));
      return {
        closed: true,
        session: (await client.read(principal, string(p, 'sessionId'))).session,
      };
    default:
      throw new Error('Unknown native session method');
  }
}

function applyRouteSessionEnv(params: NativeSessionCreateParams, rawEnv: unknown): void {
  if (rawEnv === undefined) return;
  const parsedEnv = normalizeNativeSessionEnv(rawEnv);
  if (!parsedEnv.ok) throw new NativeSessionMethodError('INVALID_PARAMS', parsedEnv.error);
  if (parsedEnv.env !== undefined) params.env = parsedEnv.env;
}

export async function routeNativeSession(
  client: NativeSessionClient,
  principal: string,
  method: string,
  value: unknown,
  requester?: NativeSessionRequester,
  options?: NativeSessionRouteOptions,
): Promise<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'Expected native session parameters');
  const p = value as Record<string, unknown>;
  for (const key of [
    'owner',
    'ownerId',
    'ownerPrincipalId',
    'ownerGeneration',
    'requester',
    'requestedByPrincipalId',
    'requestedByPrincipalGeneration',
  ])
    if (key in p)
      throw new NativeSessionMethodError(
        'INVALID_PARAMS',
        'Native owner and requester are server-derived',
      );
  if ('executable' in p)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'Runner executable is server-derived');
  if ('launch' in p)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'Worker launch settings are supplied by run dispatch',
    );
  if (p.executionNodeId !== undefined && p.executionNodeId !== client.executionNodeId)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'Native session targets another execution node',
    );
  try {
    // Public standalone access is fenced by the gateway; trusted farm callers also read here.
    // The host still requires a current worker lease for every worker mutation.
    if (NATIVE_PROFILE_METHODS.includes(method))
      return await routeNativeProfile(client, principal, method, p, {
        resolveExecutable: options?.resolveExecutable,
      });
    if (QUEUED_OR_LIFECYCLE_METHODS.has(method))
      return await routeQueuedOrLifecycleMethod(client, principal, method, p);
    switch (method) {
      case Methods.NATIVE_SESSION_WORKSPACE_LIST:
      case Methods.NATIVE_SESSION_WORKSPACE_READ:
      case Methods.NATIVE_SESSION_WORKSPACE_CHANGES:
      case Methods.NATIVE_SESSION_WORKSPACE_DIFF:
      case Methods.NATIVE_SESSION_TURN_DIFF: {
        const sessionId = string(p, 'sessionId');
        const inspect = async () => {
          const { session } = await client.read(principal, sessionId, undefined, 1);
          if (session.workerManaged) {
            const worker = p.worker;
            if (!worker || typeof worker !== 'object' || Array.isArray(worker))
              throw new Error('Worker workspace requires its pinned run context');
            const target = worker as Record<string, unknown>;
            if (
              session.workerLeaseId !== target.leaseId ||
              session.generation !== target.generation ||
              ['closed', 'failed', 'closing'].includes(session.state)
            )
              throw new Error(
                'Current workspace is unavailable for a closed or transferred worker',
              );
          } else if (p.worker !== undefined)
            throw new Error('Worker workspace target is not a worker');
          return session;
        };
        const session = await inspect();
        let result: unknown;
        if (method === Methods.NATIVE_SESSION_WORKSPACE_CHANGES)
          result = await nativeWorkspaceChanges(session.cwd);
        else {
          const path = string(p, 'path');
          if (method === Methods.NATIVE_SESSION_TURN_DIFF)
            result = { path, diff: await turnDiff(client, principal, session, p, path) };
          else if (method === Methods.NATIVE_SESSION_WORKSPACE_LIST)
            result = await nativeWorkspaceList(session.cwd, path);
          else if (method === Methods.NATIVE_SESSION_WORKSPACE_DIFF)
            result = { path, diff: await nativeWorkspaceDiff(session.cwd, path) };
          else result = await readWorkspaceFile(session.cwd, path);
        }
        // File reads await the OS. Refuse their result if a handoff won during that await.
        if (session.workerManaged) await inspect();
        return result;
      }
      case Methods.NATIVE_SESSION_CREATE:
      case Methods.NATIVE_SESSION_ENSURE: {
        const params: NativeSessionCreateParams = {
          runner: string(p, 'runner'),
          cwd: string(p, 'cwd'),
        };
        if (p.approvalMode !== undefined) {
          if (p.approvalMode !== 'ask' && p.approvalMode !== 'bypass')
            throw new NativeSessionMethodError('INVALID_PARAMS', 'Unknown native approval mode');
          params.approvalMode = p.approvalMode;
        }
        if (p.model !== undefined) params.model = string(p, 'model');
        if (p.effort !== undefined) params.effort = string(p, 'effort');
        if (p.resultSchema !== undefined) {
          if (!isNativeResultSchema(p.resultSchema))
            throw new NativeSessionMethodError(
              'INVALID_PARAMS',
              'Unsupported native result schema',
            );
          params.resultSchema = p.resultSchema;
        }
        if (p.profileId !== undefined) params.profileId = string(p, 'profileId');
        if (p.accountContextId !== undefined)
          params.accountContextId = string(p, 'accountContextId');
        if (p.mode !== undefined) {
          if (p.mode !== 'default' && p.mode !== 'plan')
            throw new NativeSessionMethodError('INVALID_PARAMS', 'Unknown native interaction mode');
          params.mode = p.mode;
        }
        if (p.name !== undefined) {
          const parsedName = normalizeNativeSessionName(p.name);
          if (!parsedName.ok)
            throw new NativeSessionMethodError('INVALID_PARAMS', parsedName.error);
          if (parsedName.name !== undefined) params.name = parsedName.name;
        }
        applyRouteSessionEnv(params, p.env);
        const resolvedExecutable =
          options?.executable ?? (await options?.resolveExecutable?.(params.runner))?.trim();
        if (method === Methods.NATIVE_SESSION_ENSURE) {
          if (p.resumeSessionId !== undefined)
            throw new NativeSessionMethodError(
              'INVALID_PARAMS',
              'Reserved sessionId is not for resume',
            );
          return {
            session: await client.ensure(
              principal,
              {
                ...params,
                sessionId: string(p, 'sessionId'),
              },
              requester,
              resolvedExecutable || undefined,
            ),
          };
        }
        if (p.resumeSessionId !== undefined) params.resumeSessionId = string(p, 'resumeSessionId');
        return {
          session: await client.create(
            principal,
            params,
            requester,
            resolvedExecutable || undefined,
          ),
        };
      }
      case Methods.NATIVE_SESSION_SET_APPROVAL_MODE:
        if (p.approvalMode !== 'ask' && p.approvalMode !== 'bypass')
          throw new NativeSessionMethodError('INVALID_PARAMS', 'Unknown native approval mode');
        return {
          session: await client.setApprovalMode(principal, string(p, 'sessionId'), p.approvalMode),
        };
      case Methods.NATIVE_SESSION_RENAME: {
        if (!('name' in p))
          throw new NativeSessionMethodError('INVALID_PARAMS', 'name must be a string or null');
        const parsedName = normalizeNativeSessionName(p.name);
        if (!parsedName.ok) throw new NativeSessionMethodError('INVALID_PARAMS', parsedName.error);
        return {
          session: await client.rename(principal, string(p, 'sessionId'), parsedName.name ?? null),
        };
      }
      case Methods.NATIVE_SESSION_LIST:
        return { sessions: await client.list(principal) };
      case Methods.NATIVE_SESSION_READ:
        if (p.limit !== undefined && typeof p.limit !== 'number')
          throw new NativeSessionMethodError('INVALID_PARAMS', 'limit must be an integer');
        if (p.after !== undefined && typeof p.after !== 'number')
          throw new NativeSessionMethodError('INVALID_PARAMS', 'after must be an integer');
        return await observeExistingNativeHost(() =>
          client.read(
            principal,
            string(p, 'sessionId'),
            p.after as number | undefined,
            p.limit as number | undefined,
          ),
        );
      case Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD: {
        return await client.uploadAttachment(
          principal,
          string(p, 'sessionId'),
          parseAttachmentChunk(p),
        );
      }
      case Methods.NATIVE_SESSION_SEND: {
        const commandId = string(p, 'commandId');
        const attachments = parseAttachmentInputs(p);
        const text =
          typeof p.text === 'string' && (p.text.trim() || attachments?.length)
            ? p.text
            : (() => {
                throw new NativeSessionMethodError(
                  'INVALID_PARAMS',
                  'text must be a nonempty string unless attachments are included',
                );
              })();
        return nativeSendDelivery(p) === 'steer'
          ? await client.steer(principal, string(p, 'sessionId'), commandId, text, attachments)
          : await client.send(principal, string(p, 'sessionId'), commandId, text, attachments);
      }
      case Methods.NATIVE_SESSION_RESPOND: {
        const response: NativeSessionResponse = {};
        if (p.decision !== undefined) {
          if (p.decision !== 'approve' && p.decision !== 'deny')
            throw new NativeSessionMethodError('INVALID_PARAMS', 'Unknown approval decision');
          response.decision = p.decision;
        }
        if (p.answers !== undefined) {
          if (
            !p.answers ||
            typeof p.answers !== 'object' ||
            Array.isArray(p.answers) ||
            !Object.values(p.answers).every(
              (answers) =>
                Array.isArray(answers) && answers.every((answer) => typeof answer === 'string'),
            )
          )
            throw new NativeSessionMethodError(
              'INVALID_PARAMS',
              'answers must map question IDs to string arrays',
            );
          response.answers = p.answers as Record<string, string[]>;
        }
        if (Boolean(response.decision) === Boolean(response.answers))
          throw new NativeSessionMethodError(
            'INVALID_PARAMS',
            'Supply either a decision or answers',
          );
        await client.respond(principal, string(p, 'sessionId'), string(p, 'requestId'), response);
        return { responded: true };
      }
      default:
        throw new Error('Unknown native session method');
    }
  } catch (error) {
    throw toNativeSessionMethodError(error);
  }
}
