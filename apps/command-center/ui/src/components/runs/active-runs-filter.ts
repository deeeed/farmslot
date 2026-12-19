import {
  partitionSupersededPrepareRuns,
  type RunListRow,
  selectRunList,
  slotMachineMap,
  type SlotStatus,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';

/**
 * The Active tab's runs before its local filters, without the failed prepares a newer retry
 * superseded: the list collapses those, so the sidebar badge and activity bar leave them out.
 */
export function activeRunsForGlobalFilters(
  runs: readonly RunListRow[],
  globalFilters: GlobalFilters,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
): RunListRow[] {
  const active = selectRunList(runs, {
    scope: 'active',
    projects: globalFilters.projects,
    machines: globalFilters.machines,
    slotMachines: slotMachineMap(slots),
  });
  return partitionSupersededPrepareRuns(active).visible;
}
