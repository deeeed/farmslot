// The dispatch under way on each farm and what became of each ticket. Closing the sheet stops
// nothing, and opening it again shows the same tickets.
import { create } from 'zustand';

import { Methods, type RunCreateResult, type SessionTransport } from '@farmslot/protocol';
import type { Lane } from '@farmslot/review-dispatch';

import { currentFarm } from './command-draft';
import { homeConnection, messageOf } from './home-connection';

/** The run a ticket got, or why it got none. */
export type TicketOutcome =
  | { runId: string; error?: undefined }
  | { runId?: undefined; error: string };

export interface DispatchBatch {
  busy: boolean;
  outcomes: Readonly<Record<string, TicketOutcome>>;
}

const EMPTY: DispatchBatch = { busy: false, outcomes: {} };

const useBatches = create<{ batches: Readonly<Record<string, DispatchBatch>> }>(() => ({
  batches: {},
}));

export function readBatch(farm: string): DispatchBatch {
  return useBatches.getState().batches[farm] ?? EMPTY;
}

export function useDispatchBatch(farm: string): DispatchBatch {
  return useBatches(({ batches }) => batches[farm] ?? EMPTY);
}

function changeBatch(farm: string, change: Partial<DispatchBatch>): void {
  useBatches.setState(({ batches }) => ({
    batches: { ...batches, [farm]: { ...(batches[farm] ?? EMPTY), ...change } },
  }));
}

/** Forgets every ticket but these, once nothing is starting. */
export function keepOutcomes(farm: string, ids: readonly string[]): void {
  const { busy, outcomes } = readBatch(farm);
  const kept = Object.entries(outcomes).filter(([id]) => ids.includes(id));
  if (busy || kept.length === Object.keys(outcomes).length) return;
  changeBatch(farm, { outcomes: Object.fromEntries(kept) });
}

/** Creates the runs in order. A refused ticket keeps its place and says why. */
export async function dispatchLanes(
  lanes: readonly Lane[],
  transport: SessionTransport,
): Promise<void> {
  const farm = currentFarm();
  if (readBatch(farm).busy) return;
  changeBatch(farm, { busy: true });
  const settle = (id: string, outcome: TicketOutcome) =>
    changeBatch(farm, { outcomes: { ...readBatch(farm).outcomes, [id]: outcome } });
  for (const { ref, params } of lanes) {
    // The operator moved to another farm: what has not started stays here, to dispatch again.
    if (farm !== currentFarm()) break;
    if (!params) continue;
    try {
      const { run } = await homeConnection().client.request<RunCreateResult>(
        transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
        { ...params, transport },
        null,
      );
      settle(ref.id, { runId: run.id });
    } catch (error) {
      settle(ref.id, { error: messageOf(error) });
    }
  }
  changeBatch(farm, { busy: false });
}
