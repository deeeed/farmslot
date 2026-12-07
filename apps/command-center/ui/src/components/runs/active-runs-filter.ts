import {
  type RunListRow,
  selectRunList,
  slotMachineMap,
  type SlotStatus,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';

/** The Active tab's runs before its local filters; the sidebar badge and list use the same set. */
export function activeRunsForGlobalFilters(
  runs: readonly RunListRow[],
  globalFilters: GlobalFilters,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
): RunListRow[] {
  return selectRunList(runs, {
    scope: 'active',
    projects: globalFilters.projects,
    machines: globalFilters.machines,
    slotMachines: slotMachineMap(slots),
  });
}
