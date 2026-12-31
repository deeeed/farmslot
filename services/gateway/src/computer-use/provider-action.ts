// provider-action.ts: the lease broker's start, status and stop for a node-tool provider.
import {
  isGateParkInFlightOrFreed,
  isTerminalRunStatus,
  type NodeComputerUseHealth,
  parseProjectComputerUse,
  type RuntimeCapabilityNodeToolRef,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { isNodeTransportUnavailableError } from '../fleet/node-transport-errors.js';
import { getRun } from '../runs/store.js';
import type { RuntimeCapabilityActionResult } from '../runtime-capabilities/registry.js';

import { isApproved, useApproval } from './approvals.js';
import { askNode, computerUsePolicy, driverPin, watchStops } from './node.js';

const START_TIMEOUT_MS = 45_000;
const STATUS_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 30_000;

/** Why a run may not lease an attended Mac now, or null. */
function attendedRefusal(machine: string, runId: string): string | null {
  if (getRun(runId)?.mode !== 'interactive')
    return `${machine} is an attended Mac: only an interactive run may use its screen.`;
  if (!isApproved(machine, runId))
    return `${machine} is an attended Mac: a person must approve run ${runId} in Command Center first.`;
  return null;
}

/** Only a run that is working in this very slot may lease the Mac for it. */
function ownsSlot(runId: string, slotId: string, project: string): boolean {
  const run = getRun(runId);
  return (
    !!run &&
    run.slotId === slotId &&
    run.project === project &&
    run.status !== 'paused' &&
    !isGateParkInFlightOrFreed(run) &&
    !isTerminalRunStatus(run.status)
  );
}

async function start(
  slotId: string,
  ref: RuntimeCapabilityNodeToolRef,
  runId: string | undefined,
): Promise<RuntimeCapabilityActionResult> {
  if (!runId) return { ok: false, detail: 'Computer use needs a run that owns the lease.' };
  const vars = await loadSlotVars(slotId);
  const { machine } = vars;
  if (!ownsSlot(runId, slotId, vars.projectName))
    return { ok: false, detail: `Run ${runId} is not working in ${slotId}.` };
  const stopped = watchStops(machine);
  const policy = await computerUsePolicy(machine);
  if (policy === 'off') return { ok: false, detail: `Computer use is off on ${machine}.` };
  const refusal = policy === 'attended' ? attendedRefusal(machine, runId) : null;
  if (refusal) return { ok: false, detail: refusal };
  const { projectJson } = await loadProjectVars(vars.projectName);
  const profile = parseProjectComputerUse(projectJson.computer_use, 'computer_use')?.[ref.profile];
  if (!profile) return { ok: false, detail: `Profile "${ref.profile}" is not declared.` };
  const request = {
    pin: await driverPin(),
    policy,
    runId,
    slotId,
    slotRepo: vars.remoteRepo,
    profile,
  };
  if (stopped()) return { ok: false, detail: `A person stopped computer use on ${machine}.` };
  await askNode(machine, 'start', request, START_TIMEOUT_MS);
  if (policy === 'attended') useApproval(machine, runId);
  return { ok: true, detail: `cua-driver holds ${machine} for ${slotId}` };
}

export async function runNodeToolAction(
  slotId: string,
  ref: RuntimeCapabilityNodeToolRef,
  ownerRunId?: string,
): Promise<RuntimeCapabilityActionResult> {
  try {
    if (ref.action === 'start') return await start(slotId, ref, ownerRunId);
    const { machine } = await loadSlotVars(slotId);
    if (ref.action === 'stop') {
      await askNode(machine, 'stop', { slotId }, STOP_TIMEOUT_MS);
      return { ok: true, detail: `cua-driver stopped on ${machine}` };
    }
    const health = (await askNode(
      machine,
      'status',
      {},
      STATUS_TIMEOUT_MS,
    )) as NodeComputerUseHealth;
    if (health.lease?.slotId === slotId) return { ok: true };
    const last = health.lastStop;
    return { ok: false, detail: `The lease ended on ${machine}${last ? `: ${last.reason}` : ''}.` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // The node ends its own lease when the link drops; the broker confirms that on reconnect.
    return {
      ok: false,
      ...(isNodeTransportUnavailableError(error) ? { unavailable: true } : {}),
      detail,
    };
  }
}
