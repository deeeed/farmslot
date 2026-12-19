import type { SlotRefreshParams, SlotRefreshResult, SlotStatus } from '@farmslot/protocol';

import { loadSlotVars } from '../../core/index.js';
import { loadFleetStatus } from '../../fleet/state.js';

import { recoverSlotWorkspace } from './recover-workspace.js';
import { type EventEmitter, recoverHint } from './shared.js';

export function slotRefreshBlockedReason(slot: SlotStatus | undefined): string | null {
  if (!slot) return null;
  if (slot.workspace?.recovery)
    return `Slot ${slot.slot} requires verified recovery. ${recoverHint(slot.slot)}`;
  const lc = slot.lifecycle;
  if (lc !== 'busy' && lc !== 'held' && !slot.currentRunId) return null;
  const runRef = slot.currentRunId ? ` (run ${slot.currentRunId.slice(0, 8)})` : '';
  return `Slot ${slot.slot} is ${lc}${runRef} — refresh would discard worker state`;
}

export async function slotRefresh(
  params: SlotRefreshParams,
  emit: EventEmitter,
  signal?: AbortSignal,
  options?: { exactWorkspace?: boolean },
): Promise<SlotRefreshResult> {
  if (params.release) return recoverSlotWorkspace(params, emit, signal);
  const vars = await loadSlotVars(params.slotId);
  if (!vars.slotEnabled) throw new Error(`Slot ${params.slotId} is disabled`);
  const slot = (await loadFleetStatus()).slots.find((slot) => slot.slot === params.slotId);
  const blocked = slotRefreshBlockedReason(slot);
  if (blocked) throw new Error(blocked);
  // Ordinary refresh keeps its resource posture and owner policy, through the same
  // releasing fence and capture owner as release/recovery. There is no unguarded reset.
  return recoverSlotWorkspace(params, emit, signal, { ...options, resetOnly: true });
}
