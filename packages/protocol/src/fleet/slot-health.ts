import type { SlotHealth, SlotStatus } from '../contracts/slots.js';
import { isBlindTrialRepoBlocker } from '../slots/tracking-branch.js';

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
 * Whether a slot needs attention on its own. Host trouble (`isFleetMachineUnhealthy`) belongs on the
 * host header, never on the host's slots.
 *
 * A ghost missing from the pool is always an issue; any other disabled slot never is, whatever its
 * errors say. An enabled slot is one for a blocker or load error, a FAIL probe, or being ready but
 * unable to take work for a reason other than being cold. Blind-trial Git isolation is normal while
 * the trial keeps the slot busy, and a leftover to clean up on any other slot.
 */
export function slotHasFleetIssue(slot: SlotStatus): boolean {
  if (slot.missingFromPool) return true;
  if (slot.lifecycle === 'disabled' || !slot.enabled) return false;
  if (slot.workspaceError?.trim() || slot.configError?.trim()) return true;
  const runningBlindTrial = slot.lifecycle === 'busy' && isBlindTrialRepoBlocker(slot.repoBlocker);
  if (slot.repoBlocker?.trim() && !runningBlindTrial) return true;
  if (slotHealthHasFailure(slot.health)) return true;
  return slot.lifecycle === 'ready' && !slot.dispatchable && !isColdReadySlot(slot);
}
