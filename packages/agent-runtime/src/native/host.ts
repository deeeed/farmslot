import { chmodSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { NATIVE_SESSION_COMMAND_SUPERSEDED } from '@farmslot/protocol';

import { flushDeltasOnStop } from './manager/delta-batch.js';
import { RUNNER_AUTH_REQUIRED_CODE } from './auth-error.js';
import { NativeConversationSubscription } from './conversation.js';
import { NATIVE_HOST_VERSION_SKEW } from './host-unavailable.js';
import { authenticated, decodeRequest, type HostIdentity, object } from './ipc.js';
import { collectBoundedUtf8 } from './ipc-transport.js';
import { NativeSessionManager } from './manager.js';
import { privateDirectory, readJson } from './storage.js';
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
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_TRANSFER,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
} from './worker-launch.js';

// The supervisor must durably register this PID before the host can bind or launch.
// A disconnect during module loading has already emitted its event.
if (!process.connected) throw new Error('Native supervisor stopped before host registration');
await new Promise<void>((resolve, reject) => {
  process.once('message', (message) => {
    if (message === 'start') resolve();
    else reject(new Error('Invalid native host startup release'));
  });
  process.once('disconnect', () =>
    reject(new Error('Native supervisor stopped before host registration')),
  );
});
const root = process.argv[2]!;
const identity = readJson<HostIdentity>(join(root, 'host.json'));
const manager = new NativeSessionManager(
  join(root, 'sessions'),
  identity.executionNodeId ?? 'local',
);

flushDeltasOnStop();

const STANDALONE_ACTION_METHODS = [
  'send',
  'steer',
  'quotaRead',
  'rename',
  'switchProfile',
  'setModel',
  'restoreFiles',
  'cancelCommand',
  'editQueued',
  'steerAllQueued',
  'respond',
  'interrupt',
  'close',
] as const;
type StandaloneActionRequest = Extract<
  ReturnType<typeof decodeRequest>,
  { method: (typeof STANDALONE_ACTION_METHODS)[number] }
>;

function isStandaloneAction(p: ReturnType<typeof decodeRequest>): p is StandaloneActionRequest {
  return STANDALONE_ACTION_METHODS.some((method) => method === p.method);
}

const PRESERVED_HOST_ERROR_CODES = new Set<string>([
  'NOT_FOUND',
  'ALREADY_CONSUMED',
  'INVALID_PARAMS',
  'NATIVE_SESSION_BUSY',
  NATIVE_SESSION_COMMAND_SUPERSEDED,
  NATIVE_HOST_VERSION_SKEW,
  RUNNER_AUTH_REQUIRED_CODE,
]);

function formatHostErrorPayload(error: unknown): string {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
    ...(code && PRESERVED_HOST_ERROR_CODES.has(code)
      ? {
          errorCode: code,
          ...(error instanceof Error &&
          'userAction' in error &&
          typeof error.userAction === 'string'
            ? { userAction: error.userAction }
            : {}),
        }
      : {}),
  });
}

async function dispatchStandaloneAction(p: StandaloneActionRequest): Promise<unknown> {
  manager.assertUnmanagedSession(p.owner, p.id);
  switch (p.method) {
    case 'send':
      return manager.send(
        p.owner,
        p.id,
        p.commandId,
        p.text,
        p.attachments,
        p.expectedLastCommandId,
      );
    case 'steer':
      return manager.steer(p.owner, p.id, p.commandId, p.text, p.attachments);
    case 'quotaRead':
      return manager.quotaRead(p.owner, p.id);
    case 'rename':
      return manager.rename(p.owner, p.id, p.name);
    case 'switchProfile':
      return manager.switchProfile(p.owner, p.id, {
        profileId: p.profileId,
        accountContextId: p.accountContextId,
        privacyTier: p.privacyTier,
      });
    case 'setModel':
      return manager.setModel(p.owner, p.id, {
        model: p.model,
        effort: p.effort,
        expected: p.expected,
      });
    case 'restoreFiles':
      return manager.restoreFiles(p.owner, p.id, p.sequence);
    case 'cancelCommand':
      return manager.cancelCommand(p.owner, p.id, p.commandId);
    case 'editQueued':
      return manager.editQueuedCommand(p.owner, p.id, p.commandId, p.text);
    case 'steerAllQueued':
      return manager.steerAllQueued(p.owner, p.id, p.commandIds);
    case 'respond':
      return manager.respond(p.owner, p.id, p.requestId, p.response);
    case 'interrupt':
      return manager.interrupt(p.owner, p.id);
    case 'close':
      return manager.close(p.owner, p.id, p.ifIdle ? { ifIdle: true } : undefined);
  }
}

