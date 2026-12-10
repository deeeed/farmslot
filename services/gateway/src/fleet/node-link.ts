import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { WebSocket } from 'ws';

import {
  isNodeLinkReceipt,
  NODE_LINK_LIMITS,
  type NodeLinkAuthority,
  type NodeLinkCommand,
  nodeLinkCommandDeadline,
  type NodeLinkCursor,
  NodeLinkFailure,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
  type NodeLinkTarget,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { assertCleanupCurrent, cleanupSignal, isInCleanupScope } from '../core/cleanup-scope.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { authorizeNodeLinkIntentGrant } from './node-link-authorize-retry.js';
import {
  assertIntentCapacityAvailable,
  ensureIntentCapacity,
} from './node-link-intent-eviction.js';
import {
  ensureIntentIndex,
  isIntent,
  loadRetainedIntent,
  type NodeLinkIntent,
  nodeLinkInvocationKey,
  pruneSettledIntents,
  writeIntent,
} from './node-link-intent-store.js';
import { usesNodeLink } from './node-link-policy.js';
import {
  closeoutWaitMs,
  commandRpcTimeoutMs,
  NODE_LINK_CANCEL_RPC_TIMEOUT_MS,
} from './node-link-timeouts.js';
import {
  awaitOwedCloseout,
  NodeExecUnconfirmedError,
  NodeTransportUnavailableError,
  retireBoundNodeRequest,
  sendNodeRequest,
} from './node-rpc.js';

export { getNodeLinkIntentIndexStatsForTests } from './node-link-intent-store.js';

export interface NodeLinkInvocation {
  /** Domain-owned stable key, including its existing workspace/operation generation. */
  commandId: string;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  root?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Opt interactive terminal setup probes into the reserved control lane. */
  lane?: 'control' | 'normal';
  assertCurrent(): void | Promise<void>;
  onDispatch?(node: ConnectedNode): void;
  onStarted?(command: NodeLinkCommand): void;
  onOutput?(stream: 'stdout' | 'stderr', text: string): void;
  onReset?(snapshot: unknown): void;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function createNodeLinkCommandId(timeoutMs = 60_000): string {
  return `nl1:${Date.now() + timeoutMs}:${randomUUID()}`;
}

function normalizeNodeLinkRpcError(error: unknown, defaultDetails?: { admitted: false }): unknown {
  if (error instanceof NodeLinkFailure) {
    return error.details?.admitted !== false && defaultDetails
      ? new NodeLinkFailure(error.code, error.message, { ...error.details, ...defaultDetails })
      : error;
  }
  if (error instanceof NodeExecUnconfirmedError || !(error instanceof Error)) {
    return error;
  }
  if (error instanceof NodeTransportUnavailableError) {
    return defaultDetails?.admitted === false && error.admitted !== false
      ? new NodeTransportUnavailableError(error.machine, error.reason, error.message, {
          cause: error,
          admitted: false,
        })
      : error;
  }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (!code) return error;
  const rawDetails = 'details' in error ? error.details : undefined;
  const details =
    rawDetails &&
    typeof rawDetails === 'object' &&
    'admitted' in rawDetails &&
    rawDetails.admitted === false
      ? ({ admitted: false } as const)
      : defaultDetails;
  return new NodeLinkFailure(code, error.message, details);
}

/** New mutation callers supply the key and domain fence; transport never invents a replay key. */
async function invokeUnqueued(
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
  lane: NodeLinkLane,
  preloadedIntent?: NodeLinkIntent,
): Promise<NodeLinkReceipt> {
  const { operation, input } = request;
  if (Buffer.byteLength(JSON.stringify(request)) > NODE_LINK_LIMITS.frameBytes - 16 * 1024)
    throw new NodeLinkFailure('FRAME_TOO_LARGE', 'Operation requires bounded chunks.');
  assertCleanupCurrent();
  if (!usesNodeLink(invocation.target.nodeId))
    throw new NodeLinkFailure(
      'NODE_LINK_DISABLED',
      'Node-link pilot is disabled for this machine.',
    );
  await invocation.assertCurrent();
  let intentSent = Boolean(preloadedIntent?.sent);
  const node = getNode(invocation.target.nodeId);
  if (!node || !node.observationAuthority?.())
    throw new NodeTransportUnavailableError(
      invocation.target.nodeId,
      !node ? 'not-connected' : 'disconnected',
      'Configured node link is offline.',
      !intentSent ? { admitted: false } : undefined,
    );
  if (
    node.nodeLink?.commands !== 1 ||
    !node.nodeLink.operations?.includes(operation) ||
    !node.nodePrincipal
  )
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Configured node link lacks this operation.',
    );
  if (
    node.nodePrincipal.principalId !== invocation.authority.executor.principalId ||
    node.nodePrincipal.generation !== invocation.authority.executor.generation
  )
    throw new NodeLinkFailure(
      'STALE_AUTHORITY',
      'Invocation executor differs from its enrolled node.',
      !intentSent ? { admitted: false } : undefined,
    );
  const assertCurrent = async () => {
    assertCleanupCurrent();
    await invocation.assertCurrent();
    invocation.signal?.throwIfAborted();
    if (getNode(node.machine) !== node || !node.observationAuthority?.())
      throw new NodeTransportUnavailableError(
        node.machine,
        'connection-replaced',
        'Node connection changed before admission.',
        !intentSent ? { admitted: false } : undefined,
      );
  };
  const call = async (method: string, params: unknown): Promise<unknown> => {
    await assertCurrent();
    const preAdmission =
      !intentSent && (method === 'node.link.status' || method === 'node.link.authorize');
    try {
      return await sendNodeRequest(node, method, params, {
        timeout: invocation.timeoutMs ?? 60_000,
        requireSameConnection: true,
      });
    } catch (error) {
      if (intentSent) {
        if (error instanceof NodeTransportUnavailableError) {
          throw new NodeExecUnconfirmedError(
            node.machine,
            invocation.commandId,
            error.reason,
            node.ws,
            undefined,
            error,
          );
        }
        const normalized = normalizeNodeLinkRpcError(error);
        if (normalized instanceof NodeLinkFailure && normalized.details?.admitted === false) {
          throw new NodeExecUnconfirmedError(
            node.machine,
            invocation.commandId,
            'disconnected',
            node.ws,
            undefined,
            normalized,
          );
        }
        throw normalized;
      }
      if (
        !preAdmission &&
        error instanceof NodeTransportUnavailableError &&
        error.admitted === false
      ) {
        throw new NodeTransportUnavailableError(error.machine, error.reason, error.message, {
          cause: error,
        });
      }
      throw normalizeNodeLinkRpcError(error, preAdmission ? { admitted: false } : undefined);
    }
  };
  await ready(node, call, assertCurrent, !intentSent);
  const file = path.join(
    farmslotHome(),
    'node-link-intents',
    encodeURIComponent(node.machine),
    `${sha256(invocation.commandId)}.json`,
  );
  let intent: NodeLinkIntent;
  if (preloadedIntent) {
    intent = preloadedIntent;
    if (
      intent.command.operation !== operation ||
      !isDeepStrictEqual(intent.command.input, input) ||
      !isDeepStrictEqual(intent.command.authority, invocation.authority) ||
      !isDeepStrictEqual(intent.command.target, invocation.target)
    )
      throw new NodeLinkFailure(
        'IDEMPOTENCY_CONFLICT',
        'Stored invocation key has different input or authority.',
      );
  } else {
    const directory = path.dirname(file);
    const index = await ensureIntentIndex(directory);
    await ensureIntentCapacity(node.machine, directory, index, file, (key) =>
      pendingInvocations.has(key),
    );
    assertIntentCapacityAvailable(node.machine, index);
    const expiresAt =
      nodeLinkCommandDeadline(invocation.commandId) ??
      Date.now() + (invocation.timeoutMs ?? 60_000);
    if (expiresAt <= Date.now())
      throw new NodeLinkFailure(
        'COMMAND_EXPIRED',
        'Expired command keys cannot be renewed after retention.',
        { admitted: false },
      );
    const command: NodeLinkCommand = {
      commandId: invocation.commandId,
      operation,
      input,
      authority: invocation.authority,
      target: invocation.target,
      expiresAt,
    };
    intent = {
      command,
      sent: false,
      grant: {
        authority: invocation.authority,
        target: invocation.target,
        expiresAt,
        operations: [operation],
        ...(invocation.root ? { root: invocation.root } : {}),
        ...(request.operation === 'process.run' ? { process: request.input } : {}),
        ...(request.operation === 'task.runtime' ? { task: request.input } : {}),
      },
    };
    await writeIntent(file, intent);
  }
  // Only fresh execution needs an execution grant; already-sent or settled intents
  // query receipts and closeout authority without consuming a node grant slot.
  if (!intent.sent && (!isNodeLinkReceipt(intent.receipt) || !intent.receipt.closeoutConfirmed)) {
    // The invocation's admission deadline is fixed. Renewing query authority cannot extend it.
    await authorizeNodeLinkIntentGrant(intent, call, invocation.signal, assertCurrent);
  }
  const heldInvocation = pendingInvocations.get(invocationKey(invocation));
  if (heldInvocation) {
    heldInvocation.command = intent.command;
    if (operation === 'process.run' || operation === 'task.runtime') {
      registerActiveStream(node.ws, invocation.commandId, heldInvocation);
    }
  }
  let receipt: unknown = intent.receipt;
  if (!isNodeLinkReceipt(receipt) || !receipt.closeoutConfirmed) {
    if (intent.sent) receipt = await call('node.link.receipt', intent.command);
    else {
      intentSent = true;
      intent.sent = true;
      await writeIntent(file, intent);
      let dispatched = false;
      let requestId: string | undefined;
      let response: Promise<unknown> | undefined;
      let cancelling: Promise<unknown> | undefined;
      let cancelled!: (outcome: Promise<unknown>) => void;
      const cancellation = new Promise<unknown>((resolve) => {
        cancelled = resolve;
      });
      const unconfirmed = (error: unknown) =>
        new NodeExecUnconfirmedError(
          node.machine,
          intent.command.commandId,
          error instanceof NodeTransportUnavailableError ? error.reason : 'timeout',
          node.ws,
          requestId ? awaitOwedCloseout(requestId, node.ws) : undefined,
          error instanceof NodeTransportUnavailableError && error.cause instanceof Error
            ? error
            : undefined,
        );
      const abort = () => {
        if (!dispatched || cancelling) return;
        cancelling = sendNodeRequest(node, 'node.link.cancel', intent.command, {
          timeout: NODE_LINK_CANCEL_RPC_TIMEOUT_MS,
          requireSameConnection: true,
        }).then(
          async (outcome) => {
            if (!isNodeLinkReceipt(outcome) || outcome.commandId !== intent.command.commandId)
              throw unconfirmed(undefined);
            if (outcome.closeoutConfirmed) return outcome;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                response!,
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => reject(unconfirmed(undefined)), closeoutWaitMs(request));
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          },
          (error: unknown) => {
            throw unconfirmed(error);
          },
        );
        cancelled(cancelling);
      };
      invocation.signal?.addEventListener('abort', abort, { once: true });
      try {
        await assertCurrent();
        invocation.signal?.throwIfAborted();
        const commandPayload =
          lane === 'control' && node.nodeLink.priority === 1
            ? { command: intent.command, priority: 'control' as const }
            : intent.command;
        response = sendNodeRequest(node, 'node.link.command', commandPayload, {
          timeout: commandRpcTimeoutMs(invocation.timeoutMs, request),
          requireSameConnection: true,
          onRequestId: (id) => {
            dispatched = true;
            requestId = id;
          },
          onSent: () => invocation.onDispatch?.(node),
        });
        // Prevent unhandled rejections if the other branch of Promise.race settles first
        // and retireBoundNodeRequest or late cancellation rejects the losing promise.
        void response.catch(() => undefined);
        void cancellation.catch(() => undefined);
        receipt = await Promise.race([response, cancellation]);
      } catch (error) {
        const refused =
          (error instanceof Error &&
            'details' in error &&
            error.details &&
            typeof error.details === 'object' &&
            'admitted' in error.details &&
            error.details.admitted === false) ||
          (error instanceof NodeTransportUnavailableError &&
            !(error instanceof NodeExecUnconfirmedError) &&
            error.admitted === false);
        if (!dispatched || refused) {
          // A definitive refusal may retry this same key. Ambiguous delivery never can.
          intent.sent = false;
          try {
            await sendNodeRequest(node, 'node.link.release', intent.command, {
              timeout: 5000,
              requireSameConnection: true,
            });
          } catch (cleanup) {
            if (!(cleanup instanceof NodeTransportUnavailableError))
              throw new AggregateError([error, cleanup], 'Refused operation grant cleanup failed.');
            intent.observationReleasePending = true;
          }
          await writeIntent(file, intent);
          throw normalizeNodeLinkRpcError(error, !dispatched ? { admitted: false } : undefined);
        }
        throw unconfirmed(error);
      } finally {
        invocation.signal?.removeEventListener('abort', abort);
        if (requestId)
          retireBoundNodeRequest(
            requestId,
            node.ws,
            new NodeTransportUnavailableError(
              node.machine,
              'timeout',
              'Durable operation outcome is tracked by its command receipt.',
            ),
          );
      }
    }
  }
  if (!isNodeLinkReceipt(receipt) || receipt.commandId !== invocation.commandId)
    throw new NodeLinkFailure(
      'INVALID_RECEIPT',
      'Node did not confirm the requested command identity.',
    );
  intent.receipt = receipt;
  const pending = pendingInvocations.get(invocationKey(invocation));
  if (pending) {
    await pending.delivery;
    const acknowledged = await pending.acknowledgments;
    if (!acknowledged.ok) pending.deliveryError = acknowledged.error;
  }
  await writeIntent(file, intent);
  if (
    !receipt.closeoutConfirmed &&
    !(receipt.state === 'failed' && receipt.error?.code === 'OUTCOME_UNKNOWN')
  )
    throw new NodeExecUnconfirmedError(node.machine, intent.command.commandId, 'timeout', node.ws);
  await pruneSettledIntents(path.dirname(file), file, (key) => pendingInvocations.has(key));
  // Observation cleanup has its own durable status; it cannot change a known execution outcome.
  try {
    if (getNode(node.machine) !== node || !node.observationAuthority?.())
      throw new NodeTransportUnavailableError(
        node.machine,
        'connection-replaced',
        'Observation owner connection changed after confirmed closeout.',
      );
    await sendNodeRequest(node, 'node.link.release', intent.command, {
      requireSameConnection: true,
      timeout: 5000,
    });
    intent.observationReleasePending = false;
  } catch (error) {
    if (
      !(error instanceof NodeTransportUnavailableError) &&
      !(error instanceof Error && 'code' in error && error.code === 'STALE_AUTHORITY')
    )
      throw error;
    intent.observationReleasePending = true;
  }
  await writeIntent(file, intent);
  if (receipt.state === 'failed' && receipt.error?.code === 'OUTCOME_UNKNOWN') return receipt;
  if (pending?.deliveryError) throw pending.deliveryError;
  const result = receipt.result;
  if (
    receipt.state === 'completed' &&
    result &&
    typeof result === 'object' &&
    'kind' in result &&
    result.kind === 'streamed-process-result'
  ) {
    if (
      !pending ||
      !('stdout' in result) ||
      !('stderr' in result) ||
      !('exitCode' in result) ||
      typeof result.exitCode !== 'number'
    )
      throw new NodeLinkFailure(
        'RESULT_EXPIRED',
        'Retained execution outcome has no complete output projection.',
      );
    const materialize = (stream: 'stdout' | 'stderr', expected: unknown) => {
      const text = pending.output[stream].join('');
      if (
        !expected ||
        typeof expected !== 'object' ||
        !('bytes' in expected) ||
        !('sha256' in expected) ||
        expected.bytes !== Buffer.byteLength(text) ||
        expected.sha256 !== sha256(text)
      )
        throw new NodeLinkFailure(
          'RESULT_EXPIRED',
          'Output window is incomplete; reconcile the known outcome without replay.',
        );
      return text;
    };
    return {
      ...receipt,
      result: {
        exitCode: result.exitCode,
        stdout: materialize('stdout', result.stdout),
        stderr: materialize('stderr', result.stderr),
      },
    };
  }
  return receipt;
}

