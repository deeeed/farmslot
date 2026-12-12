import { isCompletionPrerequisiteFailure } from '@farmslot/protocol';

import { blindTrialWorkerBoundary } from '../../../evals/blind-git.js';
import {
  bumpRunGeneration,
  cancelRunEngine,
  isRunEngineDriven,
} from '../../../run-engine/orchestrator.js';
import { getRun, inRunWriteTurn } from '../../../runs/store.js';
import { assertReleaseRunGuards } from '../../slot/release.js';

import {
  assertReplayOutsideTerminalCleanup,
  type ReplayPlan,
  type RunReplayStepHooks,
} from './types.js';

interface TakenRun {
  cancelledEngine: boolean;
  ownedGeneration: number;
}

/**
 * Supersede the run's engine, if the run is still as it was planned. A blind trial is taken in its
 * write turn: a pending save of its library binding finishes its check and rename first, and the
 * checks here see its result. Any other run is taken at once, without yielding.
 */
export function takeRunForReplay(
  runId: string,
  plan: ReplayPlan,
  planned: { slotId: string | null; generation: number | undefined },
  hooks: RunReplayStepHooks,
): TakenRun | Promise<TakenRun> {
  const take = (): TakenRun => {
    const current = getRun(runId);
    if (current) assertReplayOutsideTerminalCleanup(current);
    if (
      current?.slotId !== planned.slotId ||
      current?.engineState?.generation !== planned.generation ||
      // The engine still runs here and may have failed COMPLETE/FINALIZE.
      (current && isCompletionPrerequisiteFailure(current) !== plan.retainsCompletionSlot)
    )
      throw new Error('Run changed while reading replay device requirements');
    // The engine ran on through planning and may have reached a publication gate.
    if (plan.priorRelease) assertReleaseRunGuards(plan.priorRelease, runId);

    // Invalidate any in-flight engine loop so it bails instead of overwriting our state.
    const cancelledEngine = (hooks.engineDriven ?? isRunEngineDriven)(runId);
    cancelRunEngine(runId);
    // Capture immediately: sampling generation after later awaits reads a
    // force-complete bump and makes the fence compare equal to itself.
    return { cancelledEngine, ownedGeneration: bumpRunGeneration(runId) };
  };
  return blindTrialWorkerBoundary(getRun(runId)) ? inRunWriteTurn(runId, take) : take();
}
