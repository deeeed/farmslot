import { NATIVE_WORKER_INTERRUPT } from '@farmslot/agent-runtime/native';
import {
  ACTIVE_RUN_STATUSES,
  type AgentContext,
  DeviceControlRefusal,
  isTerminalRunStatus,
  normalizeRunner,
  type Run,
} from '@farmslot/protocol';

import { resolveAgentTarget } from '../agents/contexts.js';
import { resolveNativeContext } from '../agents/native-context.js';
import { loadSlotVars } from '../core/config.js';
import { readSlotRow } from '../core/state.js';
import { activeReruns, stopSlotRecipe } from '../methods/recipe-active-runs.js';
import { runPause } from '../methods/run/lifecycle-control.js';
import { runPauseRefusal } from '../run-lifecycle/step-status.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { interruptRunnerTurn } from '../runners/registry/launch-inspection.js';
import { readRunProgress } from '../runners/run-progress.js';
import { getRun } from '../runs/store.js';

import { leftoverWork } from './leftover-work.js';

/** ADR-081 §4.4 step 2: past this, the person is refused rather than sharing the device. */
export const QUIESCE_TIMEOUT_MS = 5_000;
const POLL_MS = 200;

export type Broadcast = (event: string, payload: unknown) => void;

export interface QuiesceIo {
  broadcast: Broadcast;
  /** The engine of this run was paused; a take-over that fails later resumes it. */
  paused(runId: string): void;
}

const failed = (message: string) => new DeviceControlRefusal('TAKEOVER_QUIESCE_FAILED', message);

/** Working contexts, plus the primary worker whatever its recorded status says. */
function interruptible(run: Run): AgentContext[] {
  return (run.agentContexts ?? []).filter(
    (context) =>
      (context.role ?? 'primary') === 'primary' ||
      ['working', 'launching', 'waiting', 'blocked'].includes(context.status),
  );
}

async function interruptWorker(run: Run, slotId: string, context: AgentContext): Promise<void> {
  const binding = resolveNativeContext(run, context)?.binding;
  if (binding) {
    if (binding.releasedAt || binding.closedAt) return;
    await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_INTERRUPT, {
      sessionId: binding.sessionId,
      executionNodeId: binding.executionNodeId,
      generation: binding.generation,
      leaseId: binding.leaseId,
    });
    return;
  }
  const vars = await loadSlotVars(slotId);
  const { target } = await resolveAgentTarget(slotId, {
    runId: run.id,
    contextId: context.id,
    role: context.role,
  });
  await interruptRunnerTurn(vars, target, normalizeRunner(context.runner ?? run.metrics.runner));
}

/** Stops the engine from prompting the worker again; a run that only waits needs no pause. */
async function pauseEngine(run: Run, io: QuiesceIo): Promise<void> {
  const refusal = runPauseRefusal(run);
  if (!refusal) {
    await runPause({ runId: run.id }, io.broadcast);
    io.paused(run.id);
  } else if (ACTIVE_RUN_STATUSES.includes(run.status)) {
    throw failed(`run ${run.id.slice(0, 8)} ${refusal}.`);
  }
}