function startStandalone(
  p: Extract<ReturnType<typeof decodeRequest>, { method: 'continueWorker' | 'ensure' | 'create' }>,
) {
  if (p.method === 'continueWorker') return manager.continueWorker(p);
  if (p.method === 'create')
    return manager.create(p.owner, p.params, undefined, p.requester, p.executable);
  return manager.ensure(p.owner, p.params, undefined, p.requester, p.executable, p.environment);
}

const server = createServer({ allowHalfOpen: true }, (socket) => {
  socket.setTimeout(50_000, () => socket.destroy());
  const input = collectBoundedUtf8(1024 * 1024, () => socket.destroy());
  socket.on('error', (error: NodeJS.ErrnoException) => {
    // Peer loss only ends this RPC. The host and its operation remain authoritative.
    if (!['EPIPE', 'ECONNRESET'].includes(error.code ?? '')) throw error;
  });
  socket.on('data', (chunk: Buffer) => input.push(chunk));
  const commandObservation = new AbortController();
  let subscription: NativeConversationSubscription | undefined;
  socket.on('close', () => {
    subscription?.stop();
    commandObservation.abort();
  });
  socket.on('end', () => {
    void (async () => {
      try {
        const envelope = object(JSON.parse(input.text()));
        if (!authenticated(envelope.token, identity.token))
          throw new Error('Native IPC authentication failed');
        const p = decodeRequest(envelope.request);
        if (p.method === 'subscribe') {
          socket.setTimeout(0);
          const journal = manager.conversation(p.owner, p.id, p.leaseId, p.generation);
          const write = (value: unknown) => {
            if (socket.destroyed) return;
            const encoded = JSON.stringify({ value }) + '\n';
            if (socket.writableLength + Buffer.byteLength(encoded) > 1024 * 1024) {
              subscription?.stop();
              const terminal =
                JSON.stringify({ value: { kind: 'terminal', reason: 'resync-required' } }) + '\n';
              if (socket.writableLength + Buffer.byteLength(terminal) > 1024 * 1024)
                socket.destroy();
              else socket.end(terminal);
              return;
            }
            socket.write(encoded);
          };
          subscription = new NativeConversationSubscription(journal, p.after, (update) => {
            write(update);
            if (update.kind === 'terminal') socket.end();
          });
          // Node's stream preserves write order; the client sees this result before any live frame.
          write(subscription.initial);
          subscription.start();
          if (subscription.initial.kind === 'terminal') {
            subscription.stop();
            socket.end();
          }
          return;
        }
        let value: unknown;
        if (isStandaloneAction(p)) {
          value = await dispatchStandaloneAction(p);
        } else
          switch (p.method) {
            case 'prepareUpgrade':
              if (p.idleRunners) {
                const busy = manager.prepareIdleRunnerUpgrade();
                value = { idle: busy.length === 0, busy };
              } else value = { idle: manager.prepareUpgrade() };
              break;
            case NATIVE_WORKER_COMPACT:
              socket.setTimeout(185_000);
              value = await manager.compactWorker(
                p.owner,
                p.id,
                p.generation,
                p.leaseId,
                p.compaction,
              );
              break;
            case 'commandStatus':
              value = p.waitForAcceptance
                ? await manager.waitCommandStatus(
                    p.owner,
                    p.id,
                    p.commandId,
                    commandObservation.signal,
                  )
                : manager.commandStatus(p.owner, p.id, p.commandId);
              break;
            case 'inspect':
              value = manager.inspect(p.owner, p.id);
              break;
            case NATIVE_WORKER_READ:
              value = manager.readWorker(p.owner, p.id, p.leaseId, p.after, p.limit, p.generation);
              break;
            case 'setApprovalMode':
              value = await manager.setApprovalMode(p.owner, p.id, p.approvalMode);
              break;
            case 'continueWorker':
            case 'create':
            case 'ensure':
              value = await startStandalone(p);
              break;
            case NATIVE_WORKER_ENSURE:
              value = await manager.ensure(p.owner, p.params, p.launch);
              break;
            case NATIVE_WORKER_RESUME:
              value = await manager.resumeWorker(p.owner, p.params, p.launch);
              break;
            case NATIVE_WORKER_TRANSFER:
              value = manager.transferWorker(
                p.owner,
                p.id,
                p.generation,
                p.leaseId,
                p.launch,
                p.previousFilesystemPolicy,
              );
              break;
            case NATIVE_WORKER_CANCEL:
              value = await manager.cancelWorker(
                p.owner,
                p.id,
                p.leaseId,
                p.generation,
                p.sourceLeaseId,
                p.resumeCommandId,
              );
              break;
            case NATIVE_WORKER_SEND:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = await manager.send(p.owner, p.id, p.commandId, p.text, p.attachments);
              break;
            case NATIVE_WORKER_STEER:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = await manager.steer(p.owner, p.id, p.commandId, p.text, p.attachments);
              break;
            case NATIVE_WORKER_UPLOAD_ATTACHMENT:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = await manager.uploadAttachment(p.owner, p.id, p.attachment);
              break;
            case NATIVE_WORKER_CANCEL_COMMAND:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = manager.cancelCommand(p.owner, p.id, p.commandId);
              break;
            case NATIVE_WORKER_RESPOND:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = await manager.respond(p.owner, p.id, p.requestId, p.response);
              break;
            case NATIVE_WORKER_CLOSE:
              value = await manager.closeWorker(
                p.owner,
                p.id,
                p.generation,
                p.leaseId,
                p.ifFailedCommandId,
              );
              break;
            case NATIVE_WORKER_CONFIRM_STOPPED:
              value = await manager.confirmWorkerStopped(p.owner, p.id, p.generation, p.leaseId);
              break;
            case NATIVE_WORKER_INTERRUPT:
              manager.assertWorkerLease(p.owner, p.id, p.generation, p.leaseId);
              value = await manager.interrupt(p.owner, p.id);
              break;
            case 'archiveSessions':
              value = manager.archiveSessions(p.owner, p.ids);
              break;
            case 'quotaStates':
              value = manager.quotaStates(p.owner, p.ids);
              break;
            case 'listWaits':
              value = manager.listWaits(p.owner);
              break;
            case 'list':
              value = manager.list(p.owner, p.id);
              break;
            case 'read':
              value = manager.read(p.owner, p.id, p.after, p.limit);
              break;
            case 'readAttachment':
              value = manager.readAttachment(p.owner, p.id, p);
              break;
            case 'uploadAttachment':
              manager.assertUnmanagedSession(p.owner, p.id);
              value = await manager.uploadAttachment(p.owner, p.id, p.attachment);
              break;
          }
        if (!socket.destroyed) socket.end(JSON.stringify({ value: value ?? null }));
      } catch (error) {
        if (!socket.destroyed) socket.end(formatHostErrorPayload(error));
      }
    })();
  });
});
privateDirectory(join(identity.socket, '..'));
try {
  unlinkSync(identity.socket);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
server.listen(identity.socket, () => {
  chmodSync(identity.socket, 0o600);
  process.send?.('ready');
  void manager.resumeHostStopped((message) =>
    process.stderr.write(`${new Date().toISOString()} ${message}\n`),
  );
});
