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
import { stopSlotRecipe } from '../methods/recipe-active-runs.js';
import { runPause } from '../methods/run/lifecycle-control.js';
import { runPauseRefusal } from '../run-lifecycle/step-status.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { interruptRunnerTurn } from '../runners/registry/launch-inspection.js';
import { readRunProgress } from '../runners/run-progress.js';
import { getRun } from '../runs/store.js';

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
 * Stop everything automated on the slot and prove it stopped, or refuse. `run.pause` alone leaves
 * the worker running, so idleness is confirmed from its own structured state. The run stays
 * paused after the person lets go: resuming is an explicit operator action.
 */
export async function quiesceSlot(
  slotId: string,
  io: QuiesceIo,
  timeoutMs = QUIESCE_TIMEOUT_MS,
): Promise<string | undefined> {
  const row = await readSlotRow(slotId);
  const deadline = Date.now() + timeoutMs;
  if (!(await until(deadline, async () => stopSlotRecipe(slotId)))) {
    throw failed(`the recipe on ${slotId} did not stop within ${timeoutMs / 1000} s.`);
  }
  const run = typeof row?.current_run_id === 'string' ? getRun(row.current_run_id) : undefined;
  if (!run) {
    if (row?.agent === 'working') throw failed(`${slotId} has a working agent without a run.`);
    return undefined;
  }
  if (isTerminalRunStatus(run.status) && (await readsIdle(run.id, deadline))) return run.id;
  await pauseEngine(run, io);
  if (await readsIdle(run.id, deadline)) return run.id;
  const interrupts = await Promise.allSettled(
    interruptible(run).map((context) => interruptWorker(run, slotId, context)),
  );
  if (await until(deadline, () => readsIdle(run.id, deadline))) return run.id;
  const reason = interrupts.find((result) => result.status === 'rejected')?.reason;
  throw failed(
    `the worker of run ${run.id.slice(0, 8)} did not confirm it stopped within ${timeoutMs / 1000} s${reason instanceof Error ? ` (${reason.message})` : ''}.`,
  );
}
