// Typed host-service boundary for ADR-080 shared-device isolation commands
// (`simctl`, `adb`), run on the machine that owns the slot's device.
import { loadSlotVars } from '../core/config.js';
import { execOnSlot, type ExecResult } from '../core/exec.js';

export async function execSharedDeviceCommand(
  slotId: string,
  command: string,
  timeoutMs: number,
): Promise<ExecResult> {
  return execOnSlot(await loadSlotVars(slotId), command, { timeout: timeoutMs });
}
