// Refuses to start a native eval trial on a detached native host that a deploy left behind with an
// incompatible protocol or eval capsule. Other build drift is allowed: the trial records the build
// it ran on (trial-native-host.ts), and the host still refreshes once it is idle.
import { NATIVE_HOST_VERSION_SKEW } from '@farmslot/agent-runtime/native/host-unavailable';
import { NATIVE_HOST_EVAL_CAPSULE_VERSION } from '@farmslot/agent-runtime/native/ipc';
import {
  findBuiltInHarnessProfile,
  Methods,
  type NativeSessionListResult,
  primaryRoleForFlow,
  type QueueItem,
  type Run,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { loadSlotVars, readSlotPools } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { readEvalExperimentManifest } from './experiment-manifest.js';
import { dispatchableProjectSlots } from './native-coverage.js';
import { boundSlotId } from './native-coverage-guard.js';
import { runMatchesEvalQueueCell } from './queue-cell-trial.js';
import { trialRunTransport } from './trial-transport.js';

type SlotHost = { host: string; machine: string };

/** As in native dispatch: the gateway owns the host of a local slot, a node the others. */
const executionNode = ({ host, machine }: SlotHost): string =>
  isLocal(host, machine) ? 'local' : machine;

function pendingHost(executionNodeId: string) {
  if (executionNodeId === 'local') {
    const local = nativeSessionManager.metadata();
    return {
      pending: local.hostUpdatePending,
      runtime: local.hostRuntimeVersion,
      capsule: local.hostEvalCapsuleVersion,
      incompatible: local.hostEvalCapsuleIncompatible,
    };
  }
  const node = getNode(executionNodeId);
  return {
    pending: node?.nativeHostSkew,
    runtime: node?.nativeHostRuntimeVersion,
    capsule: node?.nativeHostEvalCapsuleVersion,
    incompatible: node?.nativeHostEvalCapsuleIncompatible,
  };
}

/**
 * The runtime an execution node's native host runs when a trial must not start on it, or undefined.
 * The node judged the host against its own release, which can differ from this gateway's, so its
 * eval capsule version is compared here too. A skewed host is refused unless it was reported
 * compatible: a node or host from before the eval capsule version cannot say so.
 */
function staleRuntime(executionNodeId: string): string | undefined {
  const { pending, runtime, capsule, incompatible } = pendingHost(executionNodeId);
  const matches = capsule === NATIVE_HOST_EVAL_CAPSULE_VERSION;
  if (pending ? matches && incompatible === false : matches || capsule === undefined)
    return undefined;
  return `${runtime ?? 'of another build'} (eval capsule version ${capsule ?? 'unknown'})`;
}

/** Why a native trial must not start on one of `hosts` now, or undefined when it may. */
function staleHostRefusal(
  hosts: readonly { machine: string; executionNodeId: string }[],
): { message: string; userAction: string } | undefined {
  const stale = new Map<string, string>();
  for (const { machine, executionNodeId } of hosts) {
    const version = staleRuntime(executionNodeId);
    if (version) stale.set(machine, version);
  }
  if (!stale.size) return undefined;
  const named = [...stale].map(
    ([machine, version]) => `${machine} still runs native/host.js runtime ${version}`,
  );
  return {
    message: `Native eval trial refused: ${named.join('; ')}, with an incompatible protocol or eval capsule (this gateway needs version ${NATIVE_HOST_EVAL_CAPSULE_VERSION}).`,
    userAction: `Let the native sessions on ${[...stale.keys()].join(', ')} go idle so the host refreshes, deploy this gateway's release there if it runs another, or limit slotId or allowedSlots to other machines.`,
  };
}

/** No validation prefix: a queued trial is retried, since the host refreshes once it is idle. */
function assertNativeHostsCurrent(slots: readonly SlotHost[]): void {
  const refusal = staleHostRefusal(
    slots.map((slot) => ({ machine: slot.machine, executionNodeId: executionNode(slot) })),
  );
  if (refusal)
    throw new GatewayMethodError('EVAL_NATIVE_HOST_STALE', refusal.message, {
      userAction: refusal.userAction,
    });
}

/**
 * Dispatch: refuses a native trial worker that would start fresh on a stale host. The node checks
 * the host its launch reaches again (agent-runtime blind-worker-host.ts), against its own release.
 */
export async function assertTrialWorkerHostCurrent(run: Run, slot: SlotHost): Promise<void> {
  const binding = selectAgentContext(run, {
    role: primaryRoleForFlow(run.flowType),
  })?.nativeSession;
  if (!binding) return assertNativeHostsCurrent([slot]);
  // The saved route decides: it can name the machine for a slot that now counts as local.
  const { executionNodeId } = binding;
  const refusal = staleHostRefusal([{ machine: slot.machine, executionNodeId }]);
  if (!refusal) return;
  // A saved worker may never have started, or its host may have lost it: both would start fresh.
  const listed = (await routeNativeExecution(
    binding.ownerPrincipalId,
    Methods.NATIVE_SESSION_LIST,
    { executionNodeId },
  )) as NativeSessionListResult;
  // Without an answer the launch itself refuses, as it cannot tell whether the worker exists.
  if (listed.unavailableExecutionNodes?.length) return;
  if (listed.sessions.some(({ id }) => id === binding.sessionId)) return;
  // NATIVE_HOST_VERSION_SKEW says nothing was launched. A generation says something was, so that
  // worker gets the other code, which dispatch reports as uncertain.
  const code = binding.generation ? 'EVAL_NATIVE_HOST_STALE' : NATIVE_HOST_VERSION_SKEW;
  throw new GatewayMethodError(code, refusal.message, { userAction: refusal.userAction });
}

/** Admission: refuses while any machine the trial could land on has an incompatible native host. */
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
  // One read of the pool serves every slot.
  const pools = readSlotPools();
  assertNativeHostsCurrent(await Promise.all(slots.map(({ slot }) => loadSlotVars(slot, pools))));
}

