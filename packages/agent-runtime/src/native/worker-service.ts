import { type NativeSessionClient, observeExistingNativeHost } from './client.js';
import { preservedNativeHostCode } from './host-unavailable.js';
import { decodeRequest } from './ipc.js';
import { NativeSessionMethodError } from './service.js';
import {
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
  NATIVE_WORKER_STATE,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_TRANSFER,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
} from './worker-launch.js';

function decodeWorkerRequest(method: string, owner: string, params: Record<string, unknown>) {
  try {
    return decodeRequest({
      method,
      owner,
      params,
      launch: params.launch,
      previousFilesystemPolicy: params.previousFilesystemPolicy,
      id: params.sessionId,
      generation: params.generation,
      leaseId: params.leaseId,
      sourceLeaseId: params.sourceLeaseId,
      resumeCommandId: params.resumeCommandId,
      ifFailedCommandId: params.ifFailedCommandId,
      commandId: params.commandId,
      text: params.text,
      attachments: params.attachments,
      attachment: params.attachment,
      compaction: params.compaction,
      requestId: params.requestId,
      response: params.response,
      after: params.after,
      limit: params.limit,
    });
  } catch (error) {
    throw new NativeSessionMethodError('INVALID_PARAMS', (error as Error).message);
  }
}

function requiredEvalCapsule(version: unknown): number | undefined {
  if (version === undefined || typeof version === 'number') return version;
  throw new NativeSessionMethodError('INVALID_PARAMS', 'Expected an eval capsule version');
}

/** Private execution-node operation. The gateway derives launch settings from its run/slot config. */
export async function routeNativeWorkerSession(
  client: NativeSessionClient,
  owner: string,
  method: string,
  value: unknown,
): Promise<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'Expected native worker parameters');
  const params = value as Record<string, unknown>;
  if (params.executionNodeId !== undefined && params.executionNodeId !== client.executionNodeId)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'Native worker targets another execution node',
    );
  if (method === NATIVE_WORKER_STATE) {
    if (
      typeof params.sessionId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(params.sessionId)
    )
      throw new NativeSessionMethodError('INVALID_PARAMS', 'Expected a reserved worker session ID');
    return {
      stateDirectory: client.prepareWorkerState(owner, params.sessionId),
      supportsContextCompaction: client.metadata().supportsWorkerCompaction,
    };
  }
  const request = decodeWorkerRequest(method, owner, params);
  const evalCapsule = requiredEvalCapsule(params.evalCapsuleVersion);
  try {
    if (request.method === NATIVE_WORKER_COMPACT)
      return await client.compact(
        owner,
        { sessionId: request.id, generation: request.generation, leaseId: request.leaseId },
        request.compaction,
      );
    if (request.method === NATIVE_WORKER_READ)
      return await observeExistingNativeHost(() =>
        client.readWorker(
          owner,
          request.id,
          request.leaseId,
          request.after,
          request.limit,
          request.generation,
        ),
      );
    if (request.method === NATIVE_WORKER_RESPOND) {
      await client.respondWorker(
        owner,
        { sessionId: request.id, generation: request.generation, leaseId: request.leaseId },
        request.requestId,
        request.response,
      );
      return { responded: true };
    }
    if (request.method === NATIVE_WORKER_CANCEL)
      return await client.cancelWorker(owner, {
        sessionId: request.id,
        generation: request.generation,
        leaseId: request.leaseId,
        sourceLeaseId: request.sourceLeaseId,
        resumeCommandId: request.resumeCommandId,
      });
    if (request.method === NATIVE_WORKER_ENSURE)
      return {
        session: await client.ensureWorker(owner, request.params, request.launch, evalCapsule),
      };
    if (request.method === NATIVE_WORKER_RESUME)
      return {
        session: await client.resumeWorker(owner, request.params, request.launch, evalCapsule),
      };
    if (
      request.method === NATIVE_WORKER_SEND ||
      request.method === NATIVE_WORKER_STEER ||
      request.method === NATIVE_WORKER_UPLOAD_ATTACHMENT ||
      request.method === NATIVE_WORKER_CANCEL_COMMAND ||
      request.method === NATIVE_WORKER_CLOSE ||
      request.method === NATIVE_WORKER_CONFIRM_STOPPED ||
      request.method === NATIVE_WORKER_INTERRUPT ||
      request.method === NATIVE_WORKER_TRANSFER
    ) {
      const target = {
        sessionId: request.id,
        generation: request.generation,
        leaseId: request.leaseId,
      };
      if (request.method === NATIVE_WORKER_SEND)
        return await client.sendWorker(
          owner,
          target,
          request.commandId,
          request.text,
          request.attachments,
        );
      if (request.method === NATIVE_WORKER_STEER)
        return await client.steerWorker(
          owner,
          target,
          request.commandId,
          request.text,
          request.attachments,
        );
      if (request.method === NATIVE_WORKER_UPLOAD_ATTACHMENT)
        return await client.uploadAttachmentWorker(owner, target, request.attachment);
      if (request.method === NATIVE_WORKER_CANCEL_COMMAND)
        return { receipt: await client.cancelCommandWorker(owner, target, request.commandId) };
      if (request.method === NATIVE_WORKER_CLOSE)
        return {
          closed: true,
          session: await client.closeWorker(owner, target, request.ifFailedCommandId),
        };
      if (request.method === NATIVE_WORKER_CONFIRM_STOPPED)
        return { session: await client.confirmWorkerStopped(owner, target) };
      if (request.method === NATIVE_WORKER_TRANSFER) {
        const prev = request.previousFilesystemPolicy;
        return { session: await client.transferWorker(owner, target, request.launch, prev) };
      }
      await client.interruptWorker(owner, target);
      return { interrupted: true };
    }
    throw new NativeSessionMethodError('INVALID_PARAMS', 'Unknown native worker operation');
  } catch (error) {
    if (error instanceof NativeSessionMethodError) throw error;
    if ((error as { code?: string }).code === 'NOT_FOUND')
      throw new NativeSessionMethodError('NOT_FOUND', (error as Error).message);
    // ENSURE refused by a host that never answered sent nothing. Keep that code so a
    // launch can wait for the next host instead of failing its step.
    const preserved = preservedNativeHostCode(error);
    if (preserved) throw new NativeSessionMethodError(preserved, (error as Error).message);
    throw new NativeSessionMethodError('NATIVE_SESSION_ERROR', (error as Error).message);
  }
}
