import { randomUUID } from 'node:crypto';

import {
  type CanonicalDeviceTarget,
  canonicalPrincipalGeneration,
  DeviceControlRefusal,
  type DeviceControlTakeOverParams,
  type DeviceControlTakeOverResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readSlotRow } from '../core/state.js';
import { readDeviceReach } from '../fleet/device-fleet-inventory.js';
import { runResume } from '../methods/run/lifecycle-control.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';

import {
  type ControlCaller,
  controlOfDevice,
  endControl,
  holdControl,
  requireControl,
} from './control-sessions.js';
import { liftDeviceFence, raiseDeviceFence } from './fence.js';
import { endIntervention, recordIntervention } from './human-interventions.js';
import { startNodeControl, stopNodeControl } from './node-control.js';
import { assertSlotQuiet, quiesceSlot, slotBusyReason } from './quiesce.js';
import { slotAutomation } from './slot-automation.js';
import { type ResolvedDeviceTarget, resolveDeviceTarget } from './target.js';

const REASON_MAX = 500;

export function requiredText(value: unknown, name: string, max = 512): string {
  if (typeof value === 'string' && value.trim() && value.length <= max) return value.trim();
  throw new GatewayMethodError('INVALID_PARAMS', `${name} must be text of 1 to ${max} characters`);
}

/** What has to be undone when a take-over fails, in the order it was done. */
type Undo = Array<[what: string, step: () => Promise<unknown>]>;

