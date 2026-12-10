import { useShallow } from 'zustand/react/shallow';

import type { Run } from '@farmslot/protocol';

import { useFleetStore } from '../../store/fleet';

import {
  type CancelledRunHoldSlotSlice,
  offeredSlotRelease,
  selectCancelledRunHoldSlot,
} from './run-slot-release';

const EMPTY_HOLD_SLOTS: CancelledRunHoldSlotSlice[] = [];

/**
 * Narrowly selects only the 5 hold-relevant primitive fields for a cancelled run's slot
 * so unrelated fleet heartbeats never re-render `RunDetailScreen`.
 */
export function useCancelledRunSlotRelease(
  run: Pick<Run, 'id' | 'status' | 'steps' | 'slotId'> | null,
  fallbackRunId: string,
  runActionable: boolean,
) {
  const holdSlot = useFleetStore(
    useShallow((s) =>
      selectCancelledRunHoldSlot(
        s.fleet?.slots,
        run?.id ?? fallbackRunId,
        run?.slotId,
        run?.status === 'cancelled' && runActionable,
      ),
    ),
  );
  if (!run) return null;
  return offeredSlotRelease(run, holdSlot ? [holdSlot] : EMPTY_HOLD_SLOTS, runActionable);
}