/** A deliberate new domain attempt must settle its predecessor before choosing another key. */
export async function reconcileNodeLinkIntent(
  nodeId: string,
  commandId: string,
  options?: { confirmAbsentViaRelease?: boolean; allowReleasedFileOutcomeUnknown?: boolean },
): Promise<void> {
  const file = path.join(
    farmslotHome(),
    'node-link-intents',
    encodeURIComponent(nodeId),
    `${sha256(commandId)}.json`,
  );
  let intent: NodeLinkIntent;
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!isIntent(value))
      throw new NodeLinkFailure('INTENT_CORRUPT', 'Attempt outcome requires reconciliation.');
    intent = value;
  } catch (error) {
    // Attempt refs precede intent creation, and only expired settled intents are pruned.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  if (!intent.sent || intent.receipt?.closeoutConfirmed) return;
  const isInProcessFileOp =
    intent.command.operation === 'file.write-files' ||
    intent.command.operation === 'file.write-range' ||
    intent.command.operation === 'file.mkdir';
  if (intent.receipt?.state === 'failed' && intent.receipt.error?.code === 'OUTCOME_UNKNOWN') {
    if (intent.observationReleasePending) {
      const node = getNode(nodeId);
      if (
        node &&
        node.observationAuthority?.() &&
        node.nodePrincipal &&
        isDeepStrictEqual(node.nodePrincipal, intent.command.authority.executor)
      ) {
        try {
          await sendNodeRequest(node, 'node.link.release', intent.command, {
            timeout: 5000,
            requireSameConnection: true,
          });
          intent.observationReleasePending = false;
          await writeIntent(file, intent);
        } catch (error) {
          if (
            !(error instanceof NodeTransportUnavailableError) &&
            !(error instanceof Error && 'code' in error && error.code === 'STALE_AUTHORITY')
          )
            throw error;
        }
      }
    }
    // In-process node-link file writes cannot outlive the daemon that crashed. Once the
    // restarted node has accepted node.link.release (revoking the grant so the command
    // cannot re-run), overwrite-safe callers (such as review snapshot fences) can proceed.
    if (
      options?.allowReleasedFileOutcomeUnknown === true &&
      isInProcessFileOp &&
      !intent.observationReleasePending
    ) {
      return;
    }
    throw new NodeLinkFailure('OUTCOME_UNKNOWN', intent.receipt.error.message);
  }
  const node = getNode(nodeId);
  if (
    !node ||
    !node.observationAuthority?.() ||
    !node.nodePrincipal ||
    !isDeepStrictEqual(node.nodePrincipal, intent.command.authority.executor)
  )
    throw new NodeExecUnconfirmedError(nodeId, commandId, 'not-connected', node?.ws);
  // Receipt lookup validates the enrolled executor and command digest without an
  // execution grant; avoid renewing an execution grant while polling an unsettled command.
  // A transport refusal (including NODE_SHUTTING_DOWN / admitted: false) describes the
  // refused lookup, NOT the already-sent original command — convert it to unconfirmed.
  let receipt: unknown;
  try {
    receipt = await sendNodeRequest(node, 'node.link.receipt', intent.command, {
      timeout: 5000,
      requireSameConnection: true,
    });
  } catch (error) {
    if (error instanceof NodeTransportUnavailableError) {
      throw new NodeExecUnconfirmedError(
        nodeId,
        commandId,
        error.reason,
        node.ws,
        undefined,
        error,
      );
    }
    const normalized = normalizeNodeLinkRpcError(error);
    if (
      options?.confirmAbsentViaRelease === true &&
      normalized instanceof NodeLinkFailure &&
      normalized.code === 'RECEIPT_UNKNOWN'
    ) {
      // The enrolled node retains all active/unsettled receipts on disk and never evicts them.
      // Calling `node.link.release` atomically checks that no unsettled receipt exists and
      // revokes the execution grant so this command can never execute later (for example after
      // a gateway crash between persisting `intent.sent = true` and transmitting the command).
      await sendNodeRequest(node, 'node.link.release', intent.command, {
        timeout: 5000,
        requireSameConnection: true,
      });
      intent.sent = false;
      await writeIntent(file, intent);
      return;
    }
    if (
      normalized instanceof NodeLinkFailure &&
      (normalized.details?.admitted === false ||
        normalized.code === 'NODE_LINK_NOT_READY' ||
        normalized.code === 'CAPACITY' ||
        normalized.code === 'BACKPRESSURE')
    ) {
      throw new NodeExecUnconfirmedError(
        nodeId,
        commandId,
        'disconnected',
        node.ws,
        undefined,
        normalized,
      );
    }
    throw normalized;
  }
  if (
    isNodeLinkReceipt(receipt) &&
    receipt.commandId === commandId &&
    receipt.state === 'failed' &&
    receipt.error?.code === 'OUTCOME_UNKNOWN'
  ) {
    intent.receipt = receipt;
    intent.observationReleasePending = true;
    await writeIntent(file, intent);
    try {
      await sendNodeRequest(node, 'node.link.release', intent.command, {
        timeout: 5000,
        requireSameConnection: true,
      });
      intent.observationReleasePending = false;
      await writeIntent(file, intent);
    } catch (error) {
      if (
        !(error instanceof NodeTransportUnavailableError) &&
        !(error instanceof Error && 'code' in error && error.code === 'STALE_AUTHORITY')
      )
        throw error;
    }
    if (
      options?.allowReleasedFileOutcomeUnknown === true &&
      isInProcessFileOp &&
      !intent.observationReleasePending
    ) {
      return;
    }
    throw new NodeLinkFailure('OUTCOME_UNKNOWN', receipt.error.message);
  }
  if (!isNodeLinkReceipt(receipt) || receipt.commandId !== commandId || !receipt.closeoutConfirmed)
    throw new NodeExecUnconfirmedError(nodeId, commandId, 'timeout', node.ws);
  await completeReconciledCloseout(node, file, intent, receipt);
}

