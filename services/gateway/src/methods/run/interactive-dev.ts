// Interactive dev run resolution handlers (abort, done-no-pr, blocked/failed, review, PR link).
import {
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  type DevInteractiveActionRecord,
  Events,
  failedRunCancelEffects,
  isInteractiveDevRun,
  isTerminalRunStatus,
  leadDrivenState,
  parseGitHubRef,
  type Run,
  type RunInteractiveDevResolveParams,
  type RunInteractiveDevResolveResult,
} from '@farmslot/protocol';

import { getProjectField, loadProjectVars } from '../../core/config.js';
import { bumpRunGeneration, cancelRunEngine } from '../../run-engine/orchestrator.js';
import { getRun, updateRun, updateRunStep } from '../../runs/store.js';
import { resolvePrRef } from '../dispatch/ticket-ref.js';

import { runCreate } from './create.js';
import type { RunEmit } from './create-types.js';
import { runCancel } from './lifecycle-control.js';
import { runReplayStep } from './replay-step.js';

export async function loadProjectCiRepo(project: string): Promise<string | null> {
  try {
    const pv = await loadProjectVars(project);
    return getProjectField(pv.projectJson, 'ci.repo') || null;
  } catch (error) {
    console.warn(`[run] failed to load project vars for ${project}: ${(error as Error).message}`);
    return null;
  }
}

function appendInteractiveDevAction(
  runId: string,
  params: RunInteractiveDevResolveParams,
  fallbackRun?: Run,
): Run['engineState'] {
  const run = getRun(runId) ?? fallbackRun;
  if (!run) throw new Error(`Run not found: ${runId}`);
  const record: DevInteractiveActionRecord = {
    action: params.action,
    source: 'operator',
    timestamp: new Date().toISOString(),
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.prRef ? { prRef: params.prRef } : {}),
  };
  return {
    ...run.engineState,
    interactiveDev: {
      ...run.engineState?.interactiveDev,
      profile:
        run.devInteractiveProfile ??
        run.engineState?.interactiveDev?.profile ??
        DEFAULT_DEV_INTERACTIVE_PROFILE,
      terminalActions: [...(run.engineState?.interactiveDev?.terminalActions ?? []), record],
    },
  };
}

function completeStepAsOperator(
  runId: string,
  stepName: string,
  detail: string,
  outputs: Record<string, unknown>,
): void {
  const run = getRun(runId);
  const step = run?.steps.find((s) => s.name === stepName);
  if (!step || step.status === 'done') return;
  updateRunStep(runId, stepName, {
    status: 'done',
    completedAt: new Date().toISOString(),
    detail,
    outputs,
  });
}

function skipStepAsOperator(runId: string, stepName: string, reason: string): void {
  const run = getRun(runId);
  const step = run?.steps.find((s) => s.name === stepName);
  if (!step || step.status === 'done' || step.status === 'skipped') return;
  updateRunStep(runId, stepName, {
    status: 'skipped',
    completedAt: new Date().toISOString(),
    detail: `Skipped: ${reason}`,
    outputs: { skipped: true, reason, source: 'operator' },
  });
}

async function releaseInteractiveDevSlot(run: Run): Promise<string> {
  if (!run.slotId) return 'none';
  const { releaseCompletedRunSlot } = await import('./lifecycle-control.js');
  return (await releaseCompletedRunSlot(run)).released ? 'released-keep-work' : 'kept-shared-slot';
}

function retainedInteractiveDevContexts(run: Run, slotDisposition: string): Run['agentContexts'] {
  return slotDisposition === 'kept-shared-slot' ||
    run.agentContexts?.some(
      (context) => context.nativeSession || context.nativeSessionHistory?.length,
    )
    ? run.agentContexts
    : [];
}

async function markInteractiveDevDoneWithoutPr(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
  handoff?: 'pr-complete',
): Promise<RunInteractiveDevResolveResult> {
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  const reason = params.reason?.trim() || 'operator marked interactive dev done without PR';
  completeStepAsOperator(run.id, 'monitor', reason, { operatorAction: params.action, reason });
  if (handoff) {
    for (const stepName of ['review', 'human-gate', 'finalize', 'ci-watch']) {
      completeStepAsOperator(run.id, stepName, reason, {
        operatorAction: params.action,
        reason,
        source: 'operator',
        handoff,
      });
    }
  } else {
    for (const stepName of ['review', 'human-gate', 'finalize', 'ci-watch']) {
      skipStepAsOperator(run.id, stepName, 'operator-completed-without-pr');
    }
  }
  const slotDisposition = await releaseInteractiveDevSlot(run);
  const current = getRun(run.id) ?? run;
  const updated = updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    error: undefined,
    metrics: { ...current.metrics, outcome: 'success' },
    agentContexts: retainedInteractiveDevContexts(current, slotDisposition),
    engineState: appendInteractiveDevAction(run.id, params, current),
  });
  completeStepAsOperator(run.id, 'complete', reason, {
    operatorAction: params.action,
    prNumber: getRun(run.id)?.prNumber ?? current.prNumber ?? null,
    source: 'operator',
    slotDisposition,
    handoff: handoff ?? 'none',
  });
  const finalRun = getRun(run.id) ?? updated;
  emit(Events.RUN_UPDATED, { run: finalRun });
  return { ok: true, run: finalRun };
}