async function unwind(undo: Undo): Promise<void> {
  for (const [what, step] of undo.reverse()) {
    try {
      await step();
    } catch (error) {
      console.warn(
        `[device-control] undoing ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** A failed take-over leaves the run as it was, or says that it could not. */
async function resumeAfter(runId: string, cause: unknown, caller: ControlCaller): Promise<unknown> {
  try {
    await runResume({ runId }, caller.broadcast);
    return cause;
  } catch (error) {
    const note = `Run ${runId.slice(0, 8)} stays paused: ${error instanceof Error ? error.message : String(error)}`;
    console.warn(`[device-control] ${note}`);
    if (!(cause instanceof DeviceControlRefusal)) return cause;
    return new DeviceControlRefusal(
      cause.code,
      `${cause.message.slice(cause.code.length + 2)} ${note}`,
    );
  }
}

async function claimWindow(
  resolved: ResolvedDeviceTarget,
  controlId: string,
  reason: string,
  takenAt: string,
  caller: ControlCaller,
  undo: Undo,
): Promise<void> {
  const { target } = resolved;
  const { windowId } = target;
  if (!windowId) return;
  const registry = getRuntimeCapabilityRegistry();
  await registry.beginControlOverride(windowId, {
    controlId,
    principalId: caller.principal.id,
    principalGeneration: canonicalPrincipalGeneration(caller.principal.generation),
    ...(caller.credentialId ? { credentialId: caller.credentialId } : {}),
    takenAt,
    reason,
    handoffEpoch: target.handoffEpoch,
    fence: 'fencing',
  });
  undo.push(['the window override', () => registry.endControlOverride(windowId, controlId)]);
}

/** The person agreed to stop nothing: a run that started since they looked is asked about first. */
async function assertNoAutomation({ slotId, windowId }: CanonicalDeviceTarget): Promise<void> {
  const row = await readSlotRow(slotId);
  const runId = typeof row?.current_run_id === 'string' ? row.current_run_id : undefined;
  if (windowId || slotAutomation(slotId, runId, String(row?.agent))) {
    throw new DeviceControlRefusal('DEVICE_IN_USE', `a run on ${slotId} uses this device.`);
  }
  // A finished run can still have a worker or a command at work.
  const busy = await slotBusyReason(slotId);
  if (busy) throw new DeviceControlRefusal('DEVICE_IN_USE', `${slotId} is not idle: ${busy}.`);
}

/** Between the first check and the grant the world moved for seconds: look again. */
async function assertUnchanged(
  before: ResolvedDeviceTarget,
  caller: ControlCaller,
): Promise<ResolvedDeviceTarget> {
  if (!caller.connected() || !caller.stillAuthorized()) {
    throw new DeviceControlRefusal('CONTROL_AUTHORITY_REFUSED', 'your connection or access ended.');
  }
  const { slotId, resourceId } = before.target;
  const now = await resolveDeviceTarget(slotId, resourceId, caller);
  if (JSON.stringify(now.target) !== JSON.stringify(before.target) || now.node !== before.node) {
    throw new DeviceControlRefusal(
      'STALE_CONTROL_EPOCH',
      `${slotId} changed during the take-over.`,
    );
  }
  return now;
}

/**
 * ADR-081 §4.4, in order: fence automated access, stop and confirm the worker, record the
 * override and the taint, then grant. Any failure undoes what was done and grants nothing.
 */
export async function takeOverDevice(
  params: DeviceControlTakeOverParams,
  caller: ControlCaller,
): Promise<DeviceControlTakeOverResult> {
  const slotId = requiredText(params?.slotId, 'slotId');
  const resourceId = requiredText(params?.resourceId, 'resourceId');
  const reason = requiredText(params?.reason, 'reason', REASON_MAX);
  const resolved = await resolveDeviceTarget(slotId, resourceId, caller);
  const { target, device, node } = resolved;
  const current = controlOfDevice(target.physicalId);
  if (current?.caller.clientId === caller.clientId && current.session.target.slotId === slotId) {
    return {
      session: current.session,
      ...(current.runId ? { quiescedRunId: current.runId } : {}),
    };
  }
  const { deviceKey, slotIds, direct } = await readDeviceReach(device);
  const controlId = randomUUID();
  const takenAt = new Date().toISOString();
  raiseDeviceFence({ controlId, deviceKey, slotIds, ...(direct ? { direct } : {}) });
  // Undone last to first: the engine resumes only after the fence that would refuse it is gone.
  const undo: Undo = [];
  let paused: string | undefined;
  try {
    // Under the fence, so nothing can start between this answer and the quiesce.
    if (params.expectIdle && slotIds.length) await assertNoAutomation(resolved.target);
    await claimWindow(resolved, controlId, reason, takenAt, caller, undo);
    for (const other of slotIds) if (other !== slotId) await assertSlotQuiet(other);
    // A device no slot owns has nothing automated to stop, nor has a slot that was found idle:
    // the fence keeps others out, and a finished run keeps the proofs it has.
    const runId =
      slotIds.length && !params.expectIdle
        ? await quiesceSlot(slotId, {
            broadcast: caller.broadcast,
            paused: (id) => {
              paused = id;
            },
          })
        : undefined;
    await assertUnchanged(resolved, caller);
    undo.push(['input on the node', () => stopNodeControl(node, controlId)]);
    const grant = await startNodeControl(node, controlId, device);
    let interventionId: string | undefined;
    if (runId) {
      const id = await recordIntervention(runId, target, caller.principal, reason, takenAt);
      interventionId = id;
      undo.push([
        'the intervention record',
        () => endIntervention(runId, id, new Date().toISOString()),
      ]);
    }
    if (target.windowId) {
      await getRuntimeCapabilityRegistry().holdControlOverride(target.windowId, controlId);
    }
    await assertUnchanged(resolved, caller);
    const session = {
      controlId,
      target,
      inputCapability: grant.inputCapability,
      ...(grant.detail ? { inputDetail: grant.detail } : {}),
      takenAt,
    };
    holdControl({
      session,
      caller,
      device,
      node,
      ...(direct ? { direct: direct.entry } : {}),
      ...(runId ? { runId } : {}),
      ...(interventionId ? { interventionId } : {}),
    });
    return { session, ...(runId ? { quiescedRunId: runId } : {}) };
  } catch (error) {
    await unwind(undo);
    liftDeviceFence(controlId);
    throw paused ? await resumeAfter(paused, error, caller) : error;
  }
}

export async function releaseDevice(controlId: unknown, caller: ControlCaller): Promise<boolean> {
  const id = requiredText(controlId, 'controlId');
  try {
    return await endControl(requireControl(id, caller.clientId, caller.principal));
  } catch (error) {
    // Releasing twice, or after control already ended, is what the caller wanted.
    if (error instanceof DeviceControlRefusal && error.code === 'CONTROL_NOT_HELD') return false;
    throw error;
  }
}
