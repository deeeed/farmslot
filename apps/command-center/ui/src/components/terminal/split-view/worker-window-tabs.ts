import type { TmuxWorkerRef, TmuxWorkerSummary } from '@farmslot/protocol';

import type { WorkerWindowTab } from '../terminal-view-renderers.js';

/** The saved ref only addresses a stream. Resolve window numbers and names from live inventory. */
export function workerWindowTabs(
  workers: readonly TmuxWorkerSummary[],
  current: TmuxWorkerRef,
): WorkerWindowTab[] {
  const windows = new Map<number, WorkerWindowTab>();
  for (const { ref, active } of workers) {
    if (ref.nodeId !== current.nodeId || ref.session !== current.session || !ref.window) continue;
    const index = Number(ref.window);
    const selected = ref.target === current.target;
    const prior = windows.get(index);
    // pane_active is per window. Prefer that pane on entry, but never replace the attached pane.
    if (!prior || selected || (active && !prior.active)) {
      windows.set(index, { index, name: ref.windowName ?? '', active: selected, ref });
    }
  }
  return [...windows.values()].sort((a, b) => a.index - b.index);
}