async function completeReconciledCloseout(
  node: ConnectedNode,
  file: string,
  intent: NodeLinkIntent,
  receipt: NodeLinkReceipt,
): Promise<void> {
  intent.receipt = receipt;
  await writeIntent(file, intent);
  await sendNodeRequest(node, 'node.link.release', intent.command, {
    timeout: 5000,
    requireSameConnection: true,
  });
  intent.observationReleasePending = false;
  await writeIntent(file, intent);
}

interface PendingInvocation {
  request: NodeLinkOperationRequest;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  result: Promise<NodeLinkReceipt>;
  cursor?: NodeLinkCursor;
  pendingAckCursor?: NodeLinkCursor;
  ackDraining?: boolean;
  acknowledgments: Promise<{ ok: true } | { ok: false; error: unknown }>;
  command?: NodeLinkCommand;
  streamSocket?: WebSocket;
  deliveryError?: unknown;
  controller: AbortController;
  assertCurrent: NodeLinkInvocation['assertCurrent'];
  delivery: Promise<void>;
  queuedDeliveryBytes: number;
  output: { stdout: string[]; stderr: string[]; bytes: number };
  onStarted?: NodeLinkInvocation['onStarted'];
  onOutput?: NodeLinkInvocation['onOutput'];
  onReset?: NodeLinkInvocation['onReset'];
}
const pendingInvocations = new Map<string, PendingInvocation>();
const activeStreamsBySocket = new WeakMap<WebSocket, Map<string, PendingInvocation>>();
const invocationKey = nodeLinkInvocationKey;

