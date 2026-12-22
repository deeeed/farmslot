// Refuses to start a native eval trial where the detached native host predates its deploy.
import { NATIVE_HOST_VERSION_SKEW } from '@farmslot/agent-runtime/native/host-unavailable';
import {
  Methods,
  type NativeSessionListResult,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { dispatchableProjectSlots } from './native-coverage.js';

/** The older runtime a slot's native host still runs, or undefined when it is current. */
function staleRuntime({ host, machine }: SlotHost): string | undefined {
  // As in native dispatch: the gateway owns the host of a local slot, a node the others.
  if (isLocal(host, machine)) {
    const local = nativeSessionManager.metadata();
    return local.hostUpdatePending ? (local.hostRuntimeVersion ?? 'of an older build') : undefined;
  }
  const node = getNode(machine);
  return node?.nativeHostSkew ? (node.nativeHostRuntimeVersion ?? 'of an older build') : undefined;
}

type SlotHost = { host: string; machine: string };

/** Why a native trial must not start on one of `slots` now, or undefined when it may. */
function staleHostRefusal(
  slots: readonly SlotHost[],
): { message: string; userAction: string } | undefined {
  const stale = new Map<string, string>();
  for (const slot of slots) {
    const version = staleRuntime(slot);
    if (version) stale.set(slot.machine, version);
  }
  if (!stale.size) return undefined;
  const hosts = [...stale].map(
    ([machine, version]) => `${machine} still runs native/host.js runtime ${version}`,
  );
  return {
    message: `Native eval trial refused: ${hosts.join('; ')}, from before its last deploy.`,
    userAction: `Let the native sessions on ${[...stale.keys()].join(', ')} go idle so the host refreshes, or limit slotId or allowedSlots to other machines.`,
  };
}

/** No validation prefix: a queued trial is retried, since the host refreshes once it is idle. */
function assertNativeHostsCurrent(slots: readonly SlotHost[]): void {
  const refusal = staleHostRefusal(slots);
  if (refusal)
    throw new GatewayMethodError('EVAL_NATIVE_HOST_STALE', refusal.message, {
      userAction: refusal.userAction,
    });
}

/**
 * Dispatch: refuses a native trial worker that would start fresh on a stale host. A stale host
 * still accepts a compatible launch, so nothing after this check refuses it.
 */
export async function assertTrialWorkerHostCurrent(run: Run, slot: SlotHost): Promise<void> {
  const binding = selectAgentContext(run, {
    role: primaryRoleForFlow(run.flowType),
  })?.nativeSession;
  if (!binding) return assertNativeHostsCurrent([slot]);
  const refusal = staleHostRefusal([slot]);
  // A generation means the host confirmed this worker, which is reconciled where it runs.
  if (!refusal || binding.generation) return;
  // Reserved, but the gateway may have stopped before or after it sent the launch.
  const listed = (await routeNativeExecution(
    binding.ownerPrincipalId,
    Methods.NATIVE_SESSION_LIST,
    { executionNodeId: binding.executionNodeId },
  )) as NativeSessionListResult;
  // Without an answer the launch itself refuses, as it cannot tell whether the worker exists.
  if (listed.unavailableExecutionNodes?.length) return;
  if (listed.sessions.some(({ id }) => id === binding.sessionId)) return;
  // The code that says nothing was launched; any other would hold this worker as uncertain.
  throw new GatewayMethodError(NATIVE_HOST_VERSION_SKEW, refusal.message, {
    userAction: refusal.userAction,
  });
}

/** Admission: refuses while any machine the trial could land on has a stale native host. */
export async function assertTrialNativeHosts(trial: {
  project: string;
  /** The one slot the trial is bound to; absent when it can move within `allowedSlots`. */
  slotId?: string;
  allowedSlots?: string[];
}): Promise<void> {
  const allowed = trial.slotId ? [trial.slotId] : trial.allowedSlots;
  const slots = (await dispatchableProjectSlots(trial.project)).filter(
    ({ slot }) => !allowed?.length || allowed.includes(slot),
  );
  assertNativeHostsCurrent(await Promise.all(slots.map(({ slot }) => loadSlotVars(slot))));
}
