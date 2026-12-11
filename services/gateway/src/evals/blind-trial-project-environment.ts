import type { Run } from '@farmslot/protocol';

import { blindProjectEnvironment } from '../core/project-env.js';
import { workerProjectEnvOptions, type WorkerShellContext } from '../runners/launch-command.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { type BlindTrialWorkerBoundary, blindTrialWorkerBoundary } from './blind-git.js';

/**
 * A dispatched trial worker's capsule. Its first launch freezes the project
 * domain values it keeps (blindProjectEnvironment) on the trial's isolation
 * record, so every retained launch reuses that arm, even after a config change.
 * An empty freeze is final too. Kept apart from blind-git.ts because it needs
 * launch-command.ts and core/project-env.ts, which both import blind-git.ts.
 */
export async function blindTrialDispatchBoundary(
  run: Run | null | undefined,
  worker: WorkerShellContext,
): Promise<BlindTrialWorkerBoundary | undefined> {
  const latest = run ? (getRun(run.id) ?? run) : run;
  const boundary = blindTrialWorkerBoundary(latest);
  const link = latest?.engineState?.evalExperiment;
  const isolation = link?.blind?.isolation;
  if (!latest || !boundary || !link?.blind || !isolation || isolation.projectEnvironment)
    return boundary;
  const projectEnvironment = blindProjectEnvironment(
    worker.projectJson,
    workerProjectEnvOptions(worker),
  );
  const { engineState } = latest;
  const updated = updateRun(latest.id, {
    engineState: {
      ...engineState,
      evalExperiment: {
        ...link,
        blind: { ...link.blind, isolation: { ...isolation, projectEnvironment } },
      },
    },
  });
  try {
    await persistRunNow(updated, 'blind trial project environment frozen');
  } catch (err) {
    // Undo the in-memory freeze so a retried dispatch persists it again instead of
    // launching on a value a restart would not recover.
    updateRun(latest.id, { engineState });
    throw err;
  }
  return { ...boundary, projectEnvironment };
}