function registerActiveStream(socket: WebSocket, commandId: string, held: PendingInvocation): void {
  let byCommand = activeStreamsBySocket.get(socket);
  if (!byCommand) {
    byCommand = new Map();
    activeStreamsBySocket.set(socket, byCommand);
  }
  byCommand.set(commandId, held);
  held.streamSocket = socket;
}

function unregisterActiveStream(held: PendingInvocation, commandId: string): void {
  if (!held.streamSocket) return;
  const byCommand = activeStreamsBySocket.get(held.streamSocket);
  if (byCommand?.get(commandId) === held) {
    byCommand.delete(commandId);
    if (byCommand.size === 0) activeStreamsBySocket.delete(held.streamSocket);
  }
  held.streamSocket = undefined;
}

/**
 * Per-node gateway concurrency cap for normal `invokeNodeLink` operations.
 * Staying below `NODE_LINK_LIMITS.inFlight - NODE_LINK_LIMITS.reservedControl`
 * queues bursts cleanly in FIFO order on machines with >32 slots while keeping
 * `reservedControl` permits available for cleanup and control operations.
 */
export const NODE_LINK_GATEWAY_CONCURRENCY = Math.max(
  1,
  NODE_LINK_LIMITS.inFlight - NODE_LINK_LIMITS.reservedControl,
);

