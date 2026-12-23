// The dispatch under way and what became of each ticket. It outlives the card that started it:
// closing the Command Bar stops nothing, and opening it again shows the same tickets.
import { Methods, type RunCreateResult, type SessionTransport } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';

import type { Lane } from './command-bar-model.js';

export type Outcome = { run: string; error?: undefined } | { run?: undefined; error: string };

interface Batch {
  farm: string;
  busy: boolean;
  outcomes: ReadonlyMap<string, Outcome>;
}

const newBatch = (): Batch => ({
  farm: getResourceWorkspaceKey() ?? '',
  busy: false,
  outcomes: new Map(),
});

let batch = newBatch();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function subscribeBatch(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** This farm's batch; another farm's is never shown. */
export function currentBatch(): Readonly<Batch> {
  if (batch.farm !== (getResourceWorkspaceKey() ?? '')) batch = newBatch();
  return batch;
}

export function hasRun(id: string): boolean {
  return currentBatch().outcomes.get(id)?.run !== undefined;
}

/** Forgets every ticket but these, once nothing is starting. */
export function keepOutcomes(ids: readonly string[]): void {
  const { busy, outcomes } = currentBatch();
  if (busy) return;
  batch.outcomes = new Map([...outcomes].filter(([id]) => ids.includes(id)));
}

/** Creates the runs in order. A refused one keeps its place and says why. */
export async function dispatchLanes(
  lanes: readonly Lane[],
  transport: SessionTransport,
): Promise<void> {
  currentBatch();
  const mine = batch;
  if (mine.busy) return;
  mine.busy = true;
  changed();
  for (const { ref, params } of lanes) {
    if (!params || mine.farm !== (getResourceWorkspaceKey() ?? '')) break;
    let outcome: Outcome;
    try {
      const { run } = await gateway.request<RunCreateResult>(
        transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
        { ...params, transport },
        { timeout: null },
      );
      outcome = { run: run.id };
    } catch (error) {
      outcome = { error: error instanceof Error ? error.message : String(error) };
    }
    mine.outcomes = new Map([...mine.outcomes, [ref.id, outcome]]);
    changed();
  }
  mine.busy = false;
  changed();
}
