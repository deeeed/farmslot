import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  isEphemeralNodeLinkRequest,
  isNodeLinkReceipt,
  isRecord,
  type NodeLinkCapabilities,
  nodeLinkCommandDeadline,
  NodeLinkFailure,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { assertCleanupCurrent, cleanupSignal, isInCleanupScope } from '../core/cleanup-scope.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { acquireNodeLinkSlot } from './node-link-admission.js';
import {
  authorizeNodeLinkIntentGrant,
  isRetryableNodeLinkAuthorizeError,
  renewedIntentGrant,
} from './node-link-authorize-retry.js';
import {
  assertInvocationCurrent,
  awaitNodeLinkReady,
  bindNodeLinkStdin,
  inlineGrantFits,
  materializeStreamedResult,
  nodeLinkCommandParams,
  type NodeLinkLane,
  nodeLinkRequestBytes,
  normalizeNodeLinkRpcError,
  requireInvocationNode,
} from './node-link-connection.js';
import { invokeEphemeralNodeLink } from './node-link-ephemeral.js';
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
import {
  type NodeLinkInvocation,
  type PendingInvocation,
  pendingInvocations,
  registerActiveStream,
  unregisterActiveStream,
} from './node-link-stream.js';
import {
  closeoutWaitMs,
  commandRpcTimeoutMs,
  NODE_LINK_CANCEL_RPC_TIMEOUT_MS,
} from './node-link-timeouts.js';
import { awaitOwedCloseout } from './node-owed-closeouts.js';
import {
  NodeExecUnconfirmedError,
  NodeTransportUnavailableError,
  retireBoundNodeRequest,
  sendNodeRequest,
} from './node-rpc.js';
import { nodeLinkOffline } from './node-transport-errors.js';

export {
  NODE_LINK_GATEWAY_CONCURRENCY,
  NODE_LINK_NORMAL_QUEUED_BYTES,
} from './node-link-admission.js';
export { getNodeLinkIntentIndexStatsForTests } from './node-link-intent-store.js';
export { acceptNodeLinkStream, type NodeLinkInvocation } from './node-link-stream.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function createNodeLinkCommandId(timeoutMs = 60_000): string {
  return `nl1:${Date.now() + timeoutMs}:${randomUUID()}`;
}

/** A new intent for a fresh command, refused before anything is stored when there is no room. */
async function createIntent(
  machine: string,
  file: string,
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
): Promise<NodeLinkIntent> {
  const { authority, target, commandId } = invocation;
  const directory = path.dirname(file);
  const index = await ensureIntentIndex(directory);
  await ensureIntentCapacity(machine, directory, index, file, (key) => pendingInvocations.has(key));
  assertIntentCapacityAvailable(machine, index);
  const expiresAt =
    nodeLinkCommandDeadline(commandId) ?? Date.now() + (invocation.timeoutMs ?? 60_000);
  if (expiresAt <= Date.now())
    throw new NodeLinkFailure(
      'COMMAND_EXPIRED',
      'Expired command keys cannot be renewed after retention.',
      { admitted: false },
    );
  const { operation, input } = request;
  return {
    command: { commandId, operation, input, authority, target, expiresAt },
    sent: false,
    grant: {
      ...{ authority, target, expiresAt },
      operations: [operation],
      ...(invocation.root ? { root: invocation.root } : {}),
      ...(request.operation === 'process.run' ? { process: request.input } : {}),
      ...(request.operation === 'task.runtime' ? { task: request.input } : {}),
    },
  };
}

/** Whether the command definitely never ran, so the same key may be sent again. */
function refusedBeforeAdmission(error: unknown): boolean {
  if (error instanceof NodeTransportUnavailableError)
    return !(error instanceof NodeExecUnconfirmedError) && error.admitted === false;
  const details = error instanceof Error && 'details' in error ? error.details : undefined;
  return isRecord(details) && details.admitted === false;
}

