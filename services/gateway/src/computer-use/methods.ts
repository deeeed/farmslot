// methods.ts: computerUse.* — install, approve and emergency revoke (admin only).
import type {
  ComputerUseApproveParams,
  ComputerUseApproveResult,
  ComputerUseInstallParams,
  ComputerUseInstallResult,
  ComputerUseRevokeParams,
  ComputerUseRevokeResult,
  NodeComputerUseHealth,
  NodeComputerUseStopResult,
  RuntimeCapabilityLease,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { getRun } from '../runs/store.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';

import { approveRun, dropApprovals } from './approvals.js';
import { computerUseLeases, releaseComputerUseLease } from './health.js';
import { askNode, beginStop, computerUsePolicy, driverPin, watchStops } from './node.js';

const INSTALL_TIMEOUT_MS = 11 * 60_000;
const REVOKE_TIMEOUT_MS = 60_000;

/** Install the pinned driver and read readiness again. Quick when it is already installed. */
export async function computerUseInstall({
  slotId,
}: ComputerUseInstallParams): Promise<ComputerUseInstallResult> {
  const vars = await loadSlotVars(slotId);
  const { machine } = vars;
  const policy = await computerUsePolicy(machine);
  if (policy === 'off')
    throw new GatewayMethodError('COMPUTER_USE_OFF', `Computer use is off on ${machine}.`, {
      userAction: `Set computer_use.policy in pool/${machine}.json first.`,
    });
  const projectVars = await loadProjectVars(vars.projectName);
  if (!projectVars.projectJson.computer_use)
    throw new GatewayMethodError(
      'COMPUTER_USE_NOT_DECLARED',
      `Project ${vars.projectName} declares no computer_use profile.`,
      { userAction: 'Use a slot of a project that declares one.' },
    );
  const bundle = await ensureNodeSupportBundle(vars, projectVars.runtimeDir, {
    projectVars,
    selectSlot: false,
  });
  if (!bundle) throw new GatewayMethodError('SLOT_NOT_FOUND', `Slot ${slotId} has no project.`);
  const params = { pin: await driverPin(), policy, supportDir: bundle.supportDir };
  const health = await askNode(machine, 'install', params, INSTALL_TIMEOUT_MS);
  return { machine, health: health as NodeComputerUseHealth };
}

/** The route admits only a signed-in person: a gateway without accounts cannot tell one from a worker. */
export async function computerUseApprove({
  runId,
  machine,
}: ComputerUseApproveParams): Promise<ComputerUseApproveResult> {
  const stopped = watchStops(machine);
  if ((await computerUsePolicy(machine)) !== 'attended')
    throw new GatewayMethodError('INVALID_PARAMS', `${machine} is not an attended Mac.`);
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('RUN_NOT_FOUND', `Run ${runId} was not found.`);
  if (run.mode !== 'interactive')
    throw new GatewayMethodError('INVALID_PARAMS', 'Only an interactive run may be approved.');
  if (stopped())
    throw new GatewayMethodError(
      'COMPUTER_USE_STOPPED',
      `Computer use on ${machine} was just stopped. Allow the run again if you still want it.`,
    );
  return { runId, machine, expiresAt: approveRun(machine, runId) };
}

const unreleased = (machine: string) =>
  computerUseLeases(machine, ({ state }) => state !== 'released');

/** Release lease records one by one; what could not be released, in words. */
async function releaseAll(leases: RuntimeCapabilityLease[]): Promise<string[]> {
  const failures: string[] = [];
  for (const lease of leases) {
    try {
      const result = await releaseComputerUseLease(lease);
      failures.push(...result.failures.map(({ reason }) => reason));
    } catch (error) {
      failures.push(`${lease.slotId}: ${(error as Error).message}`);
    }
  }
  return failures;
}

/**
 * Stop the driver first, whatever the lease records say, then release them. Runs waiting for
 * this Mac lose their place too: a person who wants the screen back wants it to stay free.
 */
export async function computerUseRevoke({
  machine,
}: ComputerUseRevokeParams): Promise<ComputerUseRevokeResult> {
  const endStop = beginStop(machine);
  dropApprovals(machine);
  try {
    const held = await unreleased(machine);
    const [stop] = await Promise.allSettled([
      (async () => askNode(machine, 'stop', {}, REVOKE_TIMEOUT_MS))(),
    ]);
    // Requests that were waiting for the broker are refused while this stop runs, so let them pass.
    await getRuntimeCapabilityRegistry().settled();
    // Waiting runs first, or releasing the holder would hand the Mac to the next one.
    const leases = await unreleased(machine);
    const waiting = leases.filter(({ state }) => state === 'queued');
    const failures = await releaseAll(waiting);
    failures.push(...(await releaseAll(leases.filter((lease) => !waiting.includes(lease)))));
    if (stop.status === 'rejected') throw stop.reason;
    const { stopped } = stop.value as NodeComputerUseStopResult;
    // The node's own report of the stop releases leases too, so read what is gone, not who did it.
    const left = new Set((await unreleased(machine)).map(({ id }) => id));
    const releasedLeaseIds = held.map(({ id }) => id).filter((id) => !left.has(id));
    return { machine, stopped, releasedLeaseIds, failures };
  } finally {
    endStop();
  }
}
