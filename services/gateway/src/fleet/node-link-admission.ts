// Per-node admission: how many node-link commands run at once and how many bytes may wait.
import { NODE_LINK_LIMITS, NodeLinkFailure } from '@farmslot/protocol';

import type { NodeLinkLane } from './node-link-connection.js';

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

/** Queues for capacity; the releaser that wakes it has already counted it as active. */
async function waitForSlot(
  nodeId: string,
  state: NodeLinkConcurrencyState,
  lane: NodeLinkLane,
  bytes: number,
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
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
        state.queuedBytes -= bytes;
      }
      cleanupConcurrencyState(nodeId, state);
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
        state.queuedBytes -= bytes;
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

export async function acquireNodeLinkSlot(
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
    await waitForSlot(nodeId, state, lane, bytes, deadlineMs, signal);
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
