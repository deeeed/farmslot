// drain-admission.ts: hold a run's disruptive step while a pre-restart drain covers it.
import { AsyncLocalStorage } from 'node:async_hooks';

import { Events, PipelineSteps as S } from '@farmslot/protocol';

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

type Broadcast = (event: string, payload: unknown) => void;

interface StepAdmission {
  runId: string;
  step: string;
  generation: number;
  broadcast: Broadcast;
  machine: string | undefined;
  /** The census token this step holds now; a no-op while an operator wait suspended it. */
  release: () => void;
  /** False once the step settled, so work it left running cannot re-admit it. */
  active: boolean;
  suspended: boolean;
}

const stepAdmission = new AsyncLocalStorage<StepAdmission>();

/**
 * Run one pipeline step under drain admission. Non-disruptive steps run straight through. A
 * disruptive step waits out any gateway or node drain, then counts in flight until it settles.
 * Returns `abandoned` when the run stopped wanting this step while held (cancel, pause, replay
 * or shutdown); the drive loop's own post-step checks then end that loop.
 */
export async function withStepDrainAdmission<T>(
  runId: string,
  step: string,
  generation: number,
  broadcast: Broadcast,
  abandoned: T,
  work: () => Promise<T>,
): Promise<T> {
  if (!isDisruptiveStep(step)) return work();
  const machine = await runMachine(runId);
  const release = await admitOnMachine(runId, step, machine, generation, broadcast);
  if (!release) return abandoned;
  const admission: StepAdmission = {
    ...{ runId, step, generation, broadcast, machine, release },
    active: true,
    suspended: false,
  };
  try {
    return await stepAdmission.run(admission, work);
  } finally {
    admission.active = false;
    admission.release();
  }
}

/**
 * Wait for an operator decision outside the drain census: the wait is restart-safe, so the
 * step leaves the census while the card is open and is admitted again before it resumes.
 * Returns `abandoned` when the run stopped wanting the step while re-admission was held.
 */
export async function suspendStepDrainAdmission<T>(
  executor: (resolve: (value: T) => void) => void,
  abandoned: T,
): Promise<T> {
  const admission = stepAdmission.getStore();
  if (!admission?.active || admission.suspended) return new Promise<T>(executor);
  admission.suspended = true;
  admission.release();
  admission.release = releaseNothing;
  try {
    const answer = await new Promise<T>(executor);
    const { runId, step, machine, generation, broadcast } = admission;
    const release = await admitOnMachine(runId, step, machine, generation, broadcast);
    if (!release) return abandoned;
    admission.release = release;
    return answer;
  } finally {
    admission.suspended = false;
  }
}

/**
 * Run a slot takeover FIND_SLOT chose (Kill & dispatch fresh): claiming the busy slot and
 * tearing its worker down is disruptive work on `machine`, so it waits out a drain there and
 * counts in the census until it settles. The operator's answer was awaited before, outside it.
 */
export async function whileDrainAdmits<T>(
  runId: string,
  machine: string | undefined,
  generation: number,
  broadcast: Broadcast,
  work: () => Promise<T>,
): Promise<T> {
  const release = await admitOnMachine(runId, S.FIND_SLOT, machine, generation, broadcast);
  if (!release) throw new Error(`run ${runId.slice(0, 8)} stopped while a drain held its slot`);
  try {
    return await work();
  } finally {
    release();
  }
}

async function admitOnMachine(
  runId: string,
  step: string,
  machine: string | undefined,
  generation: number,
  broadcast: Broadcast,
): Promise<(() => void) | null> {
  let held = false;
  let previousDetail: string | undefined;
  const release = await admitDisruptiveStep({
    runId,
    step,
    machine,
    onHeld: (reason) => {
      held = true;
      previousDetail = getRun(runId)?.steps.find((s) => s.name === step)?.detail;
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
  // The hold notice gives way to whatever the step showed before it.
  if (release && held) updateRunStep(runId, step, { detail: previousDetail });
  return release;
}
