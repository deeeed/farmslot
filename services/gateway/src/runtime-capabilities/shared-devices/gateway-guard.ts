import type { ProjectVars, SlotVars } from '@farmslot/slot-config';

import { loadProjectVars, loadSlotVars } from '../../core/config.js';
import { expandTemplate } from '../../core/hooks.js';
import { withProjectMachineEnv } from '../../core/project-env.js';
import { readSlotRow } from '../../core/state.js';
import { slotFenceRefusal } from '../../device-control/fence.js';
import { getRuntimeCapabilityRegistryIfRegistered } from '../registry-handle.js';

import { checkSharedDeviceAction } from './action-guard.js';
import { openWindows } from './windows.js';

// Kept apart from gateway-runtime.ts: resource-manager imports this, and the run store would close an import cycle.

export async function currentSlotEpoch(slotId: string): Promise<number> {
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
  // ADR-081 §4.4: a person holds the slot's device, shared or not. The lease layer's own boot
  // and shutdown are judged in sharedControlRefusal, which knows the action.
  const fenced = options.capabilityDispatch ? null : slotFenceRefusal(slotId);
  if (fenced) return fenced;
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
  // A lease being released still stops its provider; its window closing ends the control session.
  const releasing = options.capabilityDispatch === true && action === 'shutdown';
  const fenced = releasing ? null : slotFenceRefusal(slotId);
  if (fenced) return fenced;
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
