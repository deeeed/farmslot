// prepare-tracker.ts — Shell-owned `slot.prepare` state tracker for `farmslot tui`.
// Kept outside the Ink component tree so unmounting Ink for a `pi-tui` chat handoff
// never drops in-flight prepare steps, completion status, or the single-prepare guard.

import type { EventFrame } from '@farmslot/protocol';

import type { GatewayConnection } from '../gateway-client.js';

export interface PrepareState {
  slotId: string;
  running: boolean;
  steps: Array<{ name: string; detail: string }>;
}

export interface PrepareTracker {
  getState: () => PrepareState | null;
  subscribe: (listener: (state: PrepareState | null, notice?: string) => void) => () => void;
  start: (slotId: string) => void;
  dispose: () => void;
}

export function createPrepareTracker(connection: GatewayConnection): PrepareTracker {
  let state: PrepareState | null = null;
  const listeners = new Set<(next: PrepareState | null, notice?: string) => void>();

  const emit = (notice?: string): void => {
    for (const listener of listeners) listener(state, notice);
  };

  const unsubscribe = connection.onEvent((event: EventFrame) => {
    if (event.event !== 'slot.prepare.step') return;
    // Gateway payload: { requestId, slotId, name, detail } — steps announce
    // start only; completion is the slot.prepare RPC resolving.
    const payload = event.payload as { slotId?: string; name?: string; detail?: string };
    if (!state || !state.running || payload?.slotId !== state.slotId) return;
    state = {
      ...state,
      steps: [...state.steps, { name: payload.name ?? 'step', detail: payload.detail ?? '' }],
    };
    emit();
  });

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start(slotId: string) {
      state = { slotId, running: true, steps: [] };
      emit();
      void (async () => {
        try {
          await connection.call('slot.prepare', { slotId }, { timeoutMs: 1_800_000 });
          if (state && state.slotId === slotId) {
            state = { ...state, running: false };
          }
          emit(`prepare complete for ${slotId}`);
        } catch (err) {
          if (state && state.slotId === slotId) {
            state = { ...state, running: false };
          }
          emit(`prepare failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    },
    dispose() {
      unsubscribe();
      listeners.clear();
    },
  };
}
