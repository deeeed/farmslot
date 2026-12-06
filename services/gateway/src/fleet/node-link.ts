import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { WebSocket } from 'ws';

import {
  isNodeLinkCommand,
  isNodeLinkGrant,
  isNodeLinkReceipt,
  NODE_EXEC_CLOSEOUT_MS,
  NODE_LINK_LIMITS,
  NODE_LINK_RECEIPT_RETENTION_MS,
  type NodeLinkAuthority,
  type NodeLinkCommand,
  nodeLinkCommandDeadline,
  type NodeLinkCursor,
  NodeLinkFailure,
  type NodeLinkGrant,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
  type NodeLinkTarget,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { TASK_RUNTIME_CLOSEOUT_MS } from '@farmslot/slot-config/task-runtime';

import { assertCleanupCurrent, cleanupSignal, isInCleanupScope } from '../core/cleanup-scope.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { usesNodeLink } from './node-link-policy.js';
import {
  awaitOwedCloseout,
  NodeExecUnconfirmedError,
  NodeTransportUnavailableError,
  retireBoundNodeRequest,
  sendNodeRequest,
} from './node-rpc.js';

export interface NodeLinkInvocation {
  /** Domain-owned stable key, including its existing workspace/operation generation. */
  commandId: string;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  root?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  assertCurrent(): void | Promise<void>;
  onDispatch?(node: ConnectedNode): void;
  onStarted?(command: NodeLinkCommand): void;
  onOutput?(stream: 'stdout' | 'stderr', text: string): void;
  onReset?(snapshot: unknown): void;
}
interface NodeLinkIntent {
  command: NodeLinkCommand;
  grant: NodeLinkGrant;
  sent: boolean;
  receipt?: NodeLinkReceipt;
  observationReleasePending?: boolean;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function operationCloseoutMs(request: NodeLinkOperationRequest): number {
  return request.operation === 'process.run'
    ? (request.input.closeoutTimeoutMs ?? NODE_EXEC_CLOSEOUT_MS)
    : request.operation === 'task.runtime'
      ? TASK_RUNTIME_CLOSEOUT_MS
      : 0;
}

export function createNodeLinkCommandId(timeoutMs = 60_000): string {
  return `nl1:${Date.now() + timeoutMs}:${randomUUID()}`;
}

async function writeIntent(file: string, value: NodeLinkIntent): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
  const directory = await open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  recordIntentInIndex(file, value);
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
    await pruneSettledIntents(directory, file, index.entries.size >= INTENT_CAPACITY_LIMIT);
    if (index.entries.size >= INTENT_CAPACITY_LIMIT) {
      await syncIntentIndexFromDisk(directory, index);
      if (index.entries.size >= INTENT_CAPACITY_LIMIT) {
        await pruneSettledIntents(directory, file, true);
      }
    }
    if (index.entries.size >= INTENT_CAPACITY_LIMIT)
      throw new NodeLinkFailure(
        'CAPACITY',
        'Gateway intent capacity reached; uncertain outcomes are retained.',
        { admitted: false },
      );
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
    const grant = {
      ...intent.grant,
      expiresAt: Math.max(intent.grant.expiresAt, Date.now() + 60_000),
    };
    await call('node.link.authorize', grant);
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
          timeout: 5000,
          requireSameConnection: true,
        }).then(
          async (outcome) => {
            if (!isNodeLinkReceipt(outcome) || outcome.commandId !== intent.command.commandId)
              throw unconfirmed(undefined);
            if (outcome.closeoutConfirmed) return outcome;
            // The cancellation ACK records intent. The original operation still owns teardown.
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                response!,
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(
                    () => reject(unconfirmed(undefined)),
                    operationCloseoutMs(request) + 5000,
                  );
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
          timeout: (invocation.timeoutMs ?? 60_000) + operationCloseoutMs(request) + 5000,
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
  await pruneSettledIntents(path.dirname(file), file);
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

const INTENT_FILE_PATTERN = /^[a-f0-9]{64}\.json$/;
const INTENT_CAPACITY_LIMIT = 4096;
const INTENT_PRUNE_INTERVAL_MS = 30_000;
/** Intents read and pruned at once; a full directory holds 4096. */
const INTENT_PRUNE_BATCH = 32;

interface IntentIndexEntry {
  /**
   * Earliest timestamp (`ms`) after which this intent is eligible to be pruned
   * (`now > pruneAfter`), `null` while ineligible (sent without confirmed closeout or
   * non-deadline expiry), or `undefined` when seeded from disk on cold start and not
   * yet parsed in this process.
   */
  pruneAfter?: number | null;
}

interface IntentDirectoryIndex {
  entries: Map<string, IntentIndexEntry>;
  lastPruneAt: number;
  readdirCount: number;
  pruneReadCount: number;
}

const intentIndexes = new Map<string, IntentDirectoryIndex>();
const intentIndexInit = new Map<string, Promise<IntentDirectoryIndex>>();
const pendingIntentIndexUpdates = new Map<string, Map<string, IntentIndexEntry>>();

/**
 * Compute when an intent becomes eligible for pruning (`null` while ineligible).
 * Invariant: every in-process mutation to an intent file persists through `writeIntent`,
 * which calls `recordIntentInIndex`, so `pruneAfter: null` entries always transition to a
 * finite deadline once closeout confirms or the command is released.
 */
function computeIntentPruneAfter(intent: NodeLinkIntent): number | null {
  const receipt = intent.receipt;
  if (
    nodeLinkCommandDeadline(intent.command.commandId) !== intent.command.expiresAt ||
    (intent.sent && !receipt?.closeoutConfirmed)
  ) {
    return null;
  }
  return (
    Math.max(intent.command.expiresAt, receipt?.settledAt ?? intent.command.expiresAt) +
    NODE_LINK_RECEIPT_RETENTION_MS
  );
}

function recordIntentInIndex(file: string, intent: NodeLinkIntent): void {
  const directory = path.dirname(file);
  const entry: IntentIndexEntry = { pruneAfter: computeIntentPruneAfter(intent) };
  const index = intentIndexes.get(directory);
  if (index) {
    index.entries.set(file, entry);
    return;
  }
  // If cold-start readdir is currently in flight for this directory, buffer the update
  // so it is merged atomically before publishing the index (no undercount race).
  if (intentIndexInit.has(directory)) {
    let buffered = pendingIntentIndexUpdates.get(directory);
    if (!buffered) {
      buffered = new Map();
      pendingIntentIndexUpdates.set(directory, buffered);
    }
    buffered.set(file, entry);
  }
}

async function ensureIntentIndex(directory: string): Promise<IntentDirectoryIndex> {
  const existing = intentIndexes.get(directory);
  if (existing) return existing;
  const inflight = intentIndexInit.get(directory);
  if (inflight) return inflight;
  const load = (async (): Promise<IntentDirectoryIndex> => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const names = await readdir(directory);
    const entries = new Map<string, IntentIndexEntry>();
    for (const name of names) {
      if (INTENT_FILE_PATTERN.test(name)) {
        entries.set(path.join(directory, name), { pruneAfter: undefined });
      }
    }
    const buffered = pendingIntentIndexUpdates.get(directory);
    if (buffered) {
      for (const [file, entry] of buffered) {
        entries.set(file, entry);
      }
      pendingIntentIndexUpdates.delete(directory);
    }
    const index: IntentDirectoryIndex = {
      entries,
      lastPruneAt: 0,
      readdirCount: 1,
      pruneReadCount: 0,
    };
    intentIndexes.set(directory, index);
    return index;
  })();
  intentIndexInit.set(directory, load);
  try {
    return await load;
  } finally {
    intentIndexInit.delete(directory);
    pendingIntentIndexUpdates.delete(directory);
  }
}

async function syncIntentIndexFromDisk(
  directory: string,
  index: IntentDirectoryIndex,
): Promise<void> {
  const names = await readdir(directory);
  index.readdirCount += 1;
  const onDisk = new Set<string>();
  for (const name of names) {
    if (INTENT_FILE_PATTERN.test(name)) {
      const fullPath = path.join(directory, name);
      onDisk.add(fullPath);
      if (!index.entries.has(fullPath)) {
        index.entries.set(fullPath, { pruneAfter: undefined });
      }
    }
  }
  for (const tracked of index.entries.keys()) {
    if (!onDisk.has(tracked)) index.entries.delete(tracked);
  }
}

export function getNodeLinkIntentIndexStatsForTests(directory: string): {
  indexedCount: number;
  readdirCount: number;
  pruneReadCount: number;
} | null {
  const index = intentIndexes.get(directory);
  if (!index) return null;
  return {
    indexedCount: index.entries.size,
    readdirCount: index.readdirCount,
    pruneReadCount: index.pruneReadCount,
  };
}

async function pruneSettledIntent(
  file: string,
  now: number,
  index: IntentDirectoryIndex,
): Promise<void> {
  let raw: string;
  try {
    index.pruneReadCount += 1;
    raw = await readFile(file, 'utf8');
  } catch (error) {
    // A concurrent prune sweep may already have unlinked this intent file.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return;
    }
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (!isIntent(value))
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Cannot prune an invalid intent.');
  const pruneAfter = computeIntentPruneAfter(value);
  if (
    pruneAfter === null ||
    pruneAfter >= now ||
    pendingInvocations.has(
      invocationKey({ commandId: value.command.commandId, target: value.command.target }),
    )
  ) {
    index.entries.set(file, { pruneAfter });
    return;
  }
  try {
    await unlink(file);
  } catch (error) {
    // Another concurrent prune sweep may have unlinked this file after our read.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return;
    }
    throw error;
  }
  index.entries.delete(file);
}

