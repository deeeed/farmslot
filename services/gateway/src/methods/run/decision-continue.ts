// Post-resolution continuation: wake waiting resolvers, chain CI-watch dispatches, or resume engine.
import {
  Events,
  FRESH_SESSION_REPLAY_ACTION,
  isGateParkInFlightOrFreed,
  MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
  PipelineSteps,
  pipelineStepsForRun,
  type Run,
  type RunDecision,
  type RunResolveDecisionParams,
} from '@farmslot/protocol';

import { resolveCIDecision } from '../../ci-monitor/service.js';
import { loadProjectVars } from '../../core/config.js';
import { buildCIWatchChainedRunParams } from '../../run-engine/ci-watch-chain.js';
import { pendingDecisionForRun } from '../../run-engine/decision-projection.js';
import {
  hasEngineDecisionWaiter,
  resolveEngineDecision,
} from '../../run-engine/engine-decisions.js';
import { isGateDecision, supersedeStaleHumanGateDecisions } from '../../run-engine/gate-policy.js';
import {
  applyChainedRunEngineFlags,
  isRunEngineDriven,
  startRun,
} from '../../run-engine/orchestrator.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import { resolveMonitorDecision } from '../../run-engine/run-monitor.js';
import {
  CANCEL_RUN_ACTION,
  REPLAY_STEP_ACTION,
  WORKER_LEFT_RUNNING_DECISION,
} from '../../run-engine/worker-left-running.js';
import { createRun, getRun, updateRun, updateRunStep } from '../../runs/store.js';
import { withSourcePlanning } from '../../sources/runtime.js';
import { validateTicketRef } from '../dispatch/ticket-ref.js';

import type { RunEmit } from './create-types.js';
import { continueProviderFallbackDecision } from './decision-provider-fallback.js';
import {
  type RunResolveDecisionDependencies,
  unwaitedGateActionBlocker,
} from './decision-types.js';
import { runCancel } from './lifecycle-control.js';
import { runReplayStep } from './replay-step.js';

async function replayWorkerLeftRunningCard(
  afterResolve: Run,
  card: RunDecision,
  cardStep: string,
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
): Promise<void> {
  await (dependencies.replayStep ?? runReplayStep)(
    { runId: params.runId, stepName: cardStep, triggeredBy: 'operator' },
    emit,
  ).catch((err: Error) => {
    console.warn(
      `[run] replay from the card on ${params.runId.slice(0, 8)} was refused: ${err.message}`,
    );
    const reopened = { ...card, resolvedAt: undefined, resolvedAction: undefined };
    const current = getRun(params.runId) ?? afterResolve;
    const run = updateRun(params.runId, {
      error: `Replay step was refused: ${err.message}`,
      decisions: current.decisions.map((d) => (d.id === card.id ? reopened : d)),
    });
    emit(Events.RUN_DECISION_NEW, {
      runId: run.id,
      decision: pendingDecisionForRun(run, reopened),
      slotId: run.slotId,
    });
    emit(Events.RUN_UPDATED, { run });
  });
}

