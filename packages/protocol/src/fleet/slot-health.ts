import type { SlotHealth, SlotStatus } from '../contracts/slots.js';

/**
 * Whether one slot health probe value reports a real failure: `FAIL`, or a device probe such as
 * `sim:FAIL` / `emu:FAIL`. `OFF` (not booted yet) and `-` (not probed) are not failures.
 */
export function isSlotHealthValueFailed(value: string): boolean {
  return value === 'FAIL' || value.endsWith(':FAIL');
}

/** Whether any of the slot's ssh, device, dev server, or CDP probes failed. */
export function slotHealthHasFailure(health: SlotHealth): boolean {
  return [health.ssh, health.device, health.devserver, health.cdp].some(isSlotHealthValueFailed);
}

/** Whether the slot's device (`sim:OFF` / `emu:OFF`) or dev server (`OFF`) is not running yet. */
export function slotHealthIsCold(health: SlotHealth): boolean {
  return health.device.endsWith(':OFF') || health.devserver === 'OFF';
}

/**
 * A ready slot whose only reason for `dispatchable: false` is that its device or dev server is not
 * running yet. The fleet refresh requires both to be up for `dispatchable`, but dispatch still
 * selects such a slot and prepare boots them, so it is healthy and idle, not an issue.
 */
export function isColdReadySlot(slot: SlotStatus): boolean {
  return (
    slot.lifecycle === 'ready' &&
    slot.enabled &&
    !slot.missingFromPool &&
    !slot.manualReservation &&
    !slot.repoBlocker?.trim() &&
    !slot.configError?.trim() &&
    !slot.workspaceError?.trim() &&
    (slot.health.ssh === 'OK' || slot.health.ssh === 'LOCAL') &&
    slot.agent !== 'working' &&
    !slotHealthHasFailure(slot.health) &&
    slotHealthIsCold(slot.health)
  );
}

/**
 * Whether a slot needs attention on its own, without its host: a blocker or load error, a ghost
 * missing from the pool, a FAIL probe, or a ready slot that cannot take work for a reason other
 * than being cold. Fleet clients add their host check (`isFleetMachineUnhealthy`) to this.
 */
export function slotHasFleetIssue(slot: SlotStatus): boolean {
  if (slot.workspaceError?.trim() || slot.configError?.trim() || slot.repoBlocker?.trim()) {
    return true;
  }
  if (slot.missingFromPool) return true;
  if (slotHealthHasFailure(slot.health)) return true;
  const disabled = slot.lifecycle === 'disabled' || !slot.enabled;
  return !disabled && slot.lifecycle === 'ready' && !slot.dispatchable && !isColdReadySlot(slot);
}
