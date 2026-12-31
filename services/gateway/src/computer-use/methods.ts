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
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { getRun } from '../runs/store.js';
import { currentSessionPrincipal } from '../security/work-originator.js';

import { approveRun } from './approvals.js';
import { computerUseLeases, releaseComputerUseLease } from './health.js';
import { askNode, computerUsePolicy, driverPin } from './node.js';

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

export async function computerUseApprove({
  runId,
  machine,
}: ComputerUseApproveParams): Promise<ComputerUseApproveResult> {
  const subject = currentSessionPrincipal()?.subject.type;
  if (subject !== undefined && subject !== 'person')
    throw new GatewayMethodError('PERSON_REQUIRED', 'Only a person may approve computer use.');
  if ((await computerUsePolicy(machine)) !== 'attended')
    throw new GatewayMethodError('INVALID_PARAMS', `${machine} is not an attended Mac.`);
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('RUN_NOT_FOUND', `Run ${runId} was not found.`);
  if (run.mode !== 'interactive')
    throw new GatewayMethodError('INVALID_PARAMS', 'Only an interactive run may be approved.');
  return { runId, machine, expiresAt: approveRun(machine, runId) };
}

/**
 * Stop the driver first, whatever the lease records say, then release them. Runs waiting for
 * this Mac lose their place too: a person who wants the screen back wants it to stay free.
 */
export async function computerUseRevoke({
  machine,
}: ComputerUseRevokeParams): Promise<ComputerUseRevokeResult> {
  for (const lease of await computerUseLeases(machine, ({ state }) => state === 'queued'))
    await releaseComputerUseLease(lease);
  const held = await computerUseLeases(machine, ({ state }) => state !== 'released');
  const { stopped } = (await askNode(
    machine,
    'stop',
    {},
    REVOKE_TIMEOUT_MS,
  )) as NodeComputerUseStopResult;
  const failures: string[] = [];
  for (const lease of await computerUseLeases(machine, ({ state }) => state !== 'released')) {
    const result = await releaseComputerUseLease(lease);
    failures.push(...result.failures.map(({ reason }) => reason));
  }
  // The node's own report of the stop releases leases too, so read what is gone, not who did it.
  const left = new Set(
    (await computerUseLeases(machine, ({ state }) => state !== 'released')).map(({ id }) => id),
  );
  const releasedLeaseIds = held.map(({ id }) => id).filter((id) => !left.has(id));
  return { machine, stopped, releasedLeaseIds, failures };
}