async function tryChainCiWatchDecisionRun(
  afterResolve: Run,
  runningStep: Run['steps'][number] | undefined,
  params: RunResolveDecisionParams,
  emit: RunEmit,
): Promise<boolean> {
  if (
    runningStep?.name !== 'ci-watch' ||
    (params.actionId !== 'dispatch-update-branch' && params.actionId !== 'dispatch-pr-complete') ||
    !afterResolve.slotId
  ) {
    return false;
  }
  // Resolve ci.repo for the chained PR-bound flow. Do NOT swallow a
  // project-config failure: if ciRepo is missing, buildCIWatchChainedRunParams
  // falls back to the parent's MANUAL-*/PROJ-* ref, and createRun below skips
  // runCreate's validateTicketRef — the follow-up would then wedge downstream.
  // Let the load error surface via the outer .catch so the run stays blocked.
  const ciRepo = (await loadProjectVars(afterResolve.project))?.projectJson?.ci?.repo as
    | string
    | undefined;
  const chainSpec = buildCIWatchChainedRunParams(afterResolve, params.actionId, ciRepo);
  if (!chainSpec) return false;

  // createRun bypasses runCreate's entry validation, so guard the chained
  // ref here: a PR-bound flow still carrying an inherited MANUAL-*/PROJ-*
  // ref (unresolved ciRepo) fails hard now instead of at write-task.
  validateTicketRef(chainSpec.createParams.ticketOrPr, chainSpec.flowType);
  console.log(
    `[run] run ${params.runId.slice(0, 8)} — chaining ${chainSpec.flowType} after resolved CI decision`,
  );
  const chainRun = await withSourcePlanning(chainSpec.createParams.project, async () =>
    createRun(chainSpec.createParams),
  );
  applyChainedRunEngineFlags(chainRun.id, chainSpec.engineFlags);
  if (Object.keys(chainSpec.updateFields).length) updateRun(chainRun.id, chainSpec.updateFields);
  updateRunStep(params.runId, runningStep.name, {
    status: 'done',
    completedAt: new Date().toISOString(),
    outputs: {
      ...((runningStep.outputs ?? {}) as Record<string, unknown>),
      result: 'failed',
      dispatchAction: params.actionId,
      chainedRunId: chainRun.id,
    },
  });
  const done = updateRun(params.runId, {
    status: 'done',
    completedAt: new Date().toISOString(),
  });
  emit(Events.RUN_UPDATED, { run: done });
  emit(Events.RUN_UPDATED, { run: getRun(chainRun.id) ?? chainRun });
  startRun(chainRun.id).catch((err) => {
    console.error(
      `[run] chained ${chainSpec.flowType} run failed after decision resolve: ${(err as Error).message}`,
    );
  });
  return true;
}