export async function resolveInteractiveDevPrRef(
  run: Run,
  prRef: string,
): Promise<{ ref: string; number: number }> {
  const ciRepo = await loadProjectCiRepo(run.project);
  if (!ciRepo) throw new Error('no ci.repo configured');
  const ref = await resolvePrRef(prRef, ciRepo);
  const parsed = parseGitHubRef(ref);
  if (!parsed || !Number.isFinite(parsed.number)) {
    throw new Error(`invalid PR ref: ${prRef}`);
  }
  return { ref, number: parsed.number };
}

async function linkInteractiveDevPrAndStartCiWatch(
  run: Run,
  params: RunInteractiveDevResolveParams & { prRef: string },
  emit: RunEmit,
): Promise<RunInteractiveDevResolveResult> {
  const pr = await resolveInteractiveDevPrRef(run, params.prRef);
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  const { persistRunPrNumber } = await import('../../integrations/pr-linkage.js');
  await persistRunPrNumber(run.id, pr.number);
  updateRun(run.id, {
    devInteractiveProfile: 'reviewed',
    engineState: {
      ...run.engineState,
      interactiveDev: { ...run.engineState?.interactiveDev, profile: 'reviewed' },
    },
  });
  const reason =
    params.reason?.trim() || `Linked PR ${pr.ref}; resuming pipeline to the publication gate`;
  completeStepAsOperator(run.id, 'monitor', reason, {
    operatorAction: params.action,
    reason,
    prNumber: pr.number,
    source: 'operator',
  });
  completeStepAsOperator(run.id, 'review', `Skipped: operator linked PR ${pr.ref}`, {
    skipped: true,
    reason: 'operator-linked-pr-resolution',
    source: 'operator',
    operatorAction: params.action,
  });
  const replay = await runReplayStep(
    { runId: run.id, stepName: 'complete', triggeredBy: 'operator' },
    emit,
  );
  // Recorded once the pipeline runs again, so a failed resume does not read as done.
  const resumed = updateRun(run.id, {
    engineState: appendInteractiveDevAction(run.id, params, getRun(run.id) ?? replay.run),
  });
  return {
    ok: true,
    run: resumed,
    prNumber: pr.number,
    reason: 'pipeline resumed; the publication gate must be approved before CI watch starts',
  };
}

async function handleAbortInteractiveDev(
  run: Run,
  params: RunInteractiveDevResolveParams,
): Promise<RunInteractiveDevResolveResult> {
  updateRun(run.id, { engineState: appendInteractiveDevAction(run.id, params, run) });
  const cancelled = await runCancel({
    runId: run.id,
    reason: params.reason ?? 'Interactive dev aborted by operator',
  });
  const failed = failedRunCancelEffects(cancelled.effects);
  return {
    ok: true,
    run: cancelled.run,
    ...(failed.length
      ? {
          reason: `Aborted, but teardown was incomplete: ${failed
            .map((effect) => `${effect.name} (${effect.detail ?? 'failed'})`)
            .join('; ')}`,
        }
      : {}),
  };
}

async function handleBlockedOrFailedInteractiveDev(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
): Promise<RunInteractiveDevResolveResult> {
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  const isBlocked = params.action === 'blocked';
  const reason =
    params.reason?.trim() ||
    (isBlocked ? 'Interactive dev blocked by operator' : 'Interactive dev failed by operator');
  completeStepAsOperator(run.id, 'monitor', reason, { operatorAction: params.action, reason });
  const slotDisposition = isBlocked ? 'kept' : await releaseInteractiveDevSlot(run);
  const current = getRun(run.id) ?? run;
  const updated = updateRun(run.id, {
    status: isBlocked ? 'blocked' : 'failed',
    completedAt: isBlocked ? undefined : new Date().toISOString(),
    error: reason,
    metrics: { ...current.metrics, outcome: isBlocked ? 'partial' : 'failure' },
    ...(isBlocked
      ? {}
      : { agentContexts: retainedInteractiveDevContexts(current, slotDisposition) }),
    engineState: appendInteractiveDevAction(run.id, params, current),
  });
  emit(Events.RUN_UPDATED, { run: updated });
  return { ok: true, run: updated, reason: slotDisposition };
}

