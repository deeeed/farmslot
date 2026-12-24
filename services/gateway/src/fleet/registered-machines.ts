// The scheduler rule for members' machines (ADR-084 slice 4): they take no farm work at all.
import { GatewayMethodError } from '../core/method-error.js';

import { readMachinePoolSnapshot } from './machine-pool-snapshot.js';

function refusal(machine: string): string {
  return `${machine} is a member's own machine. It serves only its owner's chats and takes no farm work.`;
}

export function registeredSlotRefusal(slotId: string): string | null {
  const pool = readMachinePoolSnapshot()
    .poolBySlot.get(slotId)
    ?.find((entry) => entry.pool.registration)?.pool;
  return pool ? refusal(pool.machine) : null;
}

export function registeredMachineRefusal(machine: string): string | null {
  const entries = readMachinePoolSnapshot().entriesByMachine.get(machine);
  return entries?.some(({ pool }) => pool.registration) ? refusal(machine) : null;
}

export function assertSlotTakesFarmWork(slotId: string): void {
  const refused = registeredSlotRefusal(slotId);
  if (refused) throw new GatewayMethodError('MACHINE_OWNER_ONLY', refused);
}

export function assertMachineTakesFarmWork(machine: string): void {
  const refused = registeredMachineRefusal(machine);
  if (refused) throw new GatewayMethodError('MACHINE_OWNER_ONLY', refused);
}
