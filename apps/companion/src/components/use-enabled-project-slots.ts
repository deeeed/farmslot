import { useMemo } from 'react';

import { useFleetStore } from '../store/fleet';

/** The slots of a project that work can be limited to, by name. */
export function useEnabledProjectSlots(project: string): string[] {
  const slots = useFleetStore((state) => state.fleet?.slots);
  return useMemo(
    () =>
      (slots ?? [])
        .filter((slot) => slot.project === project && slot.enabled !== false)
        .map((slot) => slot.slot)
        .sort(),
    [slots, project],
  );
}
