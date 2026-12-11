import type { EvalTrialIsolation, Run } from '@farmslot/protocol';

import { resolveProjectCommandEnv } from '../core/project-env.js';
import { workerProjectEnvOptions, type WorkerShellContext } from '../runners/launch-command.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { type BlindTrialWorkerBoundary, blindTrialWorkerBoundary } from './blind-git.js';

type LibraryBinding = NonNullable<EvalTrialIsolation['recipeLibraryBinding']>;

const isolationOf = (run: Run | undefined) => run?.engineState?.evalExperiment?.blind?.isolation;

function withBinding(run: Run, binding: LibraryBinding): Pick<Run, 'engineState'> {
  const link = run.engineState?.evalExperiment;
  const blind = link?.blind;
  if (!link || !blind?.isolation) throw new Error(`Run ${run.id} has no blind trial isolation`);
  return {
    engineState: {
      ...run.engineState,
      evalExperiment: {
        ...link,
        blind: { ...blind, isolation: { ...blind.isolation, recipeLibraryBinding: binding } },
      },
    },
  };
}

/**
 * Save the trial's first library selection, then publish it. Until the save succeeds no
 * launch can read it, so a retry or replacement dispatch resolves and saves its own.
 */
async function freezeLibraryBinding(id: string, worker: WorkerShellContext) {
  const live = getRun(id);
  if (!live) throw new Error(`Run ${id} is not in the run store`);
  const saved = isolationOf(live)?.recipeLibraryBinding;
  if (saved) return saved;
  const resolved = resolveProjectCommandEnv(worker.projectJson, workerProjectEnvOptions(worker)).set
    .RECIPE_LIBRARY_PATH;
  const binding: LibraryBinding = { recipeLibraryPath: resolved ?? null };
  const generation = live.engineState?.generation;
  const reason = 'blind trial library binding';
  await persistRunNow(live, reason, true, { ...live, ...withBinding(live, binding) });
  const current = getRun(id);
  if (current !== live || current.engineState?.generation !== generation)
    throw new Error(`Run ${id} changed owner while its library binding was saved`);
  // Another launch of this generation may have published first; every launch keeps that one.
  const published = isolationOf(current)?.recipeLibraryBinding ?? binding;
  updateRun(id, withBinding(current, published));
  // A write queued before the publish may have replaced the file; land the published record.
  await persistRunNow(current, reason, true);
  return published;
}

/**
 * A dispatched trial worker's capsule. Its first launch saves the recipe library
 * selection its worker shell exports (RECIPE_LIBRARY_PATH, pinned libraries applied)
 * on the trial's isolation record, so every later launch keeps that arm. Nothing else
 * from the project environment is stored. Kept apart from blind-git.ts because it needs
 * launch-command.ts and the run store.
 */
export async function blindTrialDispatchBoundary(
  run: Run | null | undefined,
  worker: WorkerShellContext,
): Promise<BlindTrialWorkerBoundary | undefined> {
  const boundary = blindTrialWorkerBoundary(run);
  if (!run || !boundary || boundary.recipeLibraryPath !== undefined) return boundary;
  const binding = await freezeLibraryBinding(run.id, worker);
  return { ...boundary, recipeLibraryPath: binding.recipeLibraryPath };
}
