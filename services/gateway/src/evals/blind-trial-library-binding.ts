import type { EvalTrialIsolation, Run } from '@farmslot/protocol';

import { resolveProjectCommandEnv } from '../core/project-env.js';
import { runGenerationOf } from '../run-engine/run-generation.js';
import { workerProjectEnvOptions, type WorkerShellContext } from '../runners/launch-command.js';
import { commitRunEvalLibraryBinding, getRun } from '../runs/store.js';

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
 * Save the selection this launch was built with. In the run's write turn the launch's inputs are
 * checked again, so a config edit made while the save waited refuses it; then ownership is checked
 * immediately before the rename: a replay that bumped the generation, or another launch that saved
 * a different arm first, refuses it, and nothing is written.
 */
async function commitLibraryBinding(
  id: string,
  generation: number,
  binding: LibraryBinding,
  assertLaunchInputs: () => Promise<void>,
): Promise<void> {
  await commitRunEvalLibraryBinding(
    id,
    (run) => withBinding(run, binding),
    (run) => {
      if (runGenerationOf(run) !== generation)
        throw new Error(`Run ${id} was superseded before its library binding was saved`);
      const saved = isolationOf(run)?.recipeLibraryBinding;
      if (saved && saved.recipeLibraryPath !== binding.recipeLibraryPath)
        throw new Error(`Run ${id} already saved another recipe library; dispatch it again`);
    },
    assertLaunchInputs,
  );
}

/** A trial worker's capsule, and the step that saves its library selection before launch. */
export interface BlindTrialDispatch {
  boundary: BlindTrialWorkerBoundary;
  /** Run after the launch's last admission check, immediately before the worker starts. */
  admit: () => Promise<void>;
  /** Whether a replay took the run since this dispatch began: its pane and records are not ours. */
  superseded: () => boolean;
  /** Run synchronously before each command that starts the worker or hands it the task. */
  assertOwned: () => void;
}

/**
 * A dispatched trial worker's capsule. Its first launch uses the recipe library selection its
 * worker shell exports (RECIPE_LIBRARY_PATH, pinned libraries applied) and saves it on the
 * trial's isolation record once the launch is admitted, so every later launch keeps that arm.
 * Nothing else from the project environment is stored. Kept apart from blind-git.ts because it
 * needs launch-command.ts and the run store. `generation` is the one the dispatch began under:
 * a replay queued behind the save takes the run before the save's result gets back here.
 */
export function blindTrialDispatchBoundary(
  run: Run | null | undefined,
  worker: WorkerShellContext,
  assertLaunchInputs: () => Promise<void>,
  generation: number,
): BlindTrialDispatch | undefined {
  const boundary = blindTrialWorkerBoundary(run);
  if (!run || !boundary) return undefined;
  const superseded = () => runGenerationOf(getRun(run.id)) !== generation;
  const assertOwned = () => {
    if (superseded())
      throw new Error(`Run ${run.id} was superseded while its worker was being dispatched`);
  };
  if (boundary.recipeLibraryPath !== undefined)
    return { boundary, admit: async () => {}, superseded, assertOwned };
  const resolved = resolveProjectCommandEnv(worker.projectJson, workerProjectEnvOptions(worker)).set
    .RECIPE_LIBRARY_PATH;
  const binding: LibraryBinding = { recipeLibraryPath: resolved ?? null };
  return {
    boundary: { ...boundary, recipeLibraryPath: binding.recipeLibraryPath },
    admit: () => commitLibraryBinding(run.id, generation, binding, assertLaunchInputs),
    superseded,
    assertOwned,
  };
}
