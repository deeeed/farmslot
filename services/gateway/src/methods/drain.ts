// methods/drain.ts: gateway.drain and node.drain over the gateway drain owner.
import type {
  DrainAction,
  DrainState,
  GatewayDrainParams,
  GatewayDrainStatusResult,
  NodeDaemonDrainStatus,
  NodeDrainParams,
  NodeDrainStatusResult,
} from '@farmslot/protocol';

import {
  beginGatewayDrain,
  beginMachineDrain,
  cancelGatewayDrain,
  cancelMachineDrain,
  gatewayDrainStatus,
  isMachineDrainCancelPending,
  machineDrainBlockers,
  machineDrainState,
  markMachineDrainCancelPending,
} from '../core/gateway-drain.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode, onNodeConnected } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';

const NODE_CONTROL_TIMEOUT_MS = 10_000;

function actionOf(params: GatewayDrainParams | undefined): DrainAction {
  const action = params?.action ?? 'begin';
  if (action !== 'begin' && action !== 'status' && action !== 'cancel')
    throw new GatewayMethodError('INVALID_PARAMS', 'action must be begin, status or cancel');
  return action;
}

export function gatewayDrain(params: GatewayDrainParams = {}): GatewayDrainStatusResult {
  const action = actionOf(params);
  if (action === 'begin') return beginGatewayDrain(params);
  return action === 'cancel' ? cancelGatewayDrain(params.holdId) : gatewayDrainStatus();
}

function remainingTtlSec(state: DrainState): number | undefined {
  if (!state.expiresAt) return undefined;
  return Math.max(1, Math.ceil((Date.parse(state.expiresAt) - Date.now()) / 1000));
}

function sendDaemonDrain(machine: string, params: GatewayDrainParams) {
  const node = getNode(machine);
  if (!node) return Promise.resolve(null);
  return sendNodeRequest(node, 'node.drain', params, {
    timeout: NODE_CONTROL_TIMEOUT_MS,
  }) as Promise<NodeDaemonDrainStatus>;
}

/**
 * The daemon is asked to drain only after every gateway step on its machine settled, so a
 * prepare or dispatch in flight never has its next exec refused. Each status read re-sends
 * the idempotent request, which also keeps the daemon's TTL aligned with the gateway's.
 */
async function machineStatus(machine: string): Promise<NodeDrainStatusResult> {
  const state = machineDrainState(machine);
  const blocking = machineDrainBlockers(machine);
  const forward = state.draining && blocking.length === 0;
  const connected = getNode(machine) !== undefined;
  const daemon =
    forward && connected
      ? await sendDaemonDrain(machine, { reason: state.reason, ttlSec: remainingTtlSec(state) })
      : null;
  // The hold can end or be replaced, and a step admitted, during the round trip: report now.
  // A replacement belongs to its own caller: this one only learns that its hold is gone.
  const live = machineDrainState(machine);
  const after: DrainState =
    state.draining && live.holdId !== state.holdId
      ? { draining: false, holdId: state.holdId }
      : live;
  const afterBlocking = machineDrainBlockers(machine);
  // Only the daemon can count its own executions: a dropped socket can outlive a running exec.
  const drained = forward && !!daemon?.drained && after.draining && afterBlocking.length === 0;
  return {
    ...after,
    machine,
    drained,
    blocking: afterBlocking,
    node: daemon,
    ...(forward && !connected
      ? {
          daemonUnavailable: `node ${machine} daemon is not connected; its running executions cannot be counted`,
        }
      : {}),
  };
}

/**
 * Cancel on the daemon first. The gateway hold, and with it the placement exclusion, ends only
 * once the daemon acknowledged: a daemon that missed the cancel keeps refusing executions until
 * its own TTL. Otherwise the cancel stays pending until the daemon reconnects or the drain expires.
 */
async function cancelMachine(machine: string, holdId?: string): Promise<NodeDrainStatusResult> {
  const before = machineDrainState(machine);
  // Another caller's hold replaced this one (or none is left): leave it and its daemon alone.
  if (holdId !== undefined && (!before.draining || before.holdId !== holdId))
    return {
      ...before,
      machine,
      drained: false,
      blocking: machineDrainBlockers(machine),
      node: null,
    };
  // Fixed before the daemon round trip, so a begin meanwhile is never cancelled with it.
  const targetHoldId = holdId ?? before.holdId;
  let daemon: NodeDaemonDrainStatus | null = null;
  let unacknowledged = `node ${machine} daemon is not connected`;
  let answered = false;
  try {
    daemon = await sendDaemonDrain(machine, { action: 'cancel' });
    answered = daemon !== null;
  } catch (error) {
    if (error instanceof Error && error.message.includes('Unknown method: node.drain')) {
      // A daemon from before drain support, which never drained, so nothing on the node
      // outlives the gateway hold. Its untyped reply is all an older release can send.
      console.warn(
        `[drain] node ${machine} answered the cancel with: ${error instanceof Error ? error.message : String(error)}`,
      );
      answered = true;
    } else {
      // Dropped socket, timeout or an unexpected daemon error: the cancel stays pending below
      // and is reported to the caller, and the daemon's reconnect retries it.
      unacknowledged = `node ${machine} daemon did not acknowledge the cancel (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  if (answered) cancelMachineDrain(machine, targetHoldId);
  else markMachineDrainCancelPending(machine, targetHoldId);
  const state = machineDrainState(machine);
  return {
    ...state,
    machine,
    drained: false,
    blocking: machineDrainBlockers(machine),
    node: daemon,
    ...(state.cancelPending
      ? {
          daemonUnavailable: `${unacknowledged}; the cancel completes when it reconnects, or the drain expires at ${state.expiresAt}`,
        }
      : {}),
  };
}

/** Finish a pending cancel once the same daemon process is back. */
export function startDrainCancelReconciler(): () => void {
  return onNodeConnected((machine) => {
    if (!isMachineDrainCancelPending(machine)) return;
    void cancelMachine(machine, machineDrainState(machine).holdId).then((status) => {
      if (status.cancelPending) console.warn(`[drain] ${status.daemonUnavailable}`);
      else console.log(`[drain] node ${machine} reconnected and acknowledged the cancel`);
    });
  });
}

export async function nodeDrain(params: NodeDrainParams): Promise<NodeDrainStatusResult> {
  const machine = params?.machine;
  if (typeof machine !== 'string' || !machine.trim())
    throw new GatewayMethodError('INVALID_PARAMS', 'machine is required');
  const action = actionOf(params);
  if (action === 'begin') {
    beginMachineDrain(machine, params, getNode(machine)?.pid);
  } else if (action === 'cancel') {
    return cancelMachine(machine, params.holdId);
  } else if (isMachineDrainCancelPending(machine)) {
    // A status read retries a pending cancel rather than draining the daemon again.
    return cancelMachine(machine, machineDrainState(machine).holdId);
  }
  return machineStatus(machine);
}
