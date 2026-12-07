import type { NodeSupportBundleState, NodeSupportDeliveryProgress } from './ensure.js';

/**
 * The node support bundle is still being delivered and the caller's wait budget
 * or the delivery's own deadline ran out. Within its deadline the delivery keeps
 * going for the next command; past it, the next command starts a new one.
 */
export class NodeSupportPendingError extends Error {}

/** Extra bounded wait when all bundle bytes are already uploaded (`0 bytes left`) and finalizing on the node. */
export const NODE_SUPPORT_FINALIZING_GRACE_MS = 15_000;
const NODE_SUPPORT_FINALIZING_MIN_BUDGET_MS = 5_000;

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
 * the delivery's own deadline, whichever comes first. When a >=5s budget runs out
 * after all bytes have already been uploaded (`0 bytes left`), extend once by a
 * bounded finalizing grace so node-side hash verification/publish can finish.
 */
export async function awaitNodeSupportDelivery<TDelivery extends TrackedNodeSupportDelivery>(
  delivery: TDelivery,
  budgetMs: number | undefined,
  signal: AbortSignal | undefined,
  onExpiredDeadline: (delivery: TDelivery) => void,
  explicitFinalizingGraceMs?: number,
): Promise<NodeSupportBundleState | null> {
  let budgetEndsAt = budgetMs === undefined ? Infinity : Date.now() + budgetMs;
  const finalizingGraceMs =
    explicitFinalizingGraceMs !== undefined
      ? Math.max(0, explicitFinalizingGraceMs)
      : budgetMs !== undefined && budgetMs >= NODE_SUPPORT_FINALIZING_MIN_BUDGET_MS
        ? NODE_SUPPORT_FINALIZING_GRACE_MS
        : 0;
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
          const waitedMs =
            finalizingGraceApplied && budgetMs !== undefined
              ? budgetMs + finalizingGraceMs
              : budgetMs;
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
