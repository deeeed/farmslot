// ADR-080 Part A: Admin-only `runtime.capability.claims` RPC handler.
import {
  normalizeRuntimeCapabilityClaimsParams,
  type Principal,
  type RuntimeCapabilityClaimsResult,
  taskTitleText,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus } from '../fleet/state.js';
import { getCachedRunWithArchived, getRun } from '../runs/store.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import { resolveWorkbenchPrincipalScope } from '../workbench/principal-scope.js';

/**
 * Paginated read of capability claims, holders, and ordered waiters across slots and machines.
 * Foreign principals are redacted to `{ redacted: true, label: 'another principal' }`.
 */
export async function runtimeCapabilityClaims(
  rawParams: unknown,
  principal?: Principal,
): Promise<RuntimeCapabilityClaimsResult> {
  const parsed = normalizeRuntimeCapabilityClaimsParams(rawParams);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const scope = resolveWorkbenchPrincipalScope(principal);
  const fleet = await loadFleetStatus(false, false);
  const slotMachines = new Map(fleet.slots.map((slot) => [slot.slot, slot.machine]));
  const result = await getRuntimeCapabilityRegistry().claims(parsed.value, {
    ownedPrincipalIds: scope.ownedPrincipalIds,
    runPrincipalId: (runId) => {
      const run = getRun(runId) ?? getCachedRunWithArchived(runId);
      return run?.createdByPrincipalId ?? run?.nativeOwnerPrincipalId;
    },
    runLabel: (runId) => {
      const run = getRun(runId) ?? getCachedRunWithArchived(runId);
      if (!run) return undefined;
      return (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || run.id;
    },
    slotMachine: (slotId) => slotMachines.get(slotId),
  });
  if ('invalidCursor' in result) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid runtime.capability.claims cursor');
  }
  return result;
}