/**
 * Normal-lane queued byte cap; keeps the remaining fraction of
 * `NODE_LINK_LIMITS.queuedBytes` reserved for control, cleanup, and interactive
 * terminal attachments so bulk bursts cannot starve them out of the queue.
 */
export const NODE_LINK_NORMAL_QUEUED_BYTES = Math.floor(
  (NODE_LINK_LIMITS.queuedBytes * NODE_LINK_GATEWAY_CONCURRENCY) / NODE_LINK_LIMITS.inFlight,
);

type NodeLinkLane = 'normal' | 'control';

interface NodeLinkWaiter {
  lane: NodeLinkLane;
  bytes: number;
  wake: () => void;
}

interface NodeLinkConcurrencyState {
  activeNormal: number;
  activeControl: number;
  queuedBytes: number;
  controlWaiters: NodeLinkWaiter[];
  normalWaiters: NodeLinkWaiter[];
}
const nodeConcurrency = new Map<string, NodeLinkConcurrencyState>();

function laneQueuedBytesLimit(lane: NodeLinkLane): number {
  return lane === 'control' ? NODE_LINK_LIMITS.queuedBytes : NODE_LINK_NORMAL_QUEUED_BYTES;
}

function cleanupConcurrencyState(nodeId: string, state: NodeLinkConcurrencyState): void {
  if (
    state.activeNormal === 0 &&
    state.activeControl === 0 &&
    state.controlWaiters.length === 0 &&
    state.normalWaiters.length === 0 &&
    nodeConcurrency.get(nodeId) === state
  ) {
    nodeConcurrency.delete(nodeId);
  }
}

