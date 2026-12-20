import { createHash } from 'node:crypto';

import { isTerminalWorkState, parseWorkSnapshot, type WorkSnapshot } from './schema.js';

// Observable Work Spec v1 §3.3 and §5: what a reader remembers, and how it joins units.

export interface WorkWatermark {
  seq: number;
  sha256: string;
  /** What no successor may change. */
  producer: string;
  parent?: string;
  terminal: boolean;
}

export type WorkObservationKind =
  | 'new'
  | 'advanced'
  | 'stale'
  | 'duplicate'
  | 'conflict'
  | 'quarantined';

export interface WorkObservation {
  kind: WorkObservationKind;
  snapshot: WorkSnapshot;
  reason?: string;
}

/** Judge one observed snapshot against the last accepted one. */
export function classifyWorkSnapshot(
  previous: WorkWatermark | undefined,
  bytes: Uint8Array,
): WorkObservation & { watermark: WorkWatermark } {
  const snapshot = parseWorkSnapshot(bytes);
  const observed: WorkWatermark = {
    seq: snapshot.seq,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    producer: snapshot.producer,
    ...(snapshot.parent === undefined ? {} : { parent: snapshot.parent }),
    terminal: isTerminalWorkState(snapshot.state),
  };
  if (!previous) return { kind: 'new', snapshot, watermark: observed };
  const keep = (kind: WorkObservationKind, reason?: string) => ({
    kind,
    snapshot,
    watermark: previous,
    ...(reason ? { reason } : {}),
  });
  if (observed.seq < previous.seq) return keep('stale');
  if (observed.seq === previous.seq)
    return observed.sha256 === previous.sha256
      ? keep('duplicate')
      : keep('conflict', `two different snapshots claim seq ${observed.seq}`);
  if (observed.producer !== previous.producer) return keep('quarantined', 'producer changed');
  if (observed.parent !== previous.parent) return keep('quarantined', 'parent changed');
  if (previous.terminal) return keep('quarantined', 'a final unit has a successor');
  return { kind: 'advanced', snapshot, watermark: observed };
}

/** Watermarks by `(source, id)`. The caller names each source and persists `entries()`. */
export class WorkWatermarks {
  private readonly marks: Map<string, WorkWatermark>;

  constructor(entries: Iterable<readonly [string, WorkWatermark]> = []) {
    this.marks = new Map(entries);
  }

  observe(source: string, id: string, bytes: Uint8Array): WorkObservation {
    const key = JSON.stringify([source, id]);
    const { watermark, ...observation } = classifyWorkSnapshot(this.marks.get(key), bytes);
    if (observation.snapshot.id !== id)
      return { ...observation, kind: 'quarantined', reason: 'the snapshot names another unit' };
    this.marks.set(key, watermark);
    return observation;
  }

  entries(): [string, WorkWatermark][] {
    return [...this.marks];
  }
}

export interface WorkCostTotal {
  /** Null when no unit reports spend: unknown is not zero. */
  usd: number | null;
  reported: number;
  unreported: number;
  /** True when any part of the total is an estimate. */
  estimated: boolean;
}

export function sumWorkCost(snapshots: readonly WorkSnapshot[]): WorkCostTotal {
  const costs = snapshots.flatMap(({ cost }) => (cost ? [cost] : []));
  const micros = costs.reduce((sum, { usd }) => sum + Math.round(usd * 1e6), 0);
  return {
    usd: costs.length ? micros / 1e6 : null,
    reported: costs.length,
    unreported: snapshots.length - costs.length,
    estimated: costs.some(({ basis }) => basis === 'estimate'),
  };
}

export const MAX_PARENT_HOPS = 64;

/** Units by id across explicitly joined roots. An id found twice is ambiguous and left out. */
export function indexWorkUnits(
  ...roots: readonly (readonly WorkSnapshot[])[]
): Map<string, WorkSnapshot> {
  const index = new Map<string, WorkSnapshot>();
  const ambiguous = new Set<string>();
  for (const snapshot of roots.flat()) {
    if (index.has(snapshot.id)) ambiguous.add(snapshot.id);
    index.set(snapshot.id, snapshot);
  }
  for (const id of ambiguous) index.delete(id);
  return index;
}

/** Ancestors nearest first, and why the walk ended when it was not at a unit without a parent. */
export function workAncestors(
  snapshot: WorkSnapshot,
  index: ReadonlyMap<string, WorkSnapshot>,
): { ancestors: WorkSnapshot[]; stopped?: 'cycle' | 'limit' | 'unavailable' } {
  const ancestors: WorkSnapshot[] = [];
  const visited = new Set([snapshot.id]);
  for (let parent = snapshot.parent; parent !== undefined; ) {
    if (visited.has(parent)) return { ancestors, stopped: 'cycle' };
    if (ancestors.length === MAX_PARENT_HOPS) return { ancestors, stopped: 'limit' };
    const next = index.get(parent);
    if (!next) return { ancestors, stopped: 'unavailable' };
    visited.add(parent);
    ancestors.push(next);
    parent = next.parent;
  }
  return { ancestors };
}