async function resumeUnblockedEngine(
  afterResolve: Run,
  carriedGate: RunDecision | undefined,
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
): Promise<void> {
  if (afterResolve.engineState?.publishGate?.humanPublicationAdoption) {
    const { assertAdoptedPublicationContinuation } =
      await import('../../run-completion/human-publication.js');
    await assertAdoptedPublicationContinuation(afterResolve);
    if (runSupersededSince(getRun(params.runId), gateGeneration)) return;
  }
  console.log(
    `[run] run ${params.runId.slice(0, 8)} — all decisions resolved but still blocked, resuming engine${carriedGate ? ` to apply ${params.actionId}` : ''}`,
  );
  const runningStep = afterResolve.steps.find((s) => s.status === 'running');
  if (await tryChainCiWatchDecisionRun(afterResolve, runningStep, params, emit)) return;

  // Stale 'running' steps must be re-executed. Substep telemetry lives in
  // step.outputs but does NOT prove the step persisted its side-effects (e.g.
  // run.taskFile). Always reset to pending; startRun clears partial outputs
  // and reruns the case body.
  for (const step of afterResolve.steps.filter((s) => s.status === 'running')) {
    updateRunStep(params.runId, step.name, {
      status: 'pending',
      startedAt: undefined,
      completedAt: undefined,
      durationMs: undefined,
      inputs: undefined,
      outputs: undefined,
      detail: undefined,
    });
  }
  const hasRunningStep = afterResolve.steps.some((s) => s.status === 'running');
  if (!hasRunningStep) {
    const nextStep = pipelineStepsForRun(afterResolve)?.find((stepName) => {
      const step = afterResolve.steps.find((candidate) => candidate.name === stepName);
      return !step || step.status !== 'done';
    });
    if (nextStep) {
      updateRun(params.runId, { status: 'created' });
    } else {
      const done = updateRun(params.runId, { status: 'done' });
      emit(Events.RUN_UPDATED, { run: done });
      return;
    }
  }
  (dependencies.resumeRun ?? startRun)(params.runId).catch((err) => {
    console.error(
      `[run] resume after decision resolve failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
    );
  });
}

function isMonitorAbortAction(card: RunDecision | undefined, actionId: string): boolean {
  return Boolean(card?.type.startsWith('monitor_')) && actionId === 'abort';
}

function shouldCancelAbortedMonitorRun(
  run: Run,
  card: RunDecision | undefined,
  actionId: string,
  dependencies: RunResolveDecisionDependencies,
): boolean {
  return (
    isMonitorAbortAction(card, actionId) &&
    !run.reviewWorkspaceTarget &&
    ['reconciling', 'blocked'].includes(run.status) &&
    run.steps.some((s) => s.name === PipelineSteps.MONITOR && s.status === 'running') &&
    !(dependencies.isRunEngineDriven ?? isRunEngineDriven)(run.id)
  );
}

/**
 * Allows a stranded `reconciling` run whose in-memory monitor loop was lost across
 * a gateway restart to resume once its monitor continuation decision resolves.
 */
function canResumeReconcilingMonitorRun(
  run: Run,
  card: RunDecision | undefined,
  actionId: string,
  dependencies: RunResolveDecisionDependencies,
): boolean {
  return (
    run.status === 'reconciling' &&
    Boolean(card?.type.startsWith('monitor_')) &&
    !isMonitorAbortAction(card, actionId) &&
    actionId !== CANCEL_RUN_ACTION &&
    actionId !== 'cancel' &&
    card?.payload?.kind !== 'output-review' &&
    !run.reviewWorkspaceTarget &&
    run.steps.some((s) => s.name === PipelineSteps.MONITOR && s.status === 'running') &&
    !(dependencies.isRunEngineDriven ?? isRunEngineDriven)(run.id)
  );
}

async function handleDeferredDecisionContinuation(
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
  engineResumed: boolean,
): Promise<void> {
  const afterResolve = getRun(params.runId);
  if (!afterResolve || engineResumed || runSupersededSince(afterResolve, gateGeneration)) return;
  const card = afterResolve.decisions.find((d) => d.id === params.decisionId);
  // Cancelling a run whose agents a step error left running stops them by intent (F328).
  if (params.actionId === CANCEL_RUN_ACTION && card?.type === WORKER_LEFT_RUNNING_DECISION) {
    await (dependencies.cancelRun ?? runCancel)({
      runId: params.runId,
      reason: 'Cancelled by the operator after a step error left its agents running',
    });
    return;
  }
  // Aborting a monitor decision (e.g. interactive handoff, max nudges, runner waiting, timeout)
  // after a gateway restart cancels the run instead of resetting monitor and restarting it.
  if (shouldCancelAbortedMonitorRun(afterResolve, card, params.actionId, dependencies)) {
    await (dependencies.cancelRun ?? runCancel)({
      runId: params.runId,
      reason: 'Aborted by the operator from monitor decision',
    });
    return;
  }
  // Replay on a DISPATCH/REVIEW card adopts a signal the worker wrote since
  // and clears a stale one; a refused replay that already left DISPATCH done
  // continues at MONITOR instead.
  const cardStep = card?.context?.step;
  if (
    params.actionId === REPLAY_STEP_ACTION &&
    card?.type === WORKER_LEFT_RUNNING_DECISION &&
    ((cardStep === PipelineSteps.DISPATCH &&
      afterResolve.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.status !== 'done') ||
      cardStep === PipelineSteps.REVIEW)
  ) {
    await replayWorkerLeftRunningCard(afterResolve, card, cardStep, params, emit, dependencies);
    return;
  }
  const carriedGate = afterResolve.decisions.find(
    (d) => d.id === params.decisionId && isGateDecision(d),
  );
  if (carriedGate) {
    // A review request the gate already took up was applied; there is nothing to carry.
    if (typeof carriedGate.context?.reviewRequestConsumedAt === 'string') return;
    const blocker = unwaitedGateActionBlocker(afterResolve, carriedGate, params.actionId);
    if (blocker) {
      console.error(
        `[run] run ${params.runId.slice(0, 8)} — ${params.actionId} on gate ${params.decisionId} was resolved with no engine waiting, but ${blocker}; nothing applies it`,
      );
      return;
    }
  } else if (
    !['blocked', 'human-gating'].includes(afterResolve.status) &&
    !canResumeReconcilingMonitorRun(afterResolve, card, params.actionId, dependencies)
  ) {
    return;
  }

  // ADR-054 `free-slot`: this timer resumes a run whose engine loop was lost.
  // A gate-parked run is not that — resuming would enter FINALIZE against a
  // slot a successor may already own. Restore or cancel is the only way out.
  if (isGateParkInFlightOrFreed(afterResolve)) {
    console.log(
      `[run] run ${params.runId.slice(0, 8)} — gate-parked, not auto-resuming after decision resolve`,
    );
    return;
  }
  // No engine took this gate action, so the resume below must carry it.
  // Supersede other unwaited gate decisions so they do not keep the run blocked.
  const resolvedGate = afterResolve.decisions.find((d) => d.id === params.decisionId);
  if (
    resolvedGate &&
    isGateDecision(resolvedGate) &&
    supersedeStaleHumanGateDecisions(
      afterResolve.decisions.filter((d) => !hasEngineDecisionWaiter(d.id)),
      new Date().toISOString(),
      params.decisionId,
    ) > 0
  )
    updateRun(params.runId, { decisions: afterResolve.decisions });
  const stillUnresolved = afterResolve.decisions.filter((d) => !d.resolvedAt);
  if (stillUnresolved.length === 0) {
    await resumeUnblockedEngine(
      afterResolve,
      carriedGate,
      params,
      emit,
      dependencies,
      gateGeneration,
    );
  }
}

function triggerFreshSessionReplayFromDecision(
  params: RunResolveDecisionParams,
  card: RunDecision,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
): void {
  const targetRun = getRun(params.runId);
  const useFreshDispatch = Boolean(
    targetRun &&
    (targetRun.transport === 'native' || targetRun.engineState?.flags?.warmSessionReuse),
  );
  void (dependencies.replayStep ?? runReplayStep)(
    {
      runId: params.runId,
      stepName: PipelineSteps.DISPATCH,
      triggeredBy: 'operator',
      ...(useFreshDispatch ? { freshDispatch: true } : {}),
    },
    emit,
  )
    .then(() => resolveMonitorDecision(params.decisionId, params.actionId))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[run] fresh-session replay from context-too-large card on ${params.runId.slice(0, 8)} was refused: ${message}`,
      );
      const current = getRun(params.runId);
      if (!current || runSupersededSince(current, gateGeneration)) return;
      const reopened = { ...card, resolvedAt: undefined, resolvedAction: undefined };
      const run = updateRun(params.runId, {
        error: `Fresh-session replay was refused: ${message}`,
        decisions: current.decisions.map((d) => (d.id === card.id ? reopened : d)),
      });
      emit(Events.RUN_DECISION_NEW, {
        runId: run.id,
        decision: pendingDecisionForRun(run, reopened),
        slotId: run.slotId,
      });
      emit(Events.RUN_UPDATED, { run });
    });
}