async function pruneSettledIntents(
  directory: string,
  currentFile: string,
  force = false,
): Promise<void> {
  const index = await ensureIntentIndex(directory);
  const now = Date.now();
  if (!force && now - index.lastPruneAt < INTENT_PRUNE_INTERVAL_MS) return;
  index.lastPruneAt = now;
  const files: string[] = [];
  for (const [file, entry] of index.entries) {
    if (file === currentFile) continue;
    if (entry.pruneAfter === undefined || (entry.pruneAfter !== null && entry.pruneAfter < now)) {
      files.push(file);
    }
  }
  // Each batch settles completely before its first failure in file order is thrown, so no read
  // or unlink is still running when the caller sees it, and no later batch starts.
  for (let start = 0; start < files.length; start += INTENT_PRUNE_BATCH) {
    const results = await Promise.allSettled(
      files
        .slice(start, start + INTENT_PRUNE_BATCH)
        .map((file) => pruneSettledIntent(file, now, index)),
    );
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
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
  intent.receipt = receipt;
  await writeIntent(file, intent);
  await sendNodeRequest(node, 'node.link.release', intent.command, {
    timeout: 5000,
    requireSameConnection: true,
  });
}

function isIntent(value: unknown): value is NodeLinkIntent {
  return (
    !!value &&
    typeof value === 'object' &&
    'command' in value &&
    isNodeLinkCommand(value.command) &&
    'grant' in value &&
    isNodeLinkGrant(value.grant) &&
    'sent' in value &&
    typeof value.sent === 'boolean' &&
    (!('receipt' in value) || value.receipt === undefined || isNodeLinkReceipt(value.receipt))
  );
}

interface PendingInvocation {
  request: NodeLinkOperationRequest;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  result: Promise<NodeLinkReceipt>;
  cursor?: NodeLinkCursor;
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
const invocationKey = (invocation: Pick<NodeLinkInvocation, 'target' | 'commandId'>) =>
  JSON.stringify([farmslotHome(), invocation.target.nodeId, invocation.commandId]);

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

async function loadRetainedIntent(intentFile: string): Promise<NodeLinkIntent | undefined> {
  let raw: string;
  try {
    raw = await readFile(intentFile, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Stored node command requires reconciliation.');
  }
  if (!isIntent(value))
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Stored node command requires reconciliation.');
  recordIntentInIndex(intentFile, value);
  return value;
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
  candidate.acknowledgments = candidate.acknowledgments.then(async (previous) => {
    if (!previous.ok) return previous;
    try {
      await sendNodeRequest(
        node,
        'node.link.ack',
        { command, cursor },
        { requireSameConnection: true },
      );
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
    }
  });
  return true;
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
