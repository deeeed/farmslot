import { closeInterruptedInterventions } from '../device-control/human-interventions.js';
import { getAllRuns, getArchivedRuns } from '../runs/store.js';

import type { RuntimeCapabilityRegistry } from './registry.js';

/** Startup reconciliation is explicit so validation gateways can opt out. */
export async function reconcileRuntimeCapabilityLeases(
  registry: RuntimeCapabilityRegistry,
  slotIds?: string[],
): Promise<void> {
  await getArchivedRuns();
  if (!slotIds) closeInterruptedInterventions(getAllRuns(), new Date().toISOString());
  await registry.recover(slotIds);
}
