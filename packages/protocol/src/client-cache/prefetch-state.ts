import type { Run } from '../contracts/runs.js';
import type { ResourceChangedPayload } from '../transport/events.js';

import type { ContentPrefetchTarget } from './prefetch.js';
import type { ResourceCacheConnection } from './types.js';

export type PrefetchPlan = 'gate' | 'slot' | 'frozen';

export interface PrefetchRunState {
  target: ContentPrefetchTarget;
  status: 'queued' | 'running' | 'done';
  rerun: boolean;
  /** A `run.get` reply a package check already read. */
  run?: Run;
  controller?: AbortController;
  plan?: PrefetchPlan;
  slotId?: string;
  packageId?: string;
  head?: string;
  historyId?: string;
  /** Target version/updatedAt already reflected by the last `run.get` read. */
  ver?: string;
  /** Highest `{ family: 'run', runId }` revision observed per resource-change epoch. */
  epoch?: string;
  rev?: number;
  /** Monotonic dirty/checked counters so concurrent events or aborted checks are never lost. */
  gDirty: number;
  gDone: number;
  rDirty: number;
  rDone: number;
  check: {
    controller?: AbortController;
    again: boolean;
    lastAt: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  retry: { failures: number; timer?: ReturnType<typeof setTimeout> };
}

export function updatedAt(target: ContentPrefetchTarget): number {
  const value =
    typeof target.updatedAt === 'string' ? Date.parse(target.updatedAt) : target.updatedAt;
  return value !== undefined && Number.isFinite(value) ? value : 0;
}

export function targetVersion(target: ContentPrefetchTarget): string {
  return target.listVersion !== undefined ? `v:${target.listVersion}` : `u:${updatedAt(target)}`;
}

export function appendToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function createInitialRunState(target: ContentPrefetchTarget): PrefetchRunState {
  return {
    target,
    status: 'queued',
    rerun: false,
    gDirty: 0,
    gDone: 0,
    rDirty: 0,
    rDone: 0,
    check: { again: false, lastAt: -Infinity },
    retry: { failures: 0 },
  };
}

export function stateNeedsRunCheck(state: PrefetchRunState, hasReviewHistory: boolean): boolean {
  return (
    (state.plan === 'gate' && state.gDirty > state.gDone) ||
    (hasReviewHistory && state.rDirty > state.rDone)
  );
}

export function noteRunResourceChange(
  state: PrefetchRunState,
  epoch: string,
  revision: number,
): boolean {
  if (state.epoch === epoch && state.rev !== undefined && revision <= state.rev) return false;
  state.epoch = epoch;
  state.rev = revision;
  state.rDirty++;
  return true;
}

export function hasTargetVersionChanged(
  state: PrefetchRunState,
  target: ContentPrefetchTarget,
): boolean {
  const next = targetVersion(target);
  return state.ver !== undefined
    ? next !== state.ver
    : updatedAt(state.target) !== updatedAt(target) ||
        state.target.listVersion !== target.listVersion;
}

export function recordRunChecked(
  state: PrefetchRunState,
  gSeq: number,
  rSeq: number,
  ver: string,
): void {
  state.gDone = Math.max(state.gDone, gSeq);
  state.rDone = Math.max(state.rDone, rSeq);
  state.ver = ver;
}

export function collectChangedPrefetchRuns(
  runs: ReadonlyMap<string, PrefetchRunState>,
  payload: ResourceChangedPayload,
  hasReviewHistory: boolean,
): Set<PrefetchRunState> {
  const changed = new Set<PrefetchRunState>();
  for (const { key, revision } of payload.changes) {
    if (hasReviewHistory && key.family === 'run') {
      const state = runs.get(key.runId);
      if (state && noteRunResourceChange(state, payload.epoch, revision)) changed.add(state);
    } else if (key.family === 'package') {
      const state = runs.get(key.runId);
      if (state?.plan === 'gate') {
        state.gDirty++;
        changed.add(state);
      }
    } else if (key.family === 'workspace' && 'slotId' in key) {
      for (const state of runs.values())
        if (
          state.plan === 'slot' &&
          state.slotId === key.slotId &&
          (!key.runId || key.runId === state.target.runId)
        )
          changed.add(state);
    }
  }
  return changed;
}

export function stopPrefetchCheck(state: PrefetchRunState): void {
  state.check.controller?.abort();
  state.check.controller = undefined;
  if (state.check.timer !== undefined) clearTimeout(state.check.timer);
  state.check.timer = undefined;
  state.check.again = false;
}

export function stopPrefetchRetry(state: PrefetchRunState): void {
  if (state.retry.timer !== undefined) clearTimeout(state.retry.timer);
  state.retry.timer = undefined;
}

export function isPrefetchEnabled(next: ResourceCacheConnection): boolean {
  return next.connected && next.foreground !== false && next.capabilities?.batchedContent === true;
}