/** Shared decision wake/restart route. Call only after the durable resolution commits. */
export function continueResolvedRunDecision(
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
): boolean {
  const card = getRun(params.runId)?.decisions.find((d) => d.id === params.decisionId);
  if (continueProviderFallbackDecision(card, params, emit, dependencies)) return false;
  if (
    params.actionId === FRESH_SESSION_REPLAY_ACTION &&
    card?.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE
  ) {
    triggerFreshSessionReplayFromDecision(params, card, emit, dependencies, gateGeneration);
    return false;
  }
  // Abort Run on a runner_unavailable or context_too_large card ends the run. Waking the
  // monitor's waiter instead would settle the step and start REVIEW on unfinished work (F328).
  if (
    params.actionId === 'abort' &&
    (card?.type === 'monitor_runner_unavailable' ||
      card?.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE)
  ) {
    const reason =
      card.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE
        ? 'Aborted by the operator after provider rejected oversized context (context-too-large)'
        : 'Aborted by the operator after its runner became unavailable';
    void (dependencies.cancelRun ?? runCancel)({
      runId: params.runId,
      reason,
    })
      // The cancel fenced the run, so the monitor's waiter ends without settling its step.
      .then(() => resolveMonitorDecision(params.decisionId, params.actionId))
      .catch((err: unknown) => {
        console.error(
          `[run-engine] abort of run ${params.runId.slice(0, 8)} failed: ${(err as Error).message}`,
        );
      });
    return false;
  }
  // Unblock whichever resolver owns this decision
  resolveMonitorDecision(params.decisionId, params.actionId);
  const engineResumed = resolveEngineDecision(params.decisionId, params.actionId);
  resolveCIDecision(params.decisionId, params.actionId);

  // If the run still waits at its gate after all resolvers fired (engine lost on gateway restart),
  // clean up stale running steps and kick startRun to resume the pipeline.
  // Delay check to let the engine's promise resolver update status first (microtask ordering).
  setTimeout(() => {
    void handleDeferredDecisionContinuation(
      params,
      emit,
      dependencies,
      gateGeneration,
      engineResumed,
    ).catch((err) => {
      console.error(
        `[run] resume after decision resolve failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    });
  }, 0);
  return engineResumed;
}
