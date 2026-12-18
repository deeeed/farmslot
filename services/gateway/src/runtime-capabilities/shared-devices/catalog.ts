import type {
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityResourceClaim,
  SlotSharedDevice,
} from '@farmslot/protocol';
import { parseIsolationPolicies, type SlotVars } from '@farmslot/slot-config';

import type { RuntimeCapabilityCatalogContext } from '../registry/types.js';

/**
 * ADR-080 B2: a provider that touches a `$shared` resource claims the PHYSICAL
 * device, not the alias. Every slot referencing the same shared entry resolves
 * to the same fleet-scoped claim id, so the existing FIFO queue arbitrates it
 * and a pre-existing slot-scoped claim on another alias still conflicts.
 */
function touchesResource(entry: RuntimeCapabilityCatalogEntry, resourceId: string): boolean {
  return (
    Object.values(entry.actions).some(
      (ref) => ref.kind === 'resource' && ref.resourceId === resourceId,
    ) || (entry.affectedResources ?? []).some((affected) => affected.resourceId === resourceId)
  );
}

function physicalClaims(
  claims: readonly RuntimeCapabilityResourceClaim[],
  device: SlotSharedDevice,
): RuntimeCapabilityResourceClaim[] {
  const physical: RuntimeCapabilityResourceClaim = {
    id: device.physicalId,
    access: 'exclusive',
    kind: 'device',
    scope: 'fleet',
  };
  return [...claims.filter((claim) => claim.kind !== 'device'), physical];
}

export function withSharedDevice(
  slotVars: Pick<SlotVars, 'sharedDevices' | 'resourceVars' | 'projectName'>,
  projectJson: { isolation_policies?: Record<string, unknown> },
  context: RuntimeCapabilityCatalogContext,
): RuntimeCapabilityCatalogContext {
  const device = slotVars.sharedDevices?.[0];
  if (!device) return context;
  // loadSlotVars already refused a missing or weaker-than-floor policy.
  const policy = parseIsolationPolicies(projectJson.isolation_policies, slotVars.projectName)[
    device.isolation
  ]!;
  const metroPort = Number(slotVars.resourceVars.metro_port) || undefined;
  return {
    ...context,
    capabilities: context.capabilities.map((entry) =>
      touchesResource(entry, device.resourceId)
        ? {
            ...entry,
            cost: { ...entry.cost, resources: physicalClaims(entry.cost.resources, device) },
          }
        : entry,
    ),
    sharedDevice: { device, policy, ...(metroPort ? { metroPort } : {}) },
  };
}
