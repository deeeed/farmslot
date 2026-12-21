// Stop hooks that outlived their timeout, by slot, until each one ends.
import type { ResourceShutdownOutcome } from './slot-cleanup.js';

const running = new Map<string, Set<Promise<ResourceShutdownOutcome>>>();

export function trackRunningStop(slotId: string, stop: Promise<ResourceShutdownOutcome>): void {
  const stops = running.get(slotId) ?? new Set();
  running.set(slotId, stops.add(stop));
  const ended = () => {
    stops.delete(stop);
    if (stops.size === 0 && running.get(slotId) === stops) running.delete(slotId);
  };
  // The cleanup that started the stop reports its failure; this only forgets it.
  void stop.then(ended, ended);
}

/** Every stop still running on the slot, whichever cleanup started it. */
export function runningStops(slotId: string): Promise<ResourceShutdownOutcome>[] {
  return [...(running.get(slotId) ?? [])];
}
