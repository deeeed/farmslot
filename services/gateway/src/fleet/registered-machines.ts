// The scheduler rule for members' machines (ADR-084 slice 4): they take no farm work at all.
import { existsSync } from 'node:fs';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import type { RawPoolJson } from '@farmslot/slot-config';

import { GatewayMethodError } from '../core/method-error.js';

function registeredPools(): Partial<RawPoolJson>[] {
  const { pool } = currentFarmPaths('gateway');
  // A gateway without a pool directory has no machines at all.
  if (!existsSync(pool)) return [];
  return readPoolFiles<RawPoolJson>(pool)
    .map((entry) => entry.pool)
    .filter(({ registration }) => registration !== undefined);
}

function refusal(machine: string): string {
  return `${machine} is a member's own machine. It serves only its owner's chats and takes no farm work.`;
}

export function registeredSlotRefusal(slotId: string): string | null {
  const pool = registeredPools().find(({ slots }) => slots?.some(({ id }) => id === slotId));
  return pool ? refusal(String(pool.machine)) : null;
}

export function registeredMachineRefusal(machine: string): string | null {
  return registeredPools().some((pool) => pool.machine === machine) ? refusal(machine) : null;
}

export function assertSlotTakesFarmWork(slotId: string): void {
  const refused = registeredSlotRefusal(slotId);
  if (refused) throw new GatewayMethodError('MACHINE_OWNER_ONLY', refused);
}

export function assertMachineTakesFarmWork(machine: string): void {
  const refused = registeredMachineRefusal(machine);
  if (refused) throw new GatewayMethodError('MACHINE_OWNER_ONLY', refused);
}