async function handleRunReviewInteractiveDev(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
): Promise<RunInteractiveDevResolveResult> {
  const engineState = appendInteractiveDevAction(run.id, params, run);
  const updated = updateRun(run.id, {
    devInteractiveProfile: 'reviewed',
    engineState: {
      ...engineState,
      interactiveDev: {
        ...engineState?.interactiveDev,
        profile: 'reviewed',
      },
    },
  });
  await runReplayStep({ runId: run.id, stepName: 'review', triggeredBy: 'operator' }, emit);
  return { ok: true, run: getRun(run.id) ?? updated };
}

async function handleDetectPrAndCiWatch(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
): Promise<RunInteractiveDevResolveResult> {
  const ciRepo = await loadProjectCiRepo(run.project);
  if (!ciRepo) return { ok: false, run, reason: 'no ci.repo configured', needsPr: true };
  const { findPRNumber } = await import('../../integrations/pr-linkage.js');
  const prNumber = await findPRNumber(run, ciRepo);
  if (!prNumber) {
    return {
      ok: false,
      run: getRun(run.id) ?? run,
      reason: 'no PR found on branch',
      needsPr: true,
    };
  }
  return linkInteractiveDevPrAndStartCiWatch(
    run,
    { ...params, action: 'link-pr-and-ci-watch', prRef: String(prNumber) },
    emit,
  );
}

async function handleLinkPrAndPrComplete(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
): Promise<RunInteractiveDevResolveResult> {
  if (!params.prRef?.trim()) return { ok: false, run, reason: 'prRef is required', needsPr: true };
  const pr = await resolveInteractiveDevPrRef(run, params.prRef);
  const { persistRunPrNumber } = await import('../../integrations/pr-linkage.js');
  await persistRunPrNumber(run.id, pr.number);
  await markInteractiveDevDoneWithoutPr(
    run,
    { ...params, reason: params.reason ?? `Linked PR ${pr.ref} and chained PR complete` },
    emit,
    'pr-complete',
  );
  const child = await runCreate(
    {
      project: run.project,
      flowType: 'pr-complete',
      ticketOrPr: pr.ref,
      mode: 'interactive',
      runner: run.metrics.runner ?? undefined,
      model: run.metrics.model ?? undefined,
      effort: run.effort,
      safetyTier: run.safetyTier,
      app: run.app,
      branch: run.branch ?? undefined,
      parentRunId: run.id,
      familyId: run.familyId,
      familyRootTicketOrPr: run.familyRootTicketOrPr ?? run.ticketOrPr,
      prNumber: pr.number,
    },
    emit,
  );
  return { ok: true, run: getRun(run.id)!, prNumber: pr.number, chainedRunId: child.run.id };
}

export async function runInteractiveDevResolve(
  params: RunInteractiveDevResolveParams,
  emit: RunEmit,
  { byLeadClose = false } = {},
): Promise<RunInteractiveDevResolveResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  // Its close saves the work first; ending the run beside it would free the slot under the close.
  const lead = leadDrivenState(run);
  if (lead && !lead.close?.closedAt && !byLeadClose && params.action !== 'abort')
    return { ok: false, run, reason: `run is lead-driven; use \`farmslot run close ${run.id}\`` };
  if (!isInteractiveDevRun(run)) {
    return { ok: false, run, reason: 'run is not an interactive dev run' };
  }
  if (isTerminalRunStatus(run.status)) {
    return { ok: false, run, reason: `run already terminal (${run.status})` };
  }
  switch (params.action) {
    case 'abort':
      return handleAbortInteractiveDev(run, params);
    case 'done-no-pr':
      return markInteractiveDevDoneWithoutPr(run, params, emit);
    case 'blocked':
    case 'failed':
      return handleBlockedOrFailedInteractiveDev(run, params, emit);
    case 'run-review':
      return handleRunReviewInteractiveDev(run, params, emit);
    case 'detect-pr-and-ci-watch':
      return handleDetectPrAndCiWatch(run, params, emit);
    case 'link-pr-and-ci-watch':
      if (!params.prRef?.trim())
        return { ok: false, run, reason: 'prRef is required', needsPr: true };
      return linkInteractiveDevPrAndStartCiWatch(run, { ...params, prRef: params.prRef }, emit);
    case 'link-pr-and-pr-complete':
      return handleLinkPrAndPrComplete(run, params, emit);
    default:
      return { ok: false, run, reason: `unsupported action: ${params.action}` };
  }
}