async function acquireNodeLinkSlot(
  nodeId: string,
  lane: NodeLinkLane,
  bytes: number,
  deadlineMs: number | undefined,
  signal?: AbortSignal,
): Promise<() => void> {
  signal?.throwIfAborted();
  let state = nodeConcurrency.get(nodeId);
  if (!state) {
    state = {
      activeNormal: 0,
      activeControl: 0,
      queuedBytes: 0,
      controlWaiters: [],
      normalWaiters: [],
    };
    nodeConcurrency.set(nodeId, state);
  }
  const totalActive = state.activeNormal + state.activeControl;
  const canAcquireNow =
    lane === 'control'
      ? totalActive < NODE_LINK_LIMITS.inFlight
      : state.activeNormal < NODE_LINK_GATEWAY_CONCURRENCY &&
        totalActive < NODE_LINK_LIMITS.inFlight &&
        state.controlWaiters.length === 0;
  if (canAcquireNow) {
    if (lane === 'control') state.activeControl += 1;
    else state.activeNormal += 1;
  } else {
    if (deadlineMs !== undefined && deadlineMs <= Date.now()) {
      cleanupConcurrencyState(nodeId, state);
      throw new NodeLinkFailure(
        'COMMAND_EXPIRED',
        'Command expired while waiting for node-link admission.',
        { admitted: false },
      );
    }
    if (state.queuedBytes + bytes > laneQueuedBytesLimit(lane)) {
      cleanupConcurrencyState(nodeId, state);
      throw new NodeLinkFailure('CAPACITY', 'Gateway node-link queue byte limit reached.', {
        admitted: false,
      });
    }
    state.queuedBytes += bytes;
    const queue = lane === 'control' ? state.controlWaiters : state.normalWaiters;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remove = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const idx = queue.indexOf(waiter);
        if (idx >= 0) {
          queue.splice(idx, 1);
          state!.queuedBytes -= bytes;
        }
        cleanupConcurrencyState(nodeId, state!);
      };
      const waiter: NodeLinkWaiter = {
        lane,
        bytes,
        // Permit is transferred directly by the releaser (active lane count already incremented).
        wake: () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          state!.queuedBytes -= bytes;
          resolve();
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        remove();
        reject(signal?.reason ?? new Error('Aborted while waiting for node-link capacity.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (deadlineMs !== undefined) {
        timer = setTimeout(
          () => {
            if (settled) return;
            settled = true;
            remove();
            reject(
              new NodeLinkFailure(
                'COMMAND_EXPIRED',
                'Command expired while waiting for node-link admission.',
                { admitted: false },
              ),
            );
          },
          Math.max(0, deadlineMs - Date.now()),
        );
      }
      queue.push(waiter);
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (lane === 'control') state!.activeControl -= 1;
    else state!.activeNormal -= 1;
    // Transfer capacity synchronously before waking the next eligible waiter so no
    // concurrent caller can slip in and exceed either lane's concurrency ceiling.
    if (
      state!.controlWaiters.length > 0 &&
      state!.activeNormal + state!.activeControl < NODE_LINK_LIMITS.inFlight
    ) {
      state!.activeControl += 1;
      state!.controlWaiters.shift()!.wake();
      return;
    }
    if (
      state!.normalWaiters.length > 0 &&
      state!.activeNormal < NODE_LINK_GATEWAY_CONCURRENCY &&
      state!.activeNormal + state!.activeControl < NODE_LINK_LIMITS.inFlight
    ) {
      state!.activeNormal += 1;
      state!.normalWaiters.shift()!.wake();
      return;
    }
    cleanupConcurrencyState(nodeId, state!);
  };
}

export async function invokeNodeLink(
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
): Promise<NodeLinkReceipt> {
  const key = invocationKey(invocation);
  const prior = pendingInvocations.get(key);
  if (prior) {
    if (
      !isDeepStrictEqual(prior.request, request) ||
      !isDeepStrictEqual(prior.target, invocation.target) ||
      !isDeepStrictEqual(prior.authority, invocation.authority)
    )
      throw new NodeLinkFailure(
        'IDEMPOTENCY_CONFLICT',
        'Concurrent invocation has different input or authority.',
      );
    await invocation.assertCurrent();
    return structuredClone(await prior.result);
  }
  const requestBytes = Buffer.byteLength(JSON.stringify(request));
  if (requestBytes > NODE_LINK_LIMITS.frameBytes - 16 * 1024)
    throw new NodeLinkFailure('FRAME_TOO_LARGE', 'Operation requires bounded chunks.');
  const lane: NodeLinkLane =
    invocation.lane === 'control' ||
    isInCleanupScope() ||
    request.operation === 'system.which' ||
    (request.operation === 'process.run' && request.input.terminal !== undefined)
      ? 'control'
      : 'normal';
  const intentFile = path.join(
    farmslotHome(),
    'node-link-intents',
    encodeURIComponent(invocation.target.nodeId),
    `${sha256(invocation.commandId)}.json`,
  );
  const controller = new AbortController();
  const callerSignal = cleanupSignal(invocation.signal);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  const held: PendingInvocation = {
    output: { stdout: [], stderr: [], bytes: 0 },
    acknowledgments: Promise.resolve({ ok: true }),
    onStarted: invocation.onStarted ? AsyncLocalStorage.bind(invocation.onStarted) : undefined,
    onOutput: invocation.onOutput ? AsyncLocalStorage.bind(invocation.onOutput) : undefined,
    onReset: invocation.onReset ? AsyncLocalStorage.bind(invocation.onReset) : undefined,
    request: structuredClone(request),
    target: structuredClone(invocation.target),
    authority: structuredClone(invocation.authority),
    controller,
    assertCurrent: AsyncLocalStorage.bind(invocation.assertCurrent),
    delivery: Promise.resolve(),
    queuedDeliveryBytes: 0,
    result: Promise.resolve().then(async () => {
      const retainedIntent = await loadRetainedIntent(intentFile);
      const receiptOnlyRetry = Boolean(
        retainedIntent && (retainedIntent.sent || retainedIntent.receipt?.closeoutConfirmed),
      );
      const admissionDeadline = receiptOnlyRetry
        ? undefined
        : retainedIntent
          ? retainedIntent.command.expiresAt
          : (nodeLinkCommandDeadline(invocation.commandId) ??
            (invocation.timeoutMs ? Date.now() + invocation.timeoutMs : undefined));
      const releaseSlot = receiptOnlyRetry
        ? undefined
        : await acquireNodeLinkSlot(
            held.target.nodeId,
            lane,
            requestBytes,
            admissionDeadline,
            signal,
          );
      try {
        return await invokeUnqueued(
          held.request,
          {
            ...invocation,
            target: held.target,
            authority: held.authority,
            signal,
          },
          lane,
          retainedIntent,
        );
      } finally {
        releaseSlot?.();
      }
    }),
  };
  pendingInvocations.set(key, held);
  try {
    return structuredClone(await held.result);
  } finally {
    unregisterActiveStream(held, invocation.commandId);
    if (pendingInvocations.get(key) === held) pendingInvocations.delete(key);
  }
}

async function ready(
  node: ConnectedNode,
  call: (method: string, params: unknown) => Promise<unknown>,
  assertCurrent: () => Promise<void>,
  neverSent = true,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await assertCurrent();
    const value = await call('node.link.status', {});
    if (value && typeof value === 'object' && 'ready' in value && value.ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new NodeLinkFailure(
    'NODE_LINK_NOT_READY',
    `Node ${node.machine} did not finish feature registration.`,
    neverSent ? { admitted: false } : undefined,
  );
}

/** Serialize application after the domain owner rechecks its lease, not merely its socket. */
export function acceptNodeLinkStream(socket: WebSocket, value: unknown): Promise<boolean> {
  const candidate = streamCandidate(socket, value);
  if (!candidate || candidate.deliveryError) return Promise.resolve(false);
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (candidate.queuedDeliveryBytes + bytes > NODE_LINK_LIMITS.streamBytes) {
    candidate.deliveryError = new NodeLinkFailure(
      'STREAM_BACKPRESSURE',
      'Authorized stream application queue is full.',
    );
    candidate.controller.abort(candidate.deliveryError);
    return Promise.resolve(false);
  }
  candidate.queuedDeliveryBytes += bytes;
  const applied = candidate.delivery.then(async () => {
    try {
      if (candidate.deliveryError) return false;
      await candidate.assertCurrent();
      return applyNodeLinkStream(socket, value);
    } finally {
      candidate.queuedDeliveryBytes -= bytes;
    }
  });
  const handled = applied.catch((error: unknown) => {
    candidate.deliveryError ??= error;
    candidate.controller.abort(candidate.deliveryError);
    return false;
  });
  candidate.delivery = handled.then(() => undefined);
  return handled;
}

function streamCandidate(socket: WebSocket, value: unknown): PendingInvocation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const payload = value as Record<string, unknown>;
  const frame = payload.kind === 'frame' ? payload.frame : undefined;
  const data = frame && typeof frame === 'object' && 'payload' in frame ? frame.payload : undefined;
  const commandId =
    data && typeof data === 'object' && 'commandId' in data ? data.commandId : payload.commandId;
  if (typeof commandId !== 'string') return undefined;
  const held = activeStreamsBySocket.get(socket)?.get(commandId);
  if (!held) return undefined;
  const node = getNode(held.target.nodeId);
  return node?.ws === socket && node.observationAuthority?.() ? held : undefined;
}

/** Only the currently enrolled socket can publish into its pending authorized operation. */
function applyNodeLinkStream(socket: WebSocket, value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  const frame = payload.kind === 'frame' ? payload.frame : undefined;
  const data = frame && typeof frame === 'object' && 'payload' in frame ? frame.payload : undefined;
  const commandId =
    data && typeof data === 'object' && 'commandId' in data ? data.commandId : payload.commandId;
  if (typeof commandId !== 'string') return false;
  const candidate = streamCandidate(socket, value);
  if (!candidate || candidate.deliveryError) return false;
  let cursor: NodeLinkCursor;
  if (payload.kind === 'frame') {
    if (
      !frame ||
      typeof frame !== 'object' ||
      !('target' in frame) ||
      !('authority' in frame) ||
      !isDeepStrictEqual(frame.target, candidate.target) ||
      !isDeepStrictEqual(frame.authority, candidate.authority) ||
      !('streamId' in frame) ||
      typeof frame.streamId !== 'string' ||
      !('incarnation' in frame) ||
      typeof frame.incarnation !== 'string' ||
      !('offset' in frame) ||
      typeof frame.offset !== 'number' ||
      !Number.isSafeInteger(frame.offset) ||
      frame.offset < 1 ||
      !data ||
      typeof data !== 'object' ||
      !('text' in data) ||
      typeof data.text !== 'string' ||
      !('stream' in data) ||
      (data.stream !== 'stdout' && data.stream !== 'stderr')
    )
      return false;
    cursor = { streamId: frame.streamId, incarnation: frame.incarnation, offset: frame.offset };
    if (
      candidate.cursor &&
      (candidate.cursor.streamId !== cursor.streamId ||
        candidate.cursor.incarnation !== cursor.incarnation)
    )
      candidate.deliveryError = new NodeLinkFailure(
        'SOURCE_REPLACED',
        'Output needs a bounded snapshot.',
      );
    if (candidate.cursor && cursor.offset <= candidate.cursor.offset) return true;
    if (cursor.offset !== (candidate.cursor?.offset ?? 0) + 1)
      candidate.deliveryError = new NodeLinkFailure(
        'STREAM_GAP',
        'Output is not contiguous; resynchronize before applying it.',
      );
    if (!candidate.deliveryError) {
      const limit =
        candidate.request.operation === 'process.run'
          ? candidate.request.input.maxOutputBytes
          : candidate.request.operation === 'task.runtime'
            ? 8 * 1024 * 1024
            : 0;
      const terminal =
        candidate.request.operation === 'process.run' &&
        candidate.request.input.terminal !== undefined;
      if (!terminal) candidate.output.bytes += Buffer.byteLength(data.text);
      if (candidate.output.bytes > limit)
        candidate.deliveryError = new NodeLinkFailure(
          'RESULT_TOO_LARGE',
          'Output exceeded its approved bound.',
        );
      else if (!terminal) candidate.output[data.stream].push(data.text);
      try {
        if ('kind' in data && data.kind === 'started') {
          if (!candidate.command) return false;
          candidate.onStarted?.(candidate.command);
        } else candidate.onOutput?.(data.stream, data.text);
      } catch (error) {
        candidate.deliveryError = error;
      }
    }
  } else if (payload.kind === 'reset') {
    const next = payload.cursor;
    if (
      !next ||
      typeof next !== 'object' ||
      !('streamId' in next) ||
      typeof next.streamId !== 'string' ||
      !('incarnation' in next) ||
      typeof next.incarnation !== 'string' ||
      !('offset' in next) ||
      typeof next.offset !== 'number' ||
      !Number.isSafeInteger(next.offset) ||
      next.offset < 0
    )
      return false;
    cursor = { streamId: next.streamId, incarnation: next.incarnation, offset: next.offset };
    if (candidate.onReset) {
      try {
        candidate.onReset(payload.snapshot);
      } catch (error) {
        candidate.deliveryError = error;
      }
    } else
      candidate.deliveryError = new NodeLinkFailure(
        'STREAM_RESET_REQUIRED',
        'Output consumer must replace its projection from the snapshot.',
      );
  } else return false;
  if (candidate.deliveryError) {
    candidate.controller.abort(candidate.deliveryError);
    return false;
  }
  candidate.cursor = cursor;
  const node = getNode(candidate.target.nodeId);
  if (!node || node.ws !== socket) return false;
  const command = candidate.command;
  if (!command) return false;
  scheduleStreamAck(candidate, node, command, cursor);
  return true;
}

/** `node.link.ack` is cumulative on the node, so coalescing queued cursors avoids one serial RTT per 8 KiB frame. */
function scheduleStreamAck(
  candidate: PendingInvocation,
  node: ConnectedNode,
  command: NodeLinkCommand,
  cursor: NodeLinkCursor,
): void {
  candidate.pendingAckCursor = cursor;
  if (candidate.ackDraining) return;
  candidate.ackDraining = true;
  candidate.acknowledgments = candidate.acknowledgments.then(async (previous) => {
    if (!previous.ok) {
      candidate.ackDraining = false;
      return previous;
    }
    try {
      while (candidate.pendingAckCursor) {
        const ackCursor = candidate.pendingAckCursor;
        candidate.pendingAckCursor = undefined;
        await sendNodeRequest(
          node,
          'node.link.ack',
          { command, cursor: ackCursor },
          { requireSameConnection: true },
        );
      }
      return { ok: true } as const;
    } catch (error) {
      const ackError =
        error instanceof NodeTransportUnavailableError && error.admitted === false
          ? new NodeTransportUnavailableError(
              error.machine,
              'disconnected',
              `Stream acknowledgment failed after command admission: ${error.message}`,
              { cause: error },
            )
          : error;
      candidate.deliveryError = ackError;
      candidate.controller.abort(ackError);
      return { ok: false, error: ackError } as const;
    } finally {
      candidate.ackDraining = false;
    }
  });
}

/** Metadata has no mutation/replay ambiguity, but keeps the same authenticated node path. */
export async function inspectNodeLinkPrograms(
  machine: string,
  programs: string[],
): Promise<{ paths: Record<string, string | null> }> {
  const node = getNode(machine);
  if (!node?.nodePrincipal)
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Node identity is unavailable for inventory.',
    );
  const principal = currentSessionOriginator();
  const id = createNodeLinkCommandId();
  const receipt = await invokeNodeLink(
    { operation: 'system.which', input: { programs } },
    {
      commandId: id,
      target: { nodeId: machine, resourceId: `inventory:${id}` },
      authority: {
        requester:
          principal.kind === 'principal'
            ? { principalId: principal.principalId, generation: principal.principalGeneration ?? 0 }
            : { kind: 'system' },
        executor: node.nodePrincipal,
        grantId: id,
        approvalId: id,
        approval: 'framework',
      },
      assertCurrent: () => {
        if (getNode(machine) !== node)
          throw new NodeLinkFailure('STALE_SOCKET', 'Inventory target changed.');
      },
    },
  );
  const result = receipt.result;
  if (
    receipt.state !== 'completed' ||
    !result ||
    typeof result !== 'object' ||
    !('paths' in result) ||
    !result.paths ||
    typeof result.paths !== 'object'
  )
    throw new NodeLinkFailure('INVALID_RECEIPT', 'Node binary inventory did not complete.');
  const paths: Record<string, string | null> = Object.create(null);
  for (const program of programs) {
    const value: unknown = Reflect.get(result.paths, program);
    if (value !== null && typeof value !== 'string')
      throw new NodeLinkFailure('INVALID_RECEIPT', 'Invalid binary inventory result.');
    paths[program] = value;
  }
  return { paths };
}
