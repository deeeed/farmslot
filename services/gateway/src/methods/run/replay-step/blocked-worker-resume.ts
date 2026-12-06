import {
  type AgentContext,
  blockedWorkerRecoveryStep,
  Events,
  PipelineSteps as PS,
  primaryRoleForFlow,
  type Run,
  type RunProbeWorkerSignalResult,
  type RuntimeCapabilityStatusResult,
  type WorkerSignal,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';
import { readSlotRow, SLOT_PHASE_RELEASING } from '../../../core/index.js';
import {
  probeWorkerSignalForRun,
  signalMatchesMonitorContext,
} from '../../../run-engine/run-monitor.js';
import { isTerminalTeardownInFlight } from '../../../run-engine/terminal-teardown-registry.js';
import { withRunTransition } from '../../../run-lifecycle/transition-coordinator.js';
import { getRun, updateRunStep } from '../../../runs/store.js';
import { parseStrictIsoMs } from '../../../tasks/worker-signals.js';
import { rebindRunSlot } from '../../fleet.js';

import type { Emit, RunReplayStepHooks } from './types.js';

/** The `blocked` signal a blocked run's monitor stopped on, or null. */
function blockedMonitorSignal(run: Pick<Run, 'status' | 'steps'>): Record<string, unknown> | null {
  const monitor = blockedWorkerRecoveryStep(run);
  const signal = monitor?.outputs?.workerSignal;
  return monitor?.name === PS.MONITOR && signal && typeof signal === 'object'
    ? (signal as Record<string, unknown>)
    : null;
}

function blockedWorkerSignal(
  run: Pick<Run, 'status' | 'steps'>,
  context?: Pick<AgentContext, 'id' | 'role'> | null,
): Record<string, unknown> | null {
  const review = blockedWorkerRecoveryStep(run);
  if (review?.name !== PS.REVIEW) return blockedMonitorSignal(run);
  // A primary completion must never stand in for the held fix's signal.
  return context?.role === 'review-fix' ? { timestamp: review.completedAt } : null;
}

type BlockedWorkerContext = Pick<AgentContext, 'id' | 'role'> &
  Partial<Pick<AgentContext, 'status' | 'signalAttemptId'>>;

function signalNewerThan(signal: WorkerSignal, previousSignal: Record<string, unknown>): boolean {
  const signalAt = parseStrictIsoMs(signal.timestamp);
  const previousAt = parseStrictIsoMs(
    typeof previousSignal.timestamp === 'string' ? previousSignal.timestamp : undefined,
  );
  return signalAt !== null && previousAt !== null && signalAt > previousAt;
}

export function freshBlockedWorkerAttempt(
  run: Pick<Run, 'status' | 'steps'>,
  probe: RunProbeWorkerSignalResult,
  context?: BlockedWorkerContext | null,
  options: Pick<RunReplayStepHooks, 'acceptRunningBlockedAttempt'> = {},
): WorkerSignal | null {
  const previousSignal = blockedWorkerSignal(run, context);
  const signal = probe.signal;
  if (
    !previousSignal ||
    !signal ||
    !signal.attemptId ||
    // A still-blocked fix is recoverable only after its own reopened attempt
    // finishes. A running attempt is first adopted by the context watcher.
    (blockedWorkerRecoveryStep(run)?.name === PS.REVIEW &&
      context?.status === 'blocked' &&
      (signal.status === 'running' || signal.attemptId === context.signalAttemptId)) ||
    // The same attempt counts when it finished: a worker that marked blocked
    // and later completed without `./mark start` (ledger F44). The automatic
    // resume also accepts it running again (TAT-4034).
    (signal.attemptId === previousSignal.attemptId &&
      !['done', 'complete'].includes(signal.status) &&
      !(options.acceptRunningBlockedAttempt && signal.status === 'running')) ||
    !['ready', 'non_terminal'].includes(probe.code) ||
    !['running', 'done', 'complete'].includes(signal.status) ||
    !signalMatchesMonitorContext(signal, context)
  )
    return null;
  return signalNewerThan(signal, previousSignal) ? signal : null;
}

/**
 * The worker of a blocked run working again after the block: a fresh
 * `./mark start` attempt, or the blocked attempt itself marking a later step
 * without one (TAT-4034). A finished worker is left to `run resume`.
 */
export function blockedRunWorkerRunningAgain(
  run: Pick<Run, 'status' | 'steps'>,
  probe: RunProbeWorkerSignalResult,
  context?: BlockedWorkerContext | null,
): WorkerSignal | null {
  const signal = freshBlockedWorkerAttempt(run, probe, context, {
    acceptRunningBlockedAttempt: true,
  });
  return signal?.status === 'running' ? signal : null;
}

/**
 * The agent context whose SIGNAL.json a blocked run's monitor reads: the
 * monitor's own selection, so resume never accepts a signal it won't consume.
 */
export function blockedWorkerContext(run: Run): AgentContext | null {
  return selectAgentContext(run, {
    role:
      blockedWorkerRecoveryStep(run)?.name === PS.REVIEW
        ? 'review-fix'
        : primaryRoleForFlow(run.flowType),
  });
}

export interface BlockedRunResumeCheck {
  /** The existing engine step that consumes this worker role. */
  stepName?: 'monitor' | 'review';
  /** The later signal that lets the run resume monitoring, or null. */
  signal: WorkerSignal | null;
  /** What reading SIGNAL.json returned, for a refusal to name. */
  probe: RunProbeWorkerSignalResult;
}

/**
 * Whether a blocked run can resume monitoring: a later attempt finished, or
 * the blocked attempt itself did. `run resume` replays the monitor on it;
 * `run.probeWorkerSignal` reports it as `resumable` for sweeps.
 */
export async function blockedRunResumableSignal(run: Run): Promise<BlockedRunResumeCheck> {
  const context = blockedWorkerContext(run);
  const probe = await probeWorkerSignalForRun(run.id, run.slotId, context);
  return {
    signal: freshBlockedWorkerAttempt(run, probe, context, {
      acceptRunningBlockedAttempt: blockedWorkerRecoveryStep(run)?.name === PS.REVIEW,
    }),
    probe,
    stepName: blockedWorkerRecoveryStep(run)?.name === PS.REVIEW ? PS.REVIEW : PS.MONITOR,
  };
}

export interface BlockedWorkerContinuedDependencies {
  /** The blocked run's worker signal when it is running again, or null. */
  runningWorkerSignal(run: Run): Promise<WorkerSignal | null>;
  /** Replay the monitor; returns the run as the replay left it. */
  replayWorkerStep(runId: string, stepName: 'monitor' | 'review'): Promise<Run>;
}

export function createDefaultBlockedWorkerContinuedDeps(
  replayWorkerStep: BlockedWorkerContinuedDependencies['replayWorkerStep'],
): BlockedWorkerContinuedDependencies {
  return {
    runningWorkerSignal: async (run) => {
      const context = blockedWorkerContext(run);
      return blockedRunWorkerRunningAgain(
        run,
        await probeWorkerSignalForRun(run.id, run.slotId, context),
        context,
      );
    },
    replayWorkerStep,
  };
}

export function blockedMonitorOwnsSlot(
  slot: Readonly<Record<string, unknown>> | null,
  runId: string,
): boolean {
  return Boolean(
    slot &&
    slot.current_run_id === runId &&
    ['busy', 'held'].includes(String(slot.lifecycle)) &&
    slot.phase !== SLOT_PHASE_RELEASING,
  );
}

/** A blocked run's released slot, re-bound to it (see rebindRunSlot). */
export function rebindReleasedSlot(run: Run): Promise<string | null> {
  return rebindRunSlot(run);
}

export function blockedMonitorProofReady(run: Run, status: RuntimeCapabilityStatusResult): boolean {
  const plan = status.proofPlans[run.id];
  // Blocked before planning, it holds no proof resources that could be stale,
  // whatever the slot's catalog offers.
  if (!plan && !status.leases.some((lease) => lease.owner.runId === run.id)) return true;
  const blockedAt = parseStrictIsoMs(
    run.steps.find((step) => step.name === PS.MONITOR)?.completedAt,
  );
  return (
    !!plan &&
    plan.slotId === run.slotId &&
    plan.ownerRunId === run.id &&
    blockedAt !== null &&
    plan.requirements.every((requirement) =>
      status.leases.some((lease) => {
        const checkedAt = parseStrictIsoMs(lease.health.checkedAt);
        return (
          lease.capabilityId === requirement.capabilityId &&
          lease.owner.runId === run.id &&
          lease.state === 'acquired' &&
          lease.health.state === 'healthy' &&
          checkedAt !== null &&
          checkedAt > blockedAt
        );
      }),
    )
  );
}

/**
 * Resume a blocked run whose worker is working again (implementation backing
 * `resumeBlockedRunWhoseWorkerContinued`).
 */
export async function resumeBlockedRunWithDeps(
  runId: string,
  emit: Emit,
  deps: BlockedWorkerContinuedDependencies,
): Promise<Run | null> {
  const waiting = (): Run | null => {
    const run = getRun(runId);
    return run?.slotId &&
      !run.reviewWorkspaceTarget &&
      !run.engineState?.evalExperiment &&
      // The block's terminal effects end with a slot cleanup that resets a slot
      // its run still owns. A run is published blocked inside that teardown's
      // bracket, so once none is in flight they have all finished and cannot
      // reset the slot under the resumed worker; until then a later signal
      // retries.
      !isTerminalTeardownInFlight(run.slotId) &&
      blockedWorkerSignal(run, blockedWorkerContext(run))
      ? run
      : null;
  };
  if (!waiting()) return null;
  return withRunTransition(runId, async () => {
    const run = waiting();
    const signal = run ? await deps.runningWorkerSignal(run) : null;
    if (!run || !signal?.attemptId || !waiting()) return null;
    const blockedAttemptId = blockedWorkerSignal(run, blockedWorkerContext(run))?.attemptId ?? null;
    const stepName = blockedWorkerRecoveryStep(run)?.name === PS.REVIEW ? PS.REVIEW : PS.MONITOR;
    const id = runId.slice(0, 8);
    // The block's cleanup resets a slot its run owns. The worker running again
    // proves the workspace is still this run's, so a slot left free is re-bound
    // here, as a fleet refresh would; one another run holds is not taken back.
    if (!blockedMonitorOwnsSlot(await readSlotRow(run.slotId!), runId)) {
      const holder = await rebindReleasedSlot(run);
      if (holder) {
        console.warn(
          `[run] blocked run ${id}: worker resumed (attempt ${signal.attemptId}, step ${signal.step ?? '?'}) but slot ${run.slotId} now belongs to ${holder}; staying blocked`,
        );
        return null;
      }
    }
    const slot = await readSlotRow(run.slotId!);
    if (!blockedMonitorOwnsSlot(slot, runId)) {
      console.warn(
        `[run] blocked run ${id}: worker attempt ${signal.attemptId} is running again at step ${signal.step ?? '?'}, but slot ${run.slotId} is not held by this run (owner ${String(slot?.current_run_id ?? 'none')}, ${String(slot?.lifecycle ?? 'missing')}); staying blocked`,
      );
      return null;
    }
    let replayed: Run;
    try {
      replayed = await deps.replayWorkerStep(runId, stepName);
    } catch (error) {
      console.warn(
        `[run] blocked run ${id}: worker attempt ${signal.attemptId} is running again at step ${signal.step ?? '?'}, but the ${stepName} replay was refused: ${(error as Error).message}`,
      );
      return null;
    }
    const dispatch = getRun(runId)?.steps.find((step) => step.name === PS.DISPATCH);
    if (dispatch) {
      const prior = dispatch.outputs?.workerResumedAfterBlocked;
      updateRunStep(runId, PS.DISPATCH, {
        outputs: {
          ...dispatch.outputs,
          workerResumedAfterBlocked: [
            ...(Array.isArray(prior) ? prior : []),
            {
              blockedAttemptId,
              attemptId: signal.attemptId,
              step: signal.step ?? null,
              ...(stepName === PS.REVIEW ? { pipelineStep: stepName, role: 'review-fix' } : {}),
              at: new Date().toISOString(),
            },
          ],
        },
      });
    }
    console.log(
      `[run] blocked run ${id}: worker resumed after blocked at step ${signal.step ?? '?'} (attempt ${blockedAttemptId} -> ${signal.attemptId}); ${stepName} re-attached`,
    );
    const current = getRun(runId) ?? replayed;
    emit(Events.RUN_UPDATED, { run: current });
    return current;
  });
}
