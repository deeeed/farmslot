import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_TRANSFER,
} from '@farmslot/agent-runtime/native';
import { NATIVE_SESSION_COMMAND_STATUS } from '@farmslot/agent-runtime/native/service';
import {
  isRecord,
  Methods,
  type NativeSessionRequester,
  nativeSessionSummary,
  normalizeAdvertisedCommandsForSession,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';

const SINGLE_SESSION_METHODS: ReadonlySet<string> = new Set([
  Methods.NATIVE_SESSION_CREATE,
  Methods.NATIVE_SESSION_ENSURE,
  Methods.NATIVE_SESSION_READ,
  Methods.NATIVE_SESSION_RENAME,
  Methods.NATIVE_SESSION_SET_MODEL,
  Methods.NATIVE_SESSION_RESTORE_FILES,
  Methods.NATIVE_SESSION_SWITCH_PROFILE,
  NATIVE_SESSION_COMMAND_STATUS,
  NATIVE_WORKER_READ,
  Methods.NATIVE_SESSION_CLOSE,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_TRANSFER,
]);

function assertValidRemoteSessionIdentity(options: {
  info: unknown;
  method: string;
  hasSession: boolean;
  executionNodeId: string;
  owner: string;
  params: Record<string, unknown>;
  requester?: NativeSessionRequester;
}): void {
  const { info, method, hasSession, executionNodeId, owner, params, requester } = options;
  const record = isRecord(info) ? info : undefined;
  if (
    requester &&
    method === Methods.NATIVE_SESSION_CREATE &&
    !params.resumeSessionId &&
    (!record ||
      record.requestedByPrincipalId !== requester.principalId ||
      record.requestedByPrincipalGeneration !== requester.principalGeneration)
  ) {
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      'Native node omitted requester attribution',
    );
  }
  const idValid = typeof record?.id === 'string' && Boolean(record.id.trim());
  const idMatches =
    !hasSession || method === Methods.NATIVE_SESSION_CREATE || record?.id === params.sessionId;
  const profileMatches =
    params.profileId === undefined
      ? true
      : params.profileId === null
        ? record?.profileId === undefined
        : record?.profileId === params.profileId &&
          record?.accountContextId === params.accountContextId;
  if (
    !record ||
    record.executionNodeId !== executionNodeId ||
    record.ownerPrincipalId !== owner ||
    !profileMatches ||
    !idValid ||
    !idMatches
  ) {
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      'Native node returned a mismatched session identity',
    );
  }
}

function boundRemoteSessionCommands(result: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(result.session) || !Array.isArray(result.session.availableCommands)) return result;
  if (!result.session.availableCommands.length) return result;
  const bounded = normalizeAdvertisedCommandsForSession(result.session.availableCommands);
  const nextSession = { ...result.session };
  if (bounded) nextSession.availableCommands = bounded;
  else delete nextSession.availableCommands;
  return { ...result, session: nextSession };
}

/**
 * Validate remote node session ownership/identity, project list responses to summaries,
 * and bound remote session `availableCommands` descriptions at the gateway boundary.
 */
export function normalizeRemoteNativeSessionResponse(options: {
  method: string;
  result: unknown;
  executionNodeId: string;
  owner: string;
  params: Record<string, unknown>;
  requester?: NativeSessionRequester;
}): unknown {
  const { method, result, executionNodeId, owner, params, requester } = options;
  const hasSession =
    SINGLE_SESSION_METHODS.has(method) ||
    (method === NATIVE_WORKER_CANCEL && isRecord(result) && 'session' in result);
  if (!hasSession && method !== Methods.NATIVE_SESSION_LIST) return result;
  if (!isRecord(result))
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      'Native node returned an invalid session response',
    );
  const sessions = hasSession
    ? 'session' in result
      ? [result.session]
      : undefined
    : Array.isArray(result.sessions)
      ? result.sessions
      : undefined;
  if (!sessions)
    throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'Native node omitted session identity');

  for (const info of sessions) {
    assertValidRemoteSessionIdentity({
      info,
      method,
      hasSession,
      executionNodeId,
      owner,
      params,
      requester,
    });
  }

  // A node on an older release still sends full rows; the list contract is summaries.
  if (method === Methods.NATIVE_SESSION_LIST)
    return { ...result, sessions: sessions.map(nativeSessionSummary) };
  return boundRemoteSessionCommands(result);
}