export const isStaleHostRefusal = (error: unknown): boolean =>
  error instanceof GatewayMethodError && error.code === 'EVAL_NATIVE_HOST_STALE';

/** As `eval.trial.start` resolves it; a request it would refuse is left to it. */
function isNativeQueuedTrial({ transport, runner, harnessProfile }: Record<string, unknown>) {
  if (transport !== undefined) return transport === 'native';
  const profile =
    typeof harnessProfile === 'string' ? findBuiltInHarnessProfile(harnessProfile) : undefined;
  const named = typeof runner === 'string' ? runner : profile?.runner;
  return trialRunTransport(undefined, named) === 'native';
}

/**
 * Queue: the same refusal while the row is still queued, so a waiting trial never starts to be put
 * back. It covers the hosts `admitBlindTrial` will, not only the slot selected for this attempt.
 */
export async function assertQueuedTrialHosts(
  item: Pick<QueueItem, 'queueKind' | 'project' | 'allowedSlots' | 'evalCell'> & {
    requestedSlotId?: string | null;
  },
): Promise<void> {
  if (item.queueKind !== 'eval-cell' || !item.evalCell) return;
  if (!isNativeQueuedTrial(item.evalCell.trialStartParams)) return;
  const { experimentManifestPath, trialId } = item.evalCell;
  const allowedSlots = item.allowedSlots ?? undefined;
  try {
    await assertTrialNativeHosts({
      project: item.project,
      slotId: boundSlotId(allowedSlots, item.requestedSlotId),
      allowedSlots,
    });
  } catch (error) {
    if (!isStaleHostRefusal(error)) throw error;
    // A trial that is already recorded is returned as it is, so it needs no host.
    const { trials } = await readEvalExperimentManifest(experimentManifestPath);
    if (!trials.some((trial) => runMatchesEvalQueueCell(trial.trialId, trialId))) throw error;
  }
}
