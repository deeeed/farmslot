import type { NodeSupportBundleState, NodeSupportDeliveryProgress } from './ensure.js';

/**
 * The node support bundle is still being delivered and the caller's wait budget
 * or the delivery's own deadline ran out. Within its deadline the delivery keeps
 * going for the next command; past it, the next command starts a new one.
 */
export class NodeSupportPendingError extends Error {}

/** Extra bounded wait when a caller opts in and all bundle bytes are already uploaded (`0 bytes left`). */
export const NODE_SUPPORT_FINALIZING_GRACE_MS = 15_000;

const CONTROL_DELIVERY_TOTAL_CAP_MS = 120_000;

/**
 * Wait options for remote slot/resource control commands that opt into finalizing grace.
 * Preserves the full upload `budgetMs` plus 15s finalizing grace whenever the combined wait
 * fits within 120s (e.g. 5s/30s remote slot actions stay at 5s+15s and 30s+15s), while
 * capping long device boots (e.g. 120s) at `budgetMs` total so they never outlast UI/CLI
 * 150s client deadlines.
 */
export function controlWaitOpts(budgetMs: number): {
  budgetMs: number;
  finalizingGraceMs: number;
} {
  const maxTotal = Math.max(budgetMs, CONTROL_DELIVERY_TOTAL_CAP_MS);
  const effectiveBudgetMs = Math.min(
    budgetMs,
    Math.max(0, maxTotal - NODE_SUPPORT_FINALIZING_GRACE_MS),
  );
  return {
    budgetMs: effectiveBudgetMs,
    finalizingGraceMs: Math.max(
      0,
      Math.min(NODE_SUPPORT_FINALIZING_GRACE_MS, maxTotal - effectiveBudgetMs),
    ),
  };
}

const pendingDeliveryErrors = new WeakMap<object, NodeSupportPendingError>();

/** Attach a typed `NodeSupportPendingError` to an `ExecResult` without altering its wire/JSON shape. */
export function recordPendingDeliveryError<T extends object>(
  result: T,
  error: NodeSupportPendingError,
): T {
  pendingDeliveryErrors.set(result, error);
  return result;
}

/** Retrieve any `NodeSupportPendingError` attached to a command result. */
export function pendingDeliveryErrorOf(
  result: object | undefined,
): NodeSupportPendingError | undefined {
  return result ? pendingDeliveryErrors.get(result) : undefined;
}

/** Return `{ cause }` options for `new Error(...)` when a command result failed due to pending bundle delivery. */
export function pendingDeliveryErrorOptions(
  result: object | undefined,
): { cause: NodeSupportPendingError } | undefined {
  const error = pendingDeliveryErrorOf(result);
  return error ? { cause: error } : undefined;
}

/** Build a timeout `ExecResult` with its typed `NodeSupportPendingError` preserved out-of-band. */
export function pendingDeliveryTimeoutResult(
  exitCode: number,
  error: NodeSupportPendingError,
): { exitCode: number; stdout: string; stderr: string } {
  return recordPendingDeliveryError({ exitCode, stdout: '', stderr: error.message }, error);
}

export interface TrackedNodeSupportDelivery {
  promise: Promise<NodeSupportBundleState | null>;
  slotId: string;
  bundle: string;
  files: number;
  deadlineMs: number;
  deadlineAt: number;
  progress: NodeSupportDeliveryProgress;
}

function describeDelivery(delivery: TrackedNodeSupportDelivery): string {
  const { phase, sentBytes, totalBytes } = delivery.progress;
  const left = Math.max(0, totalBytes - sentBytes);
  return `${phase}; ${left} of ${totalBytes} bytes left to send, ${delivery.files} files`;
}

function deliveryIsFinalizing(delivery: TrackedNodeSupportDelivery): boolean {
  const { totalBytes, sentBytes } = delivery.progress;
  return totalBytes > 0 && sentBytes >= totalBytes;
}

/**
 * Wait for the delivery to finish or fail, at most until the caller's budget or
 * the delivery's own deadline, whichever comes first. Callers that opt in via
 * `explicitFinalizingGraceMs` get one bounded grace extension if the budget
 * expires after all bytes are already uploaded (`0 bytes left`).
 */
export async function awaitNodeSupportDelivery<TDelivery extends TrackedNodeSupportDelivery>(
  delivery: TDelivery,
  budgetMs: number | undefined,
  signal: AbortSignal | undefined,
  onExpiredDeadline: (delivery: TDelivery) => void,
  explicitFinalizingGraceMs?: number,
): Promise<NodeSupportBundleState | null> {
  const initialBudgetEndsAt = budgetMs === undefined ? Infinity : Date.now() + budgetMs;
  let budgetEndsAt = initialBudgetEndsAt;
  const finalizingGraceMs =
    explicitFinalizingGraceMs !== undefined ? Math.max(0, explicitFinalizingGraceMs) : 0;
  let finalizingGraceApplied = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    // A cancelled caller stops waiting; the delivery keeps going for the next command.
    onAbort = () => reject(signal?.reason ?? new Error('node support wait cancelled'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const arm = () => {
      const byBudget = budgetEndsAt < delivery.deadlineAt;
      timer = setTimeout(
        () => {
          // A joiner's deadline restarts when its own work begins: keep waiting.
          if (!byBudget && delivery.deadlineAt > Date.now()) return arm();
          if (
            byBudget &&
            !finalizingGraceApplied &&
            finalizingGraceMs > 0 &&
            deliveryIsFinalizing(delivery) &&
            delivery.deadlineAt > Date.now()
          ) {
            finalizingGraceApplied = true;
            budgetEndsAt = Math.min(delivery.deadlineAt, Date.now() + finalizingGraceMs);
            return arm();
          }
          const bundle = `node support bundle ${delivery.bundle.slice(0, 8)} for ${delivery.slotId}`;
          if (!byBudget) {
            // Past its deadline the delivery no longer holds the slot: the next
            // command starts a fresh one instead of joining a stalled one.
            onExpiredDeadline(delivery);
          }
          const actualGraceMs = Math.max(0, budgetEndsAt - initialBudgetEndsAt);
          const waitedMs =
            finalizingGraceApplied && budgetMs !== undefined ? budgetMs + actualGraceMs : budgetMs;
          reject(
            new NodeSupportPendingError(
              byBudget
                ? `${bundle} still being delivered after ${waitedMs}ms (${describeDelivery(delivery)})`
                : `${bundle} was not delivered within its ${delivery.deadlineMs}ms deadline (${describeDelivery(delivery)})`,
            ),
          );
        },
        Math.max(0, Math.min(budgetEndsAt, delivery.deadlineAt) - Date.now()),
      );
    };
    arm();
  });
  try {
    return await Promise.race([delivery.promise, expired]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
