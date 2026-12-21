import {
  isNodeLinkTerminal,
  type NodeLinkCommand,
  NodeLinkFailure,
  type NodeLinkReceipt,
  type NodeLinkSettleParams,
  type NodeLinkSettleResult,
  type NodeLinkUnsettledCommand,
} from '@farmslot/protocol';

/** Longest single wait: the gateway asks again rather than holding one request open. */
export const NODE_LINK_SETTLE_MAX_WAIT_MS = 60_000;

interface PendingLinkCommand {
  command: NodeLinkCommand;
  started: boolean;
  result: Promise<NodeLinkReceipt>;
}

export interface NodeLinkSettleSource {
  /** Commands this connection queued or is running. */
  pending: ReadonlyMap<string, PendingLinkCommand>;
  /** The durable index's unfinished commands on the resource, running or not. */
  unsettled(resourceId: string): Promise<Array<[string, NodeLinkReceipt | undefined]>>;
  cancel(command: NodeLinkCommand): Promise<unknown>;
}

export function parseNodeLinkSettle(value: unknown): NodeLinkSettleParams {
  const fields = value && typeof value === 'object' ? { ...value } : {};
  const { resourceId, waitMs, runId, cancelAfterMs } = fields as Record<string, unknown>;
  const duration = (ms: unknown): ms is number =>
    typeof ms === 'number' && ms >= 0 && ms <= NODE_LINK_SETTLE_MAX_WAIT_MS;
  if (
    typeof resourceId !== 'string' ||
    !resourceId ||
    !duration(waitMs) ||
    (runId !== undefined && typeof runId !== 'string') ||
    (cancelAfterMs !== undefined && (!duration(cancelAfterMs) || !runId))
  )
    throw new NodeLinkFailure(
      'INVALID_PARAMS',
      'Settle requires a resource and a bounded wait; cancelling also requires a run.',
    );
  return {
    resourceId,
    waitMs,
    ...(runId === undefined ? {} : { runId }),
    ...(cancelAfterMs === undefined ? {} : { cancelAfterMs }),
  };
}

async function listUnsettled(
  { resourceId, runId }: NodeLinkSettleParams,
  source: NodeLinkSettleSource,
): Promise<NodeLinkUnsettledCommand[]> {
  const found = new Map<string, NodeLinkUnsettledCommand>();
  for (const [commandId, { command }] of source.pending) {
    if (command.target.resourceId !== resourceId) continue;
    const owner = command.authority.lease?.runId;
    found.set(commandId, {
      commandId,
      operation: command.operation,
      ...(owner ? { runId: owner } : {}),
      state: 'queued',
    });
  }
  for (const [commandId, receipt] of await source.unsettled(resourceId)) {
    const running = source.pending.has(commandId);
    // Its closeout is already durable; the next admission drops it from the index.
    if (!running && receipt?.closeoutConfirmed && isNodeLinkTerminal(receipt.state)) {
      found.delete(commandId);
      continue;
    }
    const owner = receipt?.authority.lease?.runId;
    found.set(commandId, {
      commandId,
      ...(receipt ? { operation: receipt.operation } : {}),
      ...(owner ? { runId: owner } : {}),
      // Nothing on this connection will finish it.
      state: running && receipt ? receipt.state : 'unknown',
    });
  }
  return [...found.values()].filter((command) => runId === undefined || command.runId === runId);
}

/**
 * Waits until no unfinished command of the resource is left, or `waitMs` passes, and returns what
 * is. With `cancelAfterMs`, the run's commands still running by then are cancelled through the
 * same path their own caller would use, so each still confirms its closeout.
 */
export async function settleNodeLinkResource(
  params: NodeLinkSettleParams,
  source: NodeLinkSettleSource,
): Promise<NodeLinkSettleResult> {
  const deadline = Date.now() + params.waitMs;
  const cancelAt =
    params.cancelAfterMs === undefined ? Infinity : Date.now() + params.cancelAfterMs;
  const cancelled = new Set<string>();
  for (;;) {
    const unsettled = await listUnsettled(params, source);
    const running = unsettled.flatMap(({ commandId }) => source.pending.get(commandId) ?? []);
    const now = Date.now();
    if (running.length === 0 || now >= deadline) return { unsettled };
    if (now >= cancelAt) {
      // Not awaited: a refused or slow cancel leaves the command listed until it ends.
      void Promise.allSettled(
        running
          .filter(({ command }) => !cancelled.has(command.commandId))
          .map(({ command }) => {
            cancelled.add(command.commandId);
            return source.cancel(command);
          }),
      );
    }
    const until = now >= cancelAt ? deadline : Math.min(deadline, cancelAt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      // Either outcome of a command ends it; the next listing reads what it left.
      Promise.allSettled(running.map(({ result }) => result)),
      new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, until - Date.now())))),
    ]);
    clearTimeout(timer);
  }
}