async function until(deadline: number, settled: () => Promise<boolean>): Promise<boolean> {
  for (;;) {
    if (await settled()) return true;
    if (Date.now() + POLL_MS >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** A read that hangs must not stretch the bound: past the deadline the worker counts as running. */
function readsIdle(runId: string, deadline: number): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return Promise.resolve(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
  });
  const idle = readRunProgress(run).then((progress) => progress.kind === 'idle');
  return Promise.race([idle, expired]).finally(() => clearTimeout(timer));
}

/**
 * Asks every worker to stop. Nobody waits for the answers: a node that never replies to an
 * interrupt must not stretch the bound either, and only idleness counts. The refusal reads why.
 */
function interruptWorkers(run: Run, slotId: string): { refused?: string } {
  const outcome: { refused?: string } = {};
  for (const context of interruptible(run)) {
    interruptWorker(run, slotId, context).catch((error: unknown) => {
      outcome.refused = error instanceof Error ? error.message : String(error);
    });
  }
  return outcome;
}

/**
 * A command that just got its signal needs a moment. A read that fails proves nothing, so it only
 * counts as the reason when no read found something running.
 */
async function workLeftBehind(slotId: string, deadline: number): Promise<string | null> {
  let running: string | undefined;
  let unread = 'its processes could not be read in time';
  const gone = await until(deadline, async () => {
    try {
      const left = await leftoverWork(slotId, Math.max(1, deadline - Date.now()));
      if (left) running = left;
      return left === null;
    } catch (error) {
      unread = `its processes could not be read: ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  });
  return gone ? null : (running ?? unread);
}

/**
 * Stop everything automated on the slot and prove it stopped, or refuse. `run.pause` alone leaves
 * the worker running, so idleness is confirmed from its own structured state, and then that none
 * of its background commands outlived the turn. The run stays paused after the person lets go:
 * resuming is an explicit operator action.
 */
export async function quiesceSlot(
  slotId: string,
  io: QuiesceIo,
  timeoutMs = QUIESCE_TIMEOUT_MS,
): Promise<string | undefined> {
  const row = await readSlotRow(slotId);
  const deadline = Date.now() + timeoutMs;
  const within = `within ${timeoutMs / 1000} s`;
  if (!(await until(deadline, async () => stopSlotRecipe(slotId)))) {
    throw failed(`the recipe on ${slotId} did not stop ${within}.`);
  }
  const run = typeof row?.current_run_id === 'string' ? getRun(row.current_run_id) : undefined;
  const worker = run ? `the worker of run ${run.id.slice(0, 8)}` : slotId;
  if (run) {
    // A finished run may still have its agent at work; there is only no engine left to pause.
    if (!isTerminalRunStatus(run.status)) await pauseEngine(run, io);
    if (!(await readsIdle(run.id, deadline))) {
      const interrupt = interruptWorkers(run, slotId);
      if (!(await until(deadline, () => readsIdle(run.id, deadline)))) {
        const why = interrupt.refused ? ` (${interrupt.refused})` : '';
        throw failed(`${worker} did not confirm it stopped ${within}${why}.`);
      }
    }
  } else if (row?.agent === 'working') {
    throw failed(`${slotId} has a working agent without a run.`);
  }
  // Also without a run: an earlier one's worker or recipe may have left a command behind.
  const left = await workLeftBehind(slotId, deadline);
  if (left) throw failed(`${worker} is idle, but ${left}.`);
  return run?.id;
}

/** What still works on a slot, or null when nothing does. It looks and stops nothing. */
export async function slotBusyReason(
  slotId: string,
  timeoutMs = QUIESCE_TIMEOUT_MS,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  if (activeReruns.has(slotId)) return 'its recipe is running';
  const row = await readSlotRow(slotId);
  const run = typeof row?.current_run_id === 'string' ? getRun(row.current_run_id) : undefined;
  if (run) {
    const name = `its run ${run.id.slice(0, 8)}`;
    if (ACTIVE_RUN_STATUSES.includes(run.status)) {
      return `${name} is ${run.status}: pause it first`;
    }
    if (!(await readsIdle(run.id, deadline))) return `the worker of ${name} is not idle`;
  } else if (row?.agent === 'working') {
    return 'it has a working agent';
  }
  return workLeftBehind(slotId, deadline);
}

/**
 * Another slot configured on the same device. A person asked for this one's, so the other's work
 * is never stopped for them: it must already be over, and the fence keeps it from starting again.
 */
export async function assertSlotQuiet(slotId: string): Promise<void> {
  const busy = await slotBusyReason(slotId);
  if (busy) throw failed(`${slotId} is configured on the same device, and ${busy}.`);
}
