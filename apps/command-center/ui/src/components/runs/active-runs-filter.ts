import {
  type RunListRow,
  selectVisibleActiveRuns,
  slotMachineMap,
  type SlotStatus,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';

/** Attention and activity keep the combined feed, collapsing superseded prepare failures. */
export function activeRunsForGlobalFilters(
  runs: readonly RunListRow[],
  globalFilters: GlobalFilters,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
): RunListRow[] {
  return selectVisibleActiveRuns(runs, {
    projects: globalFilters.projects,
    machines: globalFilters.machines,
    slotMachines: slotMachineMap(slots),
  });
}
