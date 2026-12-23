// fleet-slot-check.ts — what one fleet refresh observes about a slot.
import { effectiveSlotMode } from '@farmslot/slot-config';

import type { RawPoolJson } from '../core/config.js';

/** A host's reachability; `unloadable` when no slot on it has a config that loads. */
export type HostCheck = 'local' | 'ok' | 'fail' | 'skip' | 'unloadable';

/** One pool slot, addressed by its pool and index. */
export interface PoolSlotEntry {
  pool: RawPoolJson;
  slotIdx: number;
}

export interface SlotCheckResult {
  slot: string;
  machine: string;
  platform: string;
  project: string;
  ssh: string;
  dev: string;
  devserver: string;
  device: string;
  cdp: string;
  fixtures: string;
  branch: string;
  headSha?: string;
  session?: string;
  repo?: string;
  linkedWorktree?: boolean;
  agent: string;
  enabled: boolean;
  mode: string;
  dispatchable: boolean;
  repoBlocker?: string;
  /** When the repo probe behind `repoBlocker` started; an older observation never replaces a newer verdict. */
  repoObservedAt?: string;
  /** Why the slot's config could not be loaded; the row keeps its pool resources but is not probed or dispatchable. */
  configError?: string;
  resources?: Record<string, Record<string, string | number | boolean>>;
}

/** The check of a slot whose volume is not mounted: its pool config, and nothing probed. */
export function unmountedSlotCheck(
  { pool, slotIdx }: PoolSlotEntry,
  ssh: HostCheck | undefined,
): SlotCheckResult {
  const slot = pool.slots[slotIdx];
  const platform = slot.platform || pool.platform;
  return {
    slot: slot.id,
    machine: pool.machine,
    platform,
    project: slot.project || pool.project || '',
    ssh: ssh === 'local' ? 'LOCAL' : ssh === 'ok' ? 'OK' : 'FAIL',
    dev: '-',
    devserver: '-',
    device: String(
      (platform === 'android'
        ? slot.resources?.['android-emu']?.avd
        : slot.resources?.['ios-sim']?.simulator) ?? '',
    ),
    cdp: '-',
    fixtures: '-',
    branch: '-',
    repo: slot.repo,
    agent: '-',
    enabled: true,
    mode: effectiveSlotMode(slot),
    dispatchable: false,
    ...(slot.resources ? { resources: slot.resources } : {}),
  };
}

/** A check and when its probes started, on the gateway host's clock. */
export interface TimedSlotCheck extends SlotCheckResult {
  observedAt: number;
}

const newestChecks = new Map<string, TimedSlotCheck>();

/**
 * Each slot's check, or the later-started one already saved for it. A whole-fleet refresh and a
 * single slot's finish in any order, and an older observation must not replace a newer one. Call
 * it inside the status write chain.
 */
export function newestSlotChecks(results: readonly TimedSlotCheck[]): TimedSlotCheck[] {
  return results.map((result) => {
    const saved = newestChecks.get(result.slot);
    if (saved && saved.observedAt > result.observedAt) return saved;
    newestChecks.set(result.slot, result);
    return result;
  });
}
