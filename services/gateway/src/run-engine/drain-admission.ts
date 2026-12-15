// drain-admission.ts: hold a run's disruptive step while a pre-restart drain covers it.
import { Events } from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { admitDisruptiveStep, isDisruptiveStep } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { getRun, updateRunStep } from '../runs/store.js';

const releaseNothing = () => {};

/**
 * The machine a run executes on: its slot's machine, else the retained or requested
 * review-workspace placement of a slotless standalone review.
 */
async function runMachine(runId: string): Promise<string | undefined> {
  const run = getRun(runId);
  if (!run?.slotId) return run?.reviewWorkspace?.machine ?? run?.reviewWorkspaceTarget?.machine;
  try {
    return (await loadSlotVars(run.slotId)).machine;
  } catch (error) {
    // The step reports its own slot failure; only a gateway-wide drain can hold it here.
    console.warn(
      `[run-engine] run ${runId.slice(0, 8)} drain admission: slot ${run.slotId} unloadable (${(error as Error).message})`,
    );
    return undefined;
  }
}

/**
 * Admit one pipeline step. Non-disruptive steps pass straight through. A disruptive step
 * waits out any gateway or node drain, then counts in flight until its release runs.
 * Returns null when the run stopped wanting this step while held (cancel, pause, replay
 * or shutdown); the drive loop's own post-step checks then end that loop.
 */
export async function admitRunStep(
  runId: string,
  step: string,
  generation: number,
  broadcast: (event: string, payload: unknown) => void,
): Promise<(() => void) | null> {
  if (!isDisruptiveStep(step)) return releaseNothing;
  const machine = await runMachine(runId);
  let held = false;
  const release = await admitDisruptiveStep({
    runId,
    step,
    machine,
    onHeld: (reason) => {
      held = true;
      console.log(`[run-engine] run ${runId.slice(0, 8)} step ${step} held: ${reason}`);
      updateRunStep(runId, step, { detail: `Held until drain ends (${reason})` });
      broadcast(Events.RUN_UPDATED, { run: getRun(runId) });
    },
    stillWanted: () => {
      const run = getRun(runId);
      return (
        !isGatewayShuttingDown() &&
        !!run &&
        run.status !== 'cancelled' &&
        run.status !== 'paused' &&
        (run.engineState?.generation ?? 0) === generation
      );
    },
  });
  if (release && held) updateRunStep(runId, step, { detail: undefined });
  return release;
}
