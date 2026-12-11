import type { EvalTrialIsolation, Run } from '@farmslot/protocol';

import { resolveProjectCommandEnv } from '../core/project-env.js';
import { workerProjectEnvOptions, type WorkerShellContext } from '../runners/launch-command.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { type BlindTrialWorkerBoundary, blindTrialWorkerBoundary } from './blind-git.js';

function withBinding(run: Run, binding: EvalTrialIsolation['recipeLibraryBinding']): Partial<Run> {
  const link = run.engineState?.evalExperiment;
  const blind = link?.blind;
  if (!link || !blind?.isolation) return {};
  const isolation: EvalTrialIsolation = { ...blind.isolation, recipeLibraryBinding: binding };
  if (!binding) delete isolation.recipeLibraryBinding;
  return {
    engineState: {
      ...run.engineState,
      evalExperiment: { ...link, blind: { ...blind, isolation } },
    },
  };
}

/**
 * A dispatched trial worker's capsule. Its first launch freezes the recipe library
 * selection the worker shell exports (RECIPE_LIBRARY_PATH, pinned libraries applied)
 * on the trial's isolation record, so every retained launch keeps that arm, even
 * after a config change. Nothing else from the project environment is stored.
 * Kept apart from blind-git.ts because it needs launch-command.ts and core/project-env.ts.
 */
export async function blindTrialDispatchBoundary(
  run: Run | null | undefined,
  worker: WorkerShellContext,
): Promise<BlindTrialWorkerBoundary | undefined> {
  const latest = run ? (getRun(run.id) ?? run) : run;
  const boundary = blindTrialWorkerBoundary(latest);
  const isolation = latest?.engineState?.evalExperiment?.blind?.isolation;
  if (!latest || !boundary || !isolation || isolation.recipeLibraryBinding) return boundary;
  const recipeLibraryPath = resolveProjectCommandEnv(
    worker.projectJson,
    workerProjectEnvOptions(worker),
  ).set.RECIPE_LIBRARY_PATH;
  const binding = recipeLibraryPath === undefined ? {} : { recipeLibraryPath };
  const generation = latest.engineState?.generation;
  const updated = updateRun(latest.id, withBinding(latest, binding));
  try {
    await persistRunNow(updated, 'blind trial library binding frozen');
  } catch (err) {
    // Undo only this freeze, and only while this attempt still owns the run, so a
    // retried dispatch saves it again and a newer owner's state is never replaced.
    const current = getRun(latest.id);
    const frozen = current?.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding;
    if (
      current &&
      frozen &&
      frozen.recipeLibraryPath === recipeLibraryPath &&
      current.engineState?.generation === generation
    )
      updateRun(latest.id, withBinding(current, undefined));
    throw err;
  }
  return { ...boundary, recipeLibraryPath };
}
