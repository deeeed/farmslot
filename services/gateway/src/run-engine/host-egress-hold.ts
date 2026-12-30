// host-egress-hold.ts: hold a run's worker launch while its host has no outbound network.
import { setTimeout as delay } from 'node:timers/promises';

import { Events } from '@farmslot/protocol';

import { sleepUntilDrainEnds } from '../core/gateway-drain.js';
import { hostEgressBlocker } from '../fleet/egress-gate.js';
import { getRun, updateRunStep } from '../runs/store.js';

const POLL_MS = 5_000;

/**
 * find-slot already avoids such a host, but the network can go down during prepare, and a replay
 * can enter at dispatch. Returns false when the run stopped wanting the step meanwhile.
 */
export async function holdForHostEgress(
  runId: string,
  step: string,
  machine: string | undefined,
  broadcast: (event: string, payload: unknown) => void,
  stillWanted: () => boolean,
  pollMs = POLL_MS,
): Promise<boolean> {
  const blocker = () => (machine ? hostEgressBlocker(machine) : null);
  const reason = blocker();
  if (!reason) return true;
  const previousDetail = getRun(runId)?.steps.find(({ name }) => name === step)?.detail;
  const show = (detail: string | undefined) => {
    updateRunStep(runId, step, { detail });
    broadcast(Events.RUN_UPDATED, { run: getRun(runId) });
  };
  console.warn(`[run-engine] run ${runId.slice(0, 8)} step ${step} held: ${reason}`);
  show(`Held until the network recovers: ${reason}`);
  while (stillWanted()) {
    if (!blocker()) {
      show(previousDetail);
      return true;
    }
    await sleepUntilDrainEnds(runId, pollMs, delay);
  }
  return false;
}
