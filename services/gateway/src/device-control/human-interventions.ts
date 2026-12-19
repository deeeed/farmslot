import { randomUUID } from 'node:crypto';

import {
  type CanonicalDeviceTarget,
  canonicalPrincipalGeneration,
  type HumanIntervention,
  type Principal,
  type Run,
  type RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import { getRun, persistRunNow, updateRun } from '../runs/store.js';

/** ADR-081 §4.4 step 3: the durable half of a take-over, on the run whose proofs it affects. */

function edit(
  runId: string,
  change: (interventions: readonly HumanIntervention[]) => HumanIntervention[],
): void {
  const run = getRun(runId);
  if (run) updateRun(runId, { humanInterventions: change(run.humanInterventions ?? []) });
}

/** The record is the proof that a person was here, so it is on disk before anyone acts on it. */
async function persist(runId: string): Promise<void> {
  const run = getRun(runId);
  if (run) await persistRunNow(run, 'human intervention', true);
}

export async function recordIntervention(
  runId: string,
  target: CanonicalDeviceTarget,
  principal: Principal,
  reason: string,
  startedAt: string,
): Promise<string> {
  const id = `human-${randomUUID()}`;
  edit(runId, (interventions) => [
    ...interventions,
    {
      id,
      slotId: target.slotId,
      physicalId: target.physicalId,
      ...(target.windowId ? { windowId: target.windowId } : {}),
      handoffEpoch: target.handoffEpoch,
      principalId: principal.id,
      principalGeneration: canonicalPrincipalGeneration(principal.generation),
      reason,
      startedAt,
    },
  ]);
  await persist(runId);
  return id;
}

export async function endIntervention(runId: string, id: string, endedAt: string): Promise<void> {
  edit(runId, (interventions) =>
    interventions.map((entry) =>
      entry.id === id && !entry.endedAt ? { ...entry, endedAt } : entry,
    ),
  );
  await persist(runId);
}

/** No control session survives its gateway: whatever was open ended with the previous process. */
export function closeInterruptedInterventions(runs: readonly Run[], now: string): void {
  for (const run of runs) {
    if (!run.humanInterventions?.some((entry) => !entry.endedAt)) continue;
    edit(run.id, (interventions) =>
      interventions.map((entry) => (entry.endedAt ? entry : { ...entry, endedAt: now })),
    );
  }
}

/** A later window of the same run proved the shared device clean again. */
export function markReisolated(window: RuntimeCapabilityWindow, at: string): void {
  const runId = window.owner.runId;
  const clears = (entry: HumanIntervention) =>
    entry.physicalId === window.physicalId &&
    entry.windowId !== undefined &&
    entry.windowId !== window.id &&
    entry.endedAt !== undefined &&
    !entry.reisolatedAt;
  if (!getRun(runId)?.humanInterventions?.some(clears)) return;
  edit(runId, (interventions) =>
    interventions.map((entry) => (clears(entry) ? { ...entry, reisolatedAt: at } : entry)),
  );
}
