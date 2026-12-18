import type { Run } from '@farmslot/protocol';
import type { ProjectVars, SlotVars } from '@farmslot/slot-config';

import { loadProjectVars, loadSlotVars } from '../../core/config.js';
import { expandTemplate } from '../../core/hooks.js';
import { withProjectMachineEnv } from '../../core/project-env.js';
import { readSlotRow } from '../../core/state.js';
import { execSharedDeviceCommand } from '../../host-services/shared-device-slot-ops.js';
import { getRun } from '../../runs/store.js';
import { getRuntimeCapabilityRegistryIfRegistered } from '../registry-handle.js';

import { checkSharedDeviceAction } from './action-guard.js';
import { createSharedDeviceHostAdapter } from './host-adapter.js';
import type { SharedDeviceRegistryOptions } from './registry-hooks.js';
import { openWindows } from './windows.js';

/**
 * From the first park write until a verified restore (ADR-080 B6.3), the run
 * gets no new device window. A finished or failed park admits again.
 */
export function isRunParkingForDevices(run: Pick<Run, 'park'> | undefined): boolean {
  const phase = run?.park?.phase;
  return phase !== undefined && phase !== 'restored' && phase !== 'failed';
}

async function currentSlotEpoch(slotId: string): Promise<number> {
  return Number((await readSlotRow(slotId))?.slot_epoch) || 0;
}

/**
 * ADR-080 B3.4 at the two dispatch choke points (`slot.action.run` and
 * resource control): the refusal for a command that reaches this slot's
 * `$shared` device without the slot's ready window, or null to run it.
 * `capabilityDispatch` is in-process only: the lease's own provider step.
 */
export async function sharedHookRefusal(
  slotId: string,
  slotVars: SlotVars,
  projectVars: ProjectVars,
  template: string,
  extraVars: Record<string, string> | undefined,
  options: { mode?: 'execute' | 'copy'; capabilityDispatch?: boolean } = {},
): Promise<string | null> {
  const verdict = await checkSharedDeviceAction({
    slotId,
    slotVars,
    mode: options.mode ?? 'execute',
    capabilityDispatch: options.capabilityDispatch === true,
    render: (vars) =>
      withProjectMachineEnv(
        expandTemplate(template, vars, projectVars, extraVars),
        vars,
        projectVars.projectJson,
        projectVars,
      ),
    readyWindow: async (device) => {
      const registry = getRuntimeCapabilityRegistryIfRegistered();
      const snapshot = registry ? await registry.snapshot() : undefined;
      return snapshot
        ? openWindows(snapshot).find(
            (window) =>
              window.physicalId === device.physicalId &&
              window.slotId === slotId &&
              window.state === 'ready',
          )
        : undefined;
    },
    currentSlotEpoch,
  });
  return verdict.touches ? (verdict.refusal ?? null) : null;
}

/** The resource-control side of {@link sharedHookRefusal}: the hook as the dispatch resolves it. */
export async function sharedControlRefusal(
  slotId: string,
  resourceId: string,
  action: string,
  extraVars: Record<string, string> | undefined,
  options: { capabilityDispatch?: boolean } = {},
): Promise<string | null> {
  const slotVars = await loadSlotVars(slotId);
  if (!slotVars.sharedDevices?.length) return null;
  const projectVars = await loadProjectVars(slotVars.projectName);
  const hooks: Record<string, string | undefined> =
    projectVars.projectJson.resources?.[resourceId]?.hooks ?? {};
  const hook = hooks[action];
  return hook
    ? sharedHookRefusal(slotId, slotVars, projectVars, hook, extraVars, {
        capabilityDispatch: options.capabilityDispatch === true,
      })
    : null;
}

/** The live gateway's window engine: host tools on the slot's machine, run-derived authority. */
export function gatewaySharedDeviceOptions(): SharedDeviceRegistryOptions {
  return {
    adapter: createSharedDeviceHostAdapter(execSharedDeviceCommand),
    slotEpochFor: currentSlotEpoch,
    // Server-derived from the run record only; never from request parameters.
    authorityForRun: (runId, now) => {
      const run = getRun(runId);
      return run?.createdByPrincipalId
        ? {
            kind: 'principal',
            principalId: run.createdByPrincipalId,
            principalGeneration: run.createdByPrincipalGeneration ?? 0,
          }
        : { kind: 'legacy-unattributed', adoptedAt: now };
    },
    isRunParking: (runId) => isRunParkingForDevices(getRun(runId)),
  };
}
