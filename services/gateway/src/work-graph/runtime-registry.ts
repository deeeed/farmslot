import type { WorkGraphRecord, WorkGraphStoreRuntime } from './interactive-edges.js';

/** Store runtime plus the live graph set, for owner modules the store itself calls. */
export interface WorkGraphOwnerRuntime extends WorkGraphStoreRuntime {
  allGraphs(): WorkGraphRecord[];
}

let factory: (() => WorkGraphOwnerRuntime) | undefined;

/** Registered once by `store.ts` at module load; avoids an import cycle back into the store. */
export function registerWorkGraphRuntime(create: () => WorkGraphOwnerRuntime): void {
  factory = create;
}

export function workGraphRuntime(): WorkGraphOwnerRuntime {
  if (!factory) throw new Error('Work graph store is not loaded');
  return factory();
}

/** The runtime once the store module has loaded, else `undefined` (early-boot observers). */
export function loadedWorkGraphRuntime(): WorkGraphOwnerRuntime | undefined {
  return factory?.();
}