/** New mutation callers supply the key and domain fence; transport never invents a replay key. */
async function invokeUnqueued(
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
  lane: NodeLinkLane,
  preloadedIntent?: NodeLinkIntent,
  allowInlineGrant = true,
): Promise<NodeLinkReceipt> {
  const { operation, input } = request;
  nodeLinkRequestBytes(request, invocation.stdin);
  assertCleanupCurrent();
  await invocation.assertCurrent();
  let intentSent = Boolean(preloadedIntent?.sent);
  const node = requireInvocationNode(operation, invocation, !intentSent);
  // The grant travels with the command, which saves a request and the unsent intent's write.
  const inlineGrant =
    allowInlineGrant && node.nodeLink?.inlineGrant === 1 && inlineGrantFits(request, invocation);
  const assertCurrent = () => assertInvocationCurrent(node, invocation, !intentSent);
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
  await awaitNodeLinkReady(node, call, assertCurrent, !intentSent);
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
    intent = await createIntent(node.machine, file, request, invocation);
    if (!inlineGrant) await writeIntent(file, intent);
  }
  // Only fresh execution needs an execution grant; already-sent or settled intents
  // query receipts and closeout authority without consuming a node grant slot.
  if (
    !inlineGrant &&
    !intent.sent &&
    (!isNodeLinkReceipt(intent.receipt) || !intent.receipt.closeoutConfirmed)
  ) {
    // The invocation's admission deadline is fixed. Renewing query authority cannot extend it.
    await authorizeNodeLinkIntentGrant(intent, call, invocation.signal, assertCurrent);
  }
  const heldInvocation = pendingInvocations.get(nodeLinkInvocationKey(invocation));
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
        const params = nodeLinkCommandParams(node, intent.command, lane, {
          stdin: invocation.stdin,
          ...(inlineGrant ? { grant: renewedIntentGrant(intent), durable: true } : {}),
        });
        response = sendNodeRequest(node, 'node.link.command', params, {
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
        if (!dispatched || refusedBeforeAdmission(error)) {
          // A definitive refusal may retry this same key. Ambiguous delivery never can.
          intent.sent = false;
          try {
            // The node keeps no inline grant of a command it refused.
            if (!inlineGrant)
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
  const pending = pendingInvocations.get(nodeLinkInvocationKey(invocation));
  if (pending) await pending.delivery;
  const settledOutcome =
    receipt.closeoutConfirmed ||
    (receipt.state === 'failed' && receipt.error?.code === 'OUTCOME_UNKNOWN');
  if (!settledOutcome) {
    if (pending) {
      const acknowledged = await pending.acknowledgments;
      if (!acknowledged.ok) pending.deliveryError = acknowledged.error;
    }
    await writeIntent(file, intent);
    throw new NodeExecUnconfirmedError(node.machine, intent.command.commandId, 'timeout', node.ws);
  }
  await settleConfirmedReceipt(node, file, intent, pending);
  if (receipt.state === 'failed' && receipt.error?.code === 'OUTCOME_UNKNOWN') return receipt;
  if (pending?.deliveryError) throw pending.deliveryError;
  return materializeStreamedResult(receipt, pending);
}

/** Persist a settled receipt while overlapping stream ACK completion and observation release. */
async function settleConfirmedReceipt(
  node: ConnectedNode,
  file: string,
  intent: NodeLinkIntent,
  pending: PendingInvocation | undefined,
): Promise<void> {
  const outcomeUnknown =
    intent.receipt?.state === 'failed' && intent.receipt.error?.code === 'OUTCOME_UNKNOWN';
  const releaseWasPending = intent.observationReleasePending === true || outcomeUnknown;
  if (outcomeUnknown) {
    // Persist observationReleasePending=true before releasing so a crash mid-release never lets
    // reconciliation treat an unconfirmed file-write grant as already revoked.
    intent.observationReleasePending = true;
    await writeIntent(file, intent);
  }
  const ackPromise = pending
    ? pending.acknowledgments.then((acknowledged) => {
        if (!acknowledged.ok) pending.deliveryError = acknowledged.error;
      })
    : Promise.resolve();
  // Observation cleanup has its own durable status; it cannot change a known execution outcome.
  let releasePending = outcomeUnknown;
  const releasePromise = (async (): Promise<unknown> => {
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
      releasePending = false;
      return undefined;
    } catch (error) {
      if (
        !(error instanceof NodeTransportUnavailableError) &&
        !(error instanceof Error && 'code' in error && error.code === 'STALE_AUTHORITY')
      )
        return error;
      releasePending = true;
      return undefined;
    }
  })();
  // Snapshot before parallel release so in-flight flags cannot mutate the first write payload.
  const persistPromise = outcomeUnknown
    ? pruneSettledIntents(path.dirname(file), file, (key) => pendingInvocations.has(key))
    : writeIntent(file, { ...intent }).then(() =>
        pruneSettledIntents(path.dirname(file), file, (key) => pendingInvocations.has(key)),
      );
  const [, releaseError] = await Promise.all([ackPromise, releasePromise, persistPromise]);
  intent.observationReleasePending = releasePending;
  if (releaseError !== undefined) throw releaseError;
  if (releaseWasPending || intent.observationReleasePending) await writeIntent(file, intent);
}

/** A node with no room for an inline grant admitted nothing: authorize separately and wait. */
async function invokeDurable(
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
  lane: NodeLinkLane,
  retainedIntent: NodeLinkIntent | undefined,
  intentFile: string,
): Promise<NodeLinkReceipt> {
  try {
    return await invokeUnqueued(request, invocation, lane, retainedIntent);
  } catch (error) {
    if (!isRetryableNodeLinkAuthorizeError(error)) throw error;
    if (getNode(invocation.target.nodeId)?.nodeLink?.inlineGrant !== 1) throw error;
    const unsent = await loadRetainedIntent(intentFile);
    if (!unsent || unsent.sent) throw error;
    return invokeUnqueued(request, invocation, lane, unsent, false);
  }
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

function supportsEphemeral(
  request: NodeLinkOperationRequest,
  capabilities: NodeLinkCapabilities | undefined,
): boolean {
  if (request.operation === 'file.inspect' && capabilities?.inlineGrant !== 1) return false;
  if (
    request.operation === 'process.run' &&
    request.input.argv[1] === 'capture-pane' &&
    capabilities?.ephemeralCapture !== 1
  )
    return false;
  return capabilities?.ephemeral === 1;
}

export async function invokeNodeLink(
  request: NodeLinkOperationRequest,
  invocation: NodeLinkInvocation,
): Promise<NodeLinkReceipt> {
  request = bindNodeLinkStdin(request, invocation.stdin);
  const key = nodeLinkInvocationKey(invocation);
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
  const requestBytes = nodeLinkRequestBytes(request, invocation.stdin);
  const lane: NodeLinkLane =
    invocation.lane === 'control' ||
    isInCleanupScope() ||
    request.operation === 'system.which' ||
    (request.operation === 'process.run' && request.input.terminal !== undefined)
      ? 'control'
      : 'normal';
  const ephemeral =
    invocation.mode === 'ephemeral' &&
    supportsEphemeral(request, getNode(invocation.target.nodeId)?.nodeLink) &&
    isEphemeralNodeLinkRequest(request);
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
      const retainedIntent = ephemeral ? undefined : await loadRetainedIntent(intentFile);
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
      const bound = { ...invocation, target: held.target, authority: held.authority, signal };
      try {
        return (
          (ephemeral && (await invokeEphemeralNodeLink(held, bound, lane))) ||
          (await invokeDurable(held.request, bound, lane, retainedIntent, intentFile))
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

/** Metadata has no mutation/replay ambiguity, but keeps the same authenticated node path. */
export async function inspectNodeLinkPrograms(
  machine: string,
  programs: string[],
  timeoutMs?: number,
): Promise<{ paths: Record<string, string | null> }> {
  const node = getNode(machine);
  if (!node) throw nodeLinkOffline(machine, false, { admitted: false });
  if (!node.nodePrincipal)
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Node identity is unavailable for inventory.',
    );
  const principal = currentSessionOriginator();
  const id = createNodeLinkCommandId(timeoutMs);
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
      mode: 'ephemeral',
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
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
