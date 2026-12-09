import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS,
  Events,
  isRecord,
  parseGitHubRef,
  PipelineSteps,
  type ReviewWorkspaceSubject,
  type Run,
  type WorkerSignal,
  workspaceReviewRoundAdmissionId as workspaceReviewRoundId,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { upsertAgentContext } from '../agents/contexts.js';
import { loadProjectVars } from '../core/config.js';
import { lazyImport } from '../core/lazy-import.js';
import { GatewayMethodError } from '../core/method-error.js';
import { fetchGitHubPR } from '../external/github.js';
import { isNodeTransportUnavailableError } from '../fleet/node-rpc.js';
import { applyInterdiffQualification } from '../review/interdiff.js';
import {
  admitReviewRound,
  recordReviewRoundVerdict,
  settleReviewRoundNoVerdict,
} from '../review/review-round-budget.js';
import { isUncertainReviewerOperation } from '../review/terminal-result.js';
import {
  buildRepeatReviewContext,
  findLatestPriorReviewRun,
  startsFreshReviewChain,
} from '../run-engine/engine-decisions.js';
import { BlockedRunError } from '../run-engine/errors.js';
import { resolveMonitorConfig } from '../run-engine/run-monitor.js';
import { isRunArchiving } from '../run-lifecycle/archive-fence.js';
import {
  cancelReviewWorkspaceWorker,
  launchReviewWorkspaceWorker,
  observeReviewWorkspaceTransport,
  readReviewWorkspaceWorker,
} from '../runners/native/review-workspace.js';
import {
  nativeWorkerInstructionCommandId,
  sendNativeWorkerInstruction,
} from '../runners/native/worker-control.js';
import { getRunnerDefinition } from '../runners/registry.js';
import {
  observeReviewPromptAcceptance,
  observeReviewRunnerState,
  type ReviewRunnerState,
} from '../runners/review-startup.js';
import {
  launchReviewTmux,
  recoverReviewTmuxSession,
  reviewTmuxOperation,
  reviewTmuxStartupState,
} from '../runners/review-tmux.js';
import { RunnerExecutionError } from '../runners/runner-execution-error.js';
import {
  assertRunArchivable,
  getAllRuns,
  getAllRunsWithArchived,
  getRun,
  getRunWithArchived,
  persistRunNow,
  returnReviewWorkspaceTransfer,
  updateRun,
  updateRunStep,
} from '../runs/store.js';
import { captureRunSessionUsage } from '../runtime/agent-session-usage.js';
import { workspaceTerminalOperation } from '../runtime/workspace-terminal.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';
import { runPrincipalOwner, samePrincipalOwner } from '../security/work-originator.js';
import { parseChecklistTiming } from '../tasks/checklist-timing.js';
import { withSubtaskMetrics } from '../tasks/subtask-metrics.js';
import { artifactContractWorkerInstruction } from '../tasks/worker-terminal-contract.js';

import { preflightReviewWorkspaceAccount } from './account-preflight.js';
import { assertReviewWorkspaceAdmitted, inspectReviewWorkspaceTarget } from './admission.js';
import {
  bindWorkspaceReviewResult,
  compatibleWorkspaceReviewer,
  configureWorkspaceContinuity,
  workspaceReviewDispatchEffort,
} from './continuity.js';
import { holdWorkspaceReview, waitingAtReviewGate } from './gate.js';
import { resolveWorkspaceDispatchRound } from './native-continuity.js';
import { createReviewWorkspaceProgressPublisher } from './progress.js';
import { ensureReviewWorkspaceSupport } from './support.js';
import {
  collectReviewWorkspaceSubtaskMetrics,
  materializeReviewWorkspaceTask,
  readReviewWorkspaceCompletion,
  readReviewWorkspaceSignal,
} from './task.js';
import {
  allocateReviewWorkspace,
  cancelReviewWorkspaceAllocation,
  cleanupReviewWorkspace,
} from './workspace.js';

// The retention module reaches this one through the orchestrator (a cycle).
const loadRetention = lazyImport(() => import('./retention.js'));

/** How long a tmux reviewer's runner-state reading stays current in the monitor loop. */
export const REVIEW_RUNNER_STATE_INTERVAL_MS = 10_000;

interface ReviewOutputRepair {
  requestedAt: string;
  error: string;
  commandId?: string;
}

/** Repository-cache contention is a wait, not a failed review or permission to steal a lock. */
async function waitForWorkspaceOperation<T>(
  operation: () => Promise<T>,
  check: () => void,
): Promise<T> {
  const deadline = Date.now() + 300_000;
  for (;;) {
    check();
    try {
      return await operation();
    } catch (error) {
      if (
        !(
          (error instanceof GatewayMethodError &&
            error.code === 'REVIEW_WORKSPACE_OPERATION_PENDING') ||
          isNodeTransportUnavailableError(error)
        ) ||
        Date.now() >= deadline
      )
        throw error;
      await delay(250);
    }
  }
}

function workspaceGenerationOwner(
  runId: string,
  generation: number,
  allowTerminal: boolean,
): Run | null {
  const run = getRun(runId);
  if (
    !run ||
    run.flowType !== 'review-pr' ||
    !run.reviewWorkspaceTarget ||
    Boolean(run.reviewWorkspace?.transferredTo) ||
    run.slotId !== null ||
    (run.engineState?.generation ?? 0) !== generation ||
    (!allowTerminal && ['paused', 'blocked', 'done', 'cancelled', 'failed'].includes(run.status))
  ) {
    return null;
  }
  return run;
}

export function currentWorkspaceRun(runId: string, generation: number, allowTerminal = false): Run {
  const run = workspaceGenerationOwner(runId, generation, allowTerminal);
  if (!run) throw new Error('Review workspace execution no longer owns this run generation');
  return run;
}

/**
 * The same ownership test as {@link currentWorkspaceRun}, as a predicate. Used by
 * observability that must fall silent when its generation is superseded instead
 * of failing the step that replaced it.
 */
export function ownsWorkspaceGeneration(runId: string, generation: number): boolean {
  return workspaceGenerationOwner(runId, generation, false) !== null;
}

/**
 * Persist a settled static review: its typed result and the child-unit roll-up
 * (ADR-060) on `run.metrics.subtasks`.
 *
 * ONE recording path for both worker transports. The tmux and native monitor
 * branches read completion differently — a tmux pane is polled for its signal, a
 * native session for its command receipt — but what they record is identical, and
 * a second copy is how one transport quietly stops recording child metrics.
 *
 * A roll-up that cannot be read must not lose the review's own metrics, which are
 * the run's primary cost record, so it is reported and dropped. Error level, not
 * warn: child durations are then missing from the retrospective for this run and
 * nothing downstream would say why. The same read throws to its caller in
 * `task.progress`, where the operator sees it on the next progress request.
 */
export async function recordWorkspaceReviewCompletion(
  runId: string,
  generation: number,
  reviewResult: NonNullable<Run['reviewResult']>,
  options: {
    /** The reviewer's parent-checklist marks from its SIGNAL, as a slot run's completion keeps. */
    checklistTiming?: WorkerSignal['checklistTiming'];
    collectSubtasks?: typeof collectReviewWorkspaceSubtaskMetrics;
  } = {},
): Promise<Run> {
  const collectSubtasks = options.collectSubtasks ?? collectReviewWorkspaceSubtaskMetrics;
  const timing = parseChecklistTiming(options.checklistTiming);
  let subtasks: Awaited<ReturnType<typeof collectReviewWorkspaceSubtaskMetrics>> = null;
  try {
    subtasks = await collectSubtasks(runId);
  } catch (error) {
    console.error(
      `[review-workspace] subtask metrics unavailable for ${runId.slice(0, 8)}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const current = currentWorkspaceRun(runId, generation);
  await recordReviewRoundVerdict(
    runId,
    monitoredWorkspaceReviewRoundId(current, generation),
    current.agentContexts?.find((context) => context.id === 'review'),
    () => {
      const run = currentWorkspaceRun(runId, generation);
      reviewResult = bindWorkspaceReviewResult(run, reviewResult);
      const endedAt = new Date().toISOString();
      updateRun(runId, {
        reviewResult,
        ...(run.reviewWorkspace && !run.reviewWorkspace.retainedAt
          ? {
              reviewWorkspace: {
                ...run.reviewWorkspace,
                retainedAt: endedAt,
                retainedUntil: new Date(
                  Date.parse(endedAt) +
                    (run.reviewWorkspace.retentionDays ?? DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS) *
                      86400000,
                ).toISOString(),
              },
            }
          : {}),
        // Per-step timing feeds the cost-per-step split of the reviewer's session.
        metrics: withSubtaskMetrics(
          {
            ...run.metrics,
            ...(timing ? { checklistTiming: timing } : {}),
          },
          subtasks,
        ),
      });
    },
  );
  const reviewer = currentWorkspaceRun(runId, generation).agentContexts?.find(
    (context) => context.id === 'review',
  );
  if (reviewer) {
    await upsertAgentContext(runId, 'review', {
      id: reviewer.id,
      status: 'complete',
      completedAt: new Date().toISOString(),
      deliveryBaselineRef: reviewResult.reviewSnapshot?.headSha ?? undefined,
      reviewResultValidatedAt: new Date().toISOString(),
    });
  }
  return currentWorkspaceRun(runId, generation);
}

async function admittedRun(runId: string, generation: number) {
  const run = currentWorkspaceRun(runId, generation);
  if (!run.nativeOwnerPrincipalId || !run.metrics.runner || !run.metrics.model) {
    throw new Error('Workspace review requires a recorded native owner, runner and model');
  }
  const admission = await inspectReviewWorkspaceTarget(
    {
      project: run.project,
      machine: run.reviewWorkspaceTarget!.machine,
      runner: run.metrics.runner,
      model: run.metrics.model,
      effort: run.effort,
      transport: run.transport,
      nativeProfile: run.nativeProfile,
      domain: run.domain,
    },
    run.nativeOwnerPrincipalId,
    runId,
  );
  currentWorkspaceRun(runId, generation);
  assertReviewWorkspaceAdmitted(admission, runId);
  return admission;
}

/** Freeze provider facts once. Later retries never silently move the review to another head. */
async function freezeSubject(
  runId: string,
  generation: number,
  repositoryUrl: string,
): Promise<ReviewWorkspaceSubject> {
  const run = currentWorkspaceRun(runId, generation);
  if (run.reviewWorkspaceSubject) return run.reviewWorkspaceSubject;
  const reference = parseGitHubRef(run.ticketOrPr);
  if (!reference) throw new Error('Workspace review requires a canonical PR reference');
  const pr = await fetchGitHubPR(run.ticketOrPr);
  currentWorkspaceRun(runId, generation);
  if (pr.number !== reference.number)
    throw new Error('PR metadata belongs to another review target');
  if (!/^[a-f0-9]{40}$/i.test(pr.headSha) || !/^[a-f0-9]{40}$/i.test(pr.baseSha)) {
    throw new Error('PR metadata did not contain exact commit identities');
  }
  if (run.prWork && run.prWork.headSha !== pr.headSha) {
    throw new BlockedRunError(
      'PR head changed after admission; refresh the review request',
      'review-head-changed',
    );
  }
  const subject: ReviewWorkspaceSubject = {
    repository: reference.repo,
    repositoryUrl,
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    contributionBaseSha: pr.baseSha,
    branch: pr.branch,
    title: pr.title,
    body: pr.body,
    url: pr.url,
    capturedAt: new Date().toISOString(),
  };
  const owner = runPrincipalOwner(run);
  const allRuns = startsFreshReviewChain(run) ? [] : await getAllRunsWithArchived();
  const prior = findLatestPriorReviewRun(
    run,
    allRuns.filter((candidate) => {
      const candidateOwner = runPrincipalOwner(candidate);
      return owner && candidateOwner && samePrincipalOwner(owner, candidateOwner);
    }),
  );
  const context = prior
    ? buildRepeatReviewContext(
        run,
        prior,
        {
          project: run.project,
          repository: reference.repo,
          prNumber: reference.number,
          headSha: pr.headSha,
          baseRef: pr.baseRef,
        },
        allRuns,
      )
    : undefined;
  currentWorkspaceRun(runId, generation);
  if (!prior && resolveReviewMode({ run }) === 'warm')
    throw new Error('WARM review unavailable: no previous review for this repository/PR');
  if (context && prior) {
    const resumeRequested = resolveReviewMode({ run }) === 'warm';
    if (resumeRequested && compatibleWorkspaceReviewer(run, prior)) {
      // Fill only the missing session identity on the saved prior run; its result stays immutable.
      await recoverReviewTmuxSession(prior, () => {
        currentWorkspaceRun(runId, generation);
      });
    }
    const savedPrior = await getRunWithArchived(prior.id);
    currentWorkspaceRun(runId, generation);
    if (!savedPrior) throw new Error('The prior review was removed during session recovery');
    configureWorkspaceContinuity(run, savedPrior, context, subject, allRuns);
    if (
      (context.mode === 'warm' ||
        (context.session?.fallback &&
          context.session.fallback.reason !== 'retention-expired' &&
          context.session.fallback.reason !== 'session-unavailable')) &&
      context.priorReviewedHeadSha
    )
      subject.baseSha = context.priorReviewedHeadSha;
  }
  await persistRunNow(
    updateRun(runId, {
      reviewWorkspaceSubject: subject,
      branch: pr.branch,
      summary: pr.title,
      ...(context ? { repeatReviewContext: context, reviewMode: context.mode } : {}),
    }),
    'freeze workspace review subject',
  );
  return subject;
}

function reviewWorkspaceNeverLaunched(run: Run): boolean {
  return (
    ['failed', 'cancelled'].includes(run.status) &&
    !run.reviewResult &&
    run.engineState?.workspaceReviewDispatchGeneration === undefined &&
    !(run.agentContexts ?? []).some(
      (context) =>
        context.nativeSession ||
        context.target ||
        context.runnerSessionId ||
        context.promptDeliveryStartedAt,
    )
  );
}

/**
 * A continuation that never launched its reviewer does not keep the workspace it bound:
 * - its live predecessor still names it: the workspace goes back to the predecessor;
 * - its claim never landed or was lost to another continuation: it records the run that holds the
 *   workspace and stops or releases nothing;
 * - its predecessor named it but is archived (or being archived): it owns the checkout and is
 *   retained and released as before.
 * This run is marked before the predecessor, so an interrupted hand-back never releases the checkout
 * and a retry completes it. Returns true when this run no longer owns the workspace.
 */
async function releaseNeverLaunchedContinuation(run: Run): Promise<boolean> {
  const generation = run.engineState?.generation ?? 0;
  const predecessorId = run.reviewWorkspace?.continuedFrom?.runId;
  const handedOn = run.reviewWorkspace?.transferredTo;
  if (
    !predecessorId ||
    run.reviewWorkspace?.cleanedAt ||
    (handedOn && handedOn.runId !== predecessorId) ||
    !reviewWorkspaceNeverLaunched(run)
  )
    return false;
  // Not currentWorkspaceRun: a half-done hand-back already marks this run as not owning it.
  const sameGeneration = () => {
    const latest = getRun(run.id);
    if (!latest?.reviewWorkspace || (latest.engineState?.generation ?? 0) !== generation)
      throw new Error('Review workspace execution no longer owns this run generation');
    return latest;
  };
  const predecessor = await getRunWithArchived(predecessorId);
  const current = sameGeneration();
  const binding = current.reviewWorkspace!;
  if (binding.cleanedAt || !reviewWorkspaceNeverLaunched(current)) return false;
  const mark = async (holder: { runId: string; generation: number } | undefined) => {
    const latest = sameGeneration().reviewWorkspace!;
    const { transferredTo: _previous, executionStoppedAt, ...unclaimed } = latest;
    // Taking ownership back drops the stop a hand-back recorded, unless the run was already
    // retained: teardown then stops and retains it, and retention expires it as before.
    const stoppedAt = holder
      ? (executionStoppedAt ?? new Date().toISOString())
      : latest.retainedAt
        ? executionStoppedAt
        : undefined;
    await persistRunNow(
      updateRun(run.id, {
        reviewWorkspace: {
          ...unclaimed,
          ...(stoppedAt ? { executionStoppedAt: stoppedAt } : {}),
          ...(holder ? { transferredTo: holder } : {}),
        },
        reviewWorkspaceCleanupError: undefined,
      }),
      holder
        ? 'never-launched review continuation does not own its workspace'
        : 'never-launched review continuation owns the workspace its archived predecessor gave it',
    );
  };
  if (!predecessor) {
    // An unreadable predecessor cannot be named as the holder: this run keeps the checkout.
    if (binding.transferredTo) await mark(undefined);
    return false;
  }
  const claim = predecessor.reviewWorkspace?.transferredTo;
  if (claim?.runId !== run.id) {
    // The claim never landed, or another continuation won it: the predecessor or that run holds it.
    const holder = claim ?? {
      runId: predecessorId,
      generation: predecessor.engineState?.generation ?? 0,
    };
    if (binding.transferredTo?.runId !== holder.runId) await mark(holder);
    return true;
  }
  if (!getRun(predecessorId) || isRunArchiving(predecessorId)) {
    if (binding.transferredTo) await mark(undefined);
    return false;
  }
  if (!binding.transferredTo)
    await mark({ runId: predecessorId, generation: predecessor.engineState?.generation ?? 0 });
  try {
    await returnReviewWorkspaceTransfer(predecessorId, run.id);
  } catch (error) {
    // Archived while handing back: this run still owns the checkout.
    if (!getRun(predecessorId) || isRunArchiving(predecessorId)) {
      await mark(undefined);
      return false;
    }
    throw error;
  }
  return true;
}

export async function teardownReviewWorkspace(
  runId: string,
  options: { preserveInvalidOutput?: boolean } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run?.reviewWorkspace) return;
  if (await releaseNeverLaunchedContinuation(run)) return;
  if (
    !run.reviewWorkspace.cleanedAt &&
    !run.reviewWorkspace.continuedFrom &&
    reviewWorkspaceNeverLaunched(run)
  ) {
    const generation = run.engineState?.generation ?? 0;
    const assertCurrent = () => {
      currentWorkspaceRun(runId, generation, true);
    };
    if (run.status === 'cancelled') await cancelReviewWorkspaceAllocation(runId, { assertCurrent });
    await cleanupReviewWorkspace(runId, { assertCurrent });
    const current = currentWorkspaceRun(runId, generation, true);
    if (!current.reviewWorkspace) throw new Error('Review workspace changed during cleanup');
    const closedAt = new Date().toISOString();
    await persistRunNow(
      updateRun(runId, {
        reviewWorkspace: {
          ...current.reviewWorkspace,
          cleanedAt: closedAt,
          executionStoppedAt: closedAt,
        },
        reviewWorkspaceCleanupError: undefined,
      }),
      'release review workspace before reviewer launch',
    );
    return;
  }
  if (options.preserveInvalidOutput && retainsInvalidReviewOutput(run)) return;
  if (run.reviewWorkspace.cleanedAt || run.reviewWorkspace.executionStoppedAt) return;
  const generation = run.engineState?.generation ?? 0;
  const check = () => currentWorkspaceRun(runId, generation, true);
  check();
  if (run.transport === 'tmux') {
    if (run.reviewWorkspace.continuedFrom || run.agentContexts?.some((context) => context.target))
      await reviewTmuxOperation(run, 'stop');
    const reviewer = getRun(runId)?.agentContexts?.find((context) => context.id === 'review');
    if (reviewer && !['complete', 'failed', 'idle'].includes(reviewer.status))
      await upsertAgentContext(runId, 'review', { id: reviewer.id, status: 'idle' });
  } else {
    const reviewer = run.agentContexts?.find((context) => context.id === 'review');
    await cancelReviewWorkspaceWorker(runId);
    if (reviewer?.status === 'complete' && reviewer.reviewResultValidatedAt)
      await upsertAgentContext(runId, 'review', {
        id: reviewer.id,
        status: 'complete',
        completedAt: reviewer.completedAt,
      });
  }
  // Failed/cancelled runs may already have a terminal context before teardown.
  await captureRunSessionUsage(runId);
  check();
  if (run.status === 'cancelled')
    await cancelReviewWorkspaceAllocation(runId, {
      assertCurrent: () => {
        check();
      },
    });
  const current = check();
  const endedAt =
    current.reviewWorkspace?.retainedAt ??
    current.completedAt ??
    current.agentContexts?.find((context) => context.id === 'review')?.completedAt ??
    new Date().toISOString();
  const days = current.reviewWorkspace?.retentionDays ?? DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS;
  await persistRunNow(
    updateRun(runId, {
      reviewWorkspace: {
        ...current.reviewWorkspace!,
        retainedAt: endedAt,
        retainedUntil:
          current.reviewWorkspace?.retainedUntil ??
          new Date(Date.parse(endedAt) + days * 86400000).toISOString(),
        executionStoppedAt: new Date().toISOString(),
      },
      reviewWorkspaceCleanupError: undefined,
    }),
    'review workspace retained after confirmed execution stop',
  );
}

/** Explicit archive releases the source checkout after the existing execution stop. */
export async function cleanupReviewWorkspaceForArchive(runId: string): Promise<void> {
  const found = getRun(runId);
  if (!found?.reviewWorkspace || found.reviewWorkspace.cleanedAt) return;
  assertRunArchivable(found);
  assertNativeRunOwner(found);
  if (!isRunArchiving(runId)) throw new Error('Review history archive no longer owns its request');
  // Runs that failed before the hand-back existed give up their workspace here.
  const run = (await releaseNeverLaunchedContinuation(found)) ? getRun(runId)! : found;
  const workspace = run.reviewWorkspace!;
  if (workspace.transferredTo) {
    assertRunArchivable(run);
    assertNativeRunOwner(run);
    if (!isRunArchiving(runId))
      throw new Error('Review history archive no longer owns its request');
    return;
  }
  const generation = run.engineState?.generation ?? 0;
  const check = () => {
    const current = currentWorkspaceRun(runId, generation, true);
    assertRunArchivable(current);
    assertNativeRunOwner(current);
    if (!isRunArchiving(runId) || current.reviewWorkspace?.workspaceId !== workspace.workspaceId)
      throw new Error('Review checkout cleanup no longer owns its archive request');
    return current;
  };
  check();
  await teardownReviewWorkspace(runId);
  if (check().reviewWorkspace?.cleanedAt) return;
  await cleanupReviewWorkspace(runId, {
    assertCurrent: () => {
      check();
    },
  });
  const current = check();
  await persistRunNow(
    updateRun(runId, {
      reviewWorkspace: { ...current.reviewWorkspace!, cleanedAt: new Date().toISOString() },
      reviewWorkspaceCleanupError: undefined,
    }),
    'review checkout released for archive',
  );
}

/** Invalid output can be repaired in its original task and reviewer session. */
export function retainsInvalidReviewOutput(run: Run): boolean {
  return (
    run.flowType === 'review-pr' &&
    Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt) &&
    ['failed', 'blocked'].includes(run.status) &&
    isRecord(
      run.steps.find((step) => step.name === PipelineSteps.MONITOR)?.outputs
        ?.reviewOutputValidationFailure,
    )
  );
}

function hasHeldReviewWorker(run: Run): boolean {
  return (
    run.agentContexts?.some(
      (context) =>
        context.nativeSession &&
        !context.nativeSession.closedAt &&
        !context.nativeSession.releasedAt,
    ) ?? false
  );
}

function hasUncertainReviewOperation(run: Run): boolean {
  return (
    run.status === 'blocked' &&
    run.steps.some(
      (step) => step.status === 'failed' && Boolean(step.outputs?.nativeWorkerOperationUncertain),
    )
  );
}

/** A startup timeout ends observation, not ownership of the admitted reviewer. */
export function workspaceReviewStartupNeedsRecovery(run: Run): boolean {
  return (
    run.flowType === 'review-pr' &&
    run.transport === 'tmux' &&
    Boolean(run.reviewWorkspaceTarget && run.reviewWorkspace && !run.reviewWorkspace.cleanedAt) &&
    ['reconciling', 'reviewing', 'blocked'].includes(run.status) &&
    !run.decisions.some((decision) => !decision.resolvedAt) &&
    run.steps.some((step) => step.name === PipelineSteps.DISPATCH && step.status === 'done') &&
    run.steps.some(
      (step) =>
        step.name === PipelineSteps.MONITOR &&
        step.status === 'done' &&
        step.detail === 'review-startup-unacknowledged',
    ) &&
    [PipelineSteps.HUMAN_GATE, PipelineSteps.COMPLETE].every(
      (name) => run.steps.find((step) => step.name === name)?.status === 'skipped',
    ) &&
    Boolean(
      run.agentContexts?.some(
        (context) =>
          context.id === 'review' && context.target?.session && context.promptDeliveryStartedAt,
      ),
    )
  );
}

let startupRecoveryInProgress: Promise<void> | undefined;

function canRecoverWorkspaceReviewStartup(run: Run): boolean {
  return (
    workspaceReviewStartupNeedsRecovery(run) &&
    run.autoRecoveryDisabled !== true &&
    !['disabled', 'manual-in-progress'].includes(run.recoveryProposal?.status ?? '')
  );
}

/** Reattach observation to the original attempt, never replay dispatch or send a prompt. */
export function reconcileReviewWorkspaceStartup(
  emit: (event: string, payload: unknown) => void,
  resumeRun: (runId: string) => void,
): Promise<void> {
  if (startupRecoveryInProgress) return startupRecoveryInProgress;
  startupRecoveryInProgress = (async () => {
    for (const observed of getAllRuns()
      .filter(canRecoverWorkspaceReviewStartup)
      .map((run) => structuredClone(run))) {
      const generation = observed.engineState?.generation ?? 0;
      const context = observed.agentContexts!.find((entry) => entry.id === 'review')!;
      const stillCurrent = () => {
        const current = getRun(observed.id);
        const candidate = current?.agentContexts?.find((entry) => entry.id === 'review');
        return (
          current &&
          canRecoverWorkspaceReviewStartup(current) &&
          (current.engineState?.generation ?? 0) === generation &&
          current.reviewWorkspace?.workspaceId === observed.reviewWorkspace?.workspaceId &&
          candidate?.promptDeliveryStartedAt === context.promptDeliveryStartedAt &&
          candidate?.signalAttemptId === context.signalAttemptId &&
          candidate?.target?.session === context.target?.session
        );
      };
      let acknowledged: boolean;
      try {
        const signal = await readReviewWorkspaceSignal(observed.id);
        if (!stillCurrent()) continue;
        acknowledged = Boolean(signal || (await observeReviewPromptAcceptance(observed)));
      } catch (error) {
        // One node can be unavailable while other reviewers finish. Keep this
        // attempt pending, expose its observation failure, and visit the others.
        if (!stillCurrent()) continue;
        const message = `Reviewer startup recovery is waiting: ${error instanceof Error ? error.message : String(error)}`;
        if (getRun(observed.id)?.error !== message) {
          await persistRunNow(
            updateRun(observed.id, { error: message }),
            'reviewer startup observation unavailable',
          );
          emit(Events.RUN_UPDATED, { run: getRun(observed.id) });
        }
        continue;
      }
      if (!acknowledged || !stillCurrent()) continue;
      // Late acceptance reuses the admission; only a recorded verdict can charge it.
      if (!stillCurrent()) continue;
      const current = getRun(observed.id)!;
      await persistRunNow(
        updateRun(current.id, {
          status: 'monitoring',
          error: undefined,
          completedAt: undefined,
          metrics: { ...current.metrics, outcome: undefined },
          steps: current.steps.map((step) =>
            step.name === PipelineSteps.MONITOR ||
            ((step.name === PipelineSteps.HUMAN_GATE || step.name === PipelineSteps.COMPLETE) &&
              step.status === 'skipped')
              ? { ...step, status: 'pending', detail: undefined, completedAt: undefined }
              : step,
          ),
        }),
        'late reviewer startup acknowledged',
      );
      emit(Events.RUN_UPDATED, { run: getRun(current.id) });
      resumeRun(current.id);
    }
  })().finally(() => {
    startupRecoveryInProgress = undefined;
  });
  return startupRecoveryInProgress;
}

let cleanupInProgress: Promise<void> | undefined;

/** Reconcile interrupted terminal cleanup independently of active-run recovery. */
export function reconcileReviewWorkspaceCleanup(
  emit: (event: string, payload: unknown) => void,
): Promise<void> {
  if (cleanupInProgress) return cleanupInProgress;
  cleanupInProgress = (async () => {
    for (const run of getAllRuns()) {
      if (
        !run.reviewWorkspace ||
        (run.reviewWorkspace.executionStoppedAt && !reviewWorkspaceNeverLaunched(run)) ||
        (run.reviewWorkspace.cleanedAt && !hasHeldReviewWorker(run)) ||
        hasUncertainReviewOperation(run) ||
        retainsInvalidReviewOutput(run) ||
        workspaceReviewStartupNeedsRecovery(run) ||
        waitingAtReviewGate(run) ||
        !['done', 'failed', 'cancelled', 'blocked'].includes(run.status)
      )
        continue;
      try {
        await teardownReviewWorkspace(run.id);
        if (getRun(run.id)?.reviewWorkspaceCleanupError) {
          await persistRunNow(
            updateRun(run.id, { reviewWorkspaceCleanupError: undefined }),
            'workspace cleanup recovered',
          );
          emit(Events.RUN_UPDATED, { run: getRun(run.id) });
        }
      } catch (error) {
        // Retain a visible retryable cleanup failure. Never release an uncertain process's capacity.
        const message = error instanceof Error ? error.message : String(error);
        if (getRun(run.id)?.reviewWorkspaceCleanupError !== message) {
          await persistRunNow(
            updateRun(run.id, { reviewWorkspaceCleanupError: message }),
            'workspace cleanup pending',
          );
          emit(Events.RUN_UPDATED, { run: getRun(run.id) });
        }
      }
    }
    const { cleanupExpiredReviewWorkspaces } = await loadRetention();
    await cleanupExpiredReviewWorkspaces();
  })().finally(() => {
    cleanupInProgress = undefined;
  });
  return cleanupInProgress;
}

/**
 * A workspace review attempt's receipt, keyed by the engine generation its
 * DISPATCH ran at. A restart re-enters DISPATCH at the same generation and
 * reuses it; a replay that dispatches again runs at a new generation. Generation
 * 0 keeps the receipt runs admitted before attempts were told apart.
 */

/** The attempt a monitor watches: the one its DISPATCH admitted, even after a monitor-only replay. */
function monitoredWorkspaceReviewRoundId(
  run: Pick<Run, 'id' | 'createdAt' | 'engineState'>,
  generation: number,
): string {
  return workspaceReviewRoundId(
    run,
    run.engineState?.workspaceReviewDispatchGeneration ?? generation,
  );
}

/** Resource-specific step execution under the existing run engine and terminal router. */
export async function executeReviewWorkspaceStep(
  runId: string,
  step: string,
  generation: number,
  emit: (event: string, payload: unknown) => void,
): Promise<{ inputs?: Record<string, unknown>; outputs?: Record<string, unknown> }> {
  const before = getRun(runId);
  const resultBefore = before?.reviewResult;
  // Resolve the attempt now: a replay that supersedes this monitor may dispatch again.
  const roundId = before && monitoredWorkspaceReviewRoundId(before, generation);
  try {
    return await executeOwnedReviewWorkspaceStep(runId, step, generation, emit);
  } catch (error) {
    // A monitor that ends without recording the reviewer's result is a no-verdict
    // end, a cancel or supersession included (ADR-063 Amendment 2). An uncertain
    // native operation may still be running its reviewer, so its round counts.
    const run = getRun(runId);
    if (
      step === PipelineSteps.MONITOR &&
      error instanceof GatewayMethodError &&
      error.code === 'REVIEW_OUTPUT_INVALID'
    ) {
      const current = currentWorkspaceRun(runId, generation);
      const monitor = current.steps.find((entry) => entry.name === PipelineSteps.MONITOR);
      const failedAt = new Date().toISOString();
      updateRunStep(runId, PipelineSteps.MONITOR, {
        outputs: {
          ...monitor?.outputs,
          reviewOutputValidationFailure: { at: failedAt, reason: error.message },
        },
      });
      if (current.reviewWorkspace && !current.reviewWorkspace.retainedAt)
        updateRun(runId, {
          reviewWorkspace: {
            ...current.reviewWorkspace,
            retainedAt: failedAt,
            retainedUntil: new Date(
              Date.parse(failedAt) +
                (current.reviewWorkspace.retentionDays ?? DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS) *
                  86400000,
            ).toISOString(),
          },
        });
      await persistRunNow(currentWorkspaceRun(runId, generation), 'retain invalid review output');
    }
    if (
      run &&
      roundId &&
      step === PipelineSteps.MONITOR &&
      run.reviewResult === resultBefore &&
      !isUncertainReviewerOperation(error)
    )
      await settleReviewRoundNoVerdict(
        runId,
        roundId,
        error instanceof GatewayMethodError && error.code === 'REVIEW_WORKER_STOPPED'
          ? 'review-worker-stopped'
          : error instanceof BlockedRunError
            ? error.detail
            : error instanceof Error
              ? error.message
              : String(error),
      );
    throw error;
  }
}

async function executeOwnedReviewWorkspaceStep(
  runId: string,
  step: string,
  generation: number,
  emit: (event: string, payload: unknown) => void,
): Promise<{ inputs?: Record<string, unknown>; outputs?: Record<string, unknown> }> {
  const check = () => {
    currentWorkspaceRun(runId, generation);
  };
  let run = currentWorkspaceRun(runId, generation);
  switch (step) {
    case PipelineSteps.FIND_SLOT: {
      const admission = await admittedRun(runId, generation);
      const subject = await freezeSubject(runId, generation, admission.project.repoUrl);
      const workspace = await waitForWorkspaceOperation(
        () =>
          allocateReviewWorkspace(runId, admission, {
            ...subject,
            assertCurrent: check,
          }),
        check,
      );
      check();
      return {
        inputs: { machine: admission.pool.machine, headSha: subject.headSha },
        outputs: { workspace, slotId: null },
      };
    }
    case PipelineSteps.WRITE_TASK: {
      if (!run.reviewWorkspaceSubject) throw new Error('Workspace review subject is missing');
      await preflightReviewWorkspaceAccount(run, check);
      await ensureReviewWorkspaceSupport(runId, check);
      check();
      const subject = run.reviewWorkspaceSubject;
      const task = await waitForWorkspaceOperation(
        () => materializeReviewWorkspaceTask(runId, subject),
        check,
      );
      check();
      const qualifiedContext =
        task.interdiff && run.repeatReviewContext
          ? applyInterdiffQualification(run.repeatReviewContext, task.interdiff)
          : undefined;
      await persistRunNow(
        updateRun(runId, {
          taskFile: task.taskFile,
          ...(qualifiedContext
            ? { repeatReviewContext: qualifiedContext, reviewMode: qualifiedContext.mode }
            : {}),
        }),
        'workspace review task path',
      );
      return { outputs: { taskFile: task.taskFile, template: getRun(runId)?.executionTemplate } };
    }
    case PipelineSteps.PREPARE:
      return { outputs: { skipped: true, reason: 'static-review-workspace', appPrepared: false } };
    case PipelineSteps.DISPATCH: {
      if (!run.reviewWorkspaceSubject) throw new Error('Workspace review subject is missing');
      const retained = run.steps.find((entry) => entry.name === PipelineSteps.DISPATCH)?.outputs
        ?.retainedReviewResume;
      if (
        isRecord(retained) &&
        typeof retained.requestedAt === 'string' &&
        typeof retained.commandId === 'string'
      ) {
        if (!run.reviewWorkspace || run.reviewWorkspace.cleanedAt)
          throw new Error('The retained source workspace is unavailable for reviewer continuation');
        const context = run.agentContexts?.find((entry) => entry.id === 'review');
        if (!context) throw new Error('The retained review has no original reviewer context');
        const text = [
          `Operator replay of this retained review, generation ${generation}.`,
          `Continue the original task at ${run.reviewWorkspace.taskPath}; do not start another review.`,
          `Validation failure (data): ${JSON.stringify(retained.reason)}.`,
          run.reviewWorkspace.reviewTask
            ? `Keep the existing findings. Repair the round in ${run.reviewWorkspace.reviewTask.folder} and run its finish command again.`
            : 'Keep the existing findings and attempt identity. Repair the requested output, record findings once in review-result.json issues with the full problem, evidence and concrete ask, and finish through ./mark complete --mark-last.',
        ].join('\n');
        const binding = context.nativeSession;
        const commandId = binding ? retained.commandId : undefined;
        const monitor = run.steps.find((entry) => entry.name === PipelineSteps.MONITOR);
        updateRunStep(runId, PipelineSteps.MONITOR, {
          outputs: {
            ...monitor?.outputs,
            reviewOutputRepair: {
              requestedAt: retained.requestedAt,
              error: String(retained.reason),
              ...(commandId ? { commandId } : {}),
            },
          },
        });
        await persistRunNow(
          currentWorkspaceRun(runId, generation),
          'retained reviewer continuation',
        );
        if (run.transport === 'tmux') {
          const current = await reviewTmuxOperation(run, 'inspect');
          check();
          if (current.exists) await workspaceTerminalOperation(run, 'send', { text, enter: true });
          else {
            if (!context.runnerSessionId)
              throw new Error(
                'The original reviewer session identity is unavailable; use monitor replay to validate repaired output',
              );
            const resumed = await reviewTmuxOperation(run, 'resume', text, retained.commandId);
            await upsertAgentContext(runId, 'review', {
              id: context.id,
              promptDeliveryStartedAt: resumed.startedAt,
              ...(resumed.signalAttemptId ? { signalAttemptId: resumed.signalAttemptId } : {}),
            });
          }
        } else {
          if (!commandId) throw new Error('Retained native reviewer binding is unavailable');
          const project = await loadProjectVars(run.project);
          await launchReviewWorkspaceWorker({
            runId,
            project: project.projectJson,
            domain: run.domain,
            prompt: text,
            resumeCommandId: commandId,
            deadline: Date.now() + 300_000,
            assertCurrent: check,
          });
        }
        check();
        await upsertAgentContext(runId, 'review', {
          id: context.id,
          status: 'working',
          completedAt: undefined,
        });
        const current = currentWorkspaceRun(runId, generation);
        if (current.reviewWorkspace?.executionStoppedAt)
          updateRun(runId, {
            reviewWorkspace: { ...current.reviewWorkspace, executionStoppedAt: undefined },
          });
        return {
          outputs: {
            retainedReviewResume: retained,
            resumed: true,
            workspaceId: run.reviewWorkspace.workspaceId,
          },
        };
      }
      await ensureReviewWorkspaceSupport(runId, check);
      check();
      const subject = run.reviewWorkspaceSubject;
      const task = await waitForWorkspaceOperation(
        () => materializeReviewWorkspaceTask(runId, subject),
        check,
      );
      const project = await loadProjectVars(run.project);
      check();
      const config = resolveMonitorConfig(project.projectJson.monitoring, run.project, 'review-pr');
      const started =
        run.steps.find((entry) => entry.name === PipelineSteps.DISPATCH)?.startedAt ??
        new Date().toISOString();
      const { roundGen, roundId } = resolveWorkspaceDispatchRound(run, generation);
      await admitReviewRound(runId, roundId);
      if (getRun(runId)?.engineState?.workspaceReviewDispatchGeneration !== roundGen) {
        const admitted = currentWorkspaceRun(runId, generation);
        await persistRunNow(
          updateRun(runId, {
            engineState: { ...admitted.engineState, workspaceReviewDispatchGeneration: roundGen },
          }),
          'workspace review round',
        );
      }
      const current = currentWorkspaceRun(runId, generation);
      const effort = workspaceReviewDispatchEffort(current);
      if (effort != null && effort !== current.effort) {
        await persistRunNow(updateRun(runId, { effort }), 'workspace reviewer launch effort');
        check();
      }
      // A failed launch is a no-verdict end. One that may have started its
      // reviewer is reconciled later, so its round still counts.
      const settleFailedLaunch = async (error: unknown): Promise<never> => {
        if (!isUncertainReviewerOperation(error))
          await settleReviewRoundNoVerdict(
            runId,
            roundId,
            error instanceof Error ? error.message : String(error),
          );
        throw error;
      };
      if (run.transport === 'tmux') {
        const started = await launchReviewTmux(
          runId,
          task.prompt,
          () => admittedRun(runId, generation),
          task.compaction,
        ).catch(settleFailedLaunch);
        return { outputs: { ...started, slotId: null, transport: 'tmux' } };
      }
      const snapshot = await launchReviewWorkspaceWorker({
        runId,
        project: project.projectJson,
        domain: run.domain,
        prompt: task.prompt,
        compaction: task.compaction,
        interdiff: task.interdiff,
        deadline: Date.parse(started) + config.totalTimeoutMs,
        assertCurrent: async () => void (await admittedRun(runId, generation)),
      }).catch(settleFailedLaunch);
      return {
        outputs: {
          sessionId: snapshot.session.id,
          generation: snapshot.session.generation,
          slotId: null,
        },
      };
    }
    case PipelineSteps.MONITOR: {
      const readSavedCompletion = () => readReviewWorkspaceCompletion(runId);
      if (
        run.reviewWorkspace?.cleanedAt ||
        run.reviewWorkspace?.executionStoppedAt ||
        run.steps.find((entry) => entry.name === PipelineSteps.MONITOR)?.outputs
          ?.reviewArtifactReplay === true
      ) {
        // Recovery of a completed report needs its frozen task and artifacts,
        // not a checkout, skill installation or a new reviewer process.
        const completion = await observeReviewWorkspaceTransport(
          readSavedCompletion,
          check,
          Date.now() + 300_000,
          'observation',
        );
        check();
        if (!completion?.result || completion.signal.outcome !== 'success')
          throw new BlockedRunError(
            'No complete saved review is available. Repair the retained artifacts and replay monitor, or replay dispatch to continue the original reviewer.',
            'review-incomplete',
          );
        await recordWorkspaceReviewCompletion(runId, generation, completion.result, {
          checklistTiming: completion.signal.checklistTiming,
        });
        emit(Events.RUN_UPDATED, { run: getRun(runId) });
        return {
          outputs: {
            workerSignal: completion.signal,
            headSha: run.reviewWorkspaceSubject?.headSha,
            recovered: true,
          },
        };
      }
      const savedRepair = run.steps.find((entry) => entry.name === PipelineSteps.MONITOR)?.outputs
        ?.reviewOutputRepair;
      let repair: ReviewOutputRepair | undefined;
      if (
        isRecord(savedRepair) &&
        typeof savedRepair.requestedAt === 'string' &&
        typeof savedRepair.error === 'string'
      )
        repair = {
          requestedAt: savedRepair.requestedAt,
          error: savedRepair.error,
          ...(typeof savedRepair.commandId === 'string'
            ? { commandId: savedRepair.commandId }
            : {}),
        };
      const freshAfterRepair = (signal: WorkerSignal | null) =>
        !repair || Boolean(signal && Date.parse(signal.timestamp) > Date.parse(repair.requestedAt));
      const project = await loadProjectVars(run.project);
      const config = resolveMonitorConfig(project.projectJson.monitoring, run.project, 'review-pr');
      const started =
        run.steps.find((entry) => entry.name === PipelineSteps.MONITOR)?.startedAt ??
        new Date().toISOString();
      const deadline = Date.parse(started) + config.totalTimeoutMs;
      // Restart recovery can enter before the owning execution node reconnects.
      // All monitor reads share the journal's retry/fencing rules and deadline.
      const observe = <T>(operation: () => Promise<T>) =>
        observeReviewWorkspaceTransport(operation, check, deadline, 'observation');
      await observe(() => ensureReviewWorkspaceSupport(runId, check));
      check();
      // Live checklist, child-unit (ADR-060) and acceptance-ledger progress for a
      // run that has no slot, and with it the view refresh that keeps the
      // operator-visible mirror current. The publisher throttles its own reads and
      // falls silent once this generation stops owning the run, so the loop
      // exiting is its whole teardown.
      const progress = createReviewWorkspaceProgressPublisher(runId, emit, {
        isCurrent: () => ownsWorkspaceGeneration(runId, generation),
      });
      const readCompletion = async () => {
        try {
          return await observe(readSavedCompletion);
        } catch (error) {
          if (
            !(error instanceof GatewayMethodError) ||
            error.code !== 'REVIEW_OUTPUT_INVALID' ||
            repair
          )
            throw error;
          check();
          const current = currentWorkspaceRun(runId, generation);
          const round = current.reviewWorkspace!.reviewTask;
          const text = round
            ? `In the review skill round ${round.folder}: ${error.message} Correct it, then run its finish command again.`
            : `In the original task directory ${current.reviewWorkspace!.taskPath}: ${artifactContractWorkerInstruction(error.message)}`;
          const binding = current.agentContexts?.find(
            (entry) => entry.id === 'review',
          )?.nativeSession;
          repair = {
            requestedAt: new Date(Date.now()).toISOString(),
            error: error.message,
            ...(binding
              ? {
                  commandId: nativeWorkerInstructionCommandId(
                    runId,
                    binding,
                    'review-output-repair',
                    text,
                  ),
                }
              : {}),
          };
          const monitor = current.steps.find((entry) => entry.name === PipelineSteps.MONITOR);
          updateRunStep(runId, PipelineSteps.MONITOR, {
            outputs: { ...monitor?.outputs, reviewOutputRepair: repair },
          });
          await persistRunNow(
            currentWorkspaceRun(runId, generation),
            'review output correction admission',
          );
          check();
          if (current.transport === 'native') {
            const outcome = await sendNativeWorkerInstruction({
              runId,
              slotId: null,
              role: 'review',
              contextId: 'review',
              key: 'review-output-repair',
              text,
              assertCurrent: check,
            });
            if (outcome !== 'confirmed')
              throw new Error('Review output correction delivery was not confirmed');
          } else {
            await workspaceTerminalOperation(current, 'send', { text, enter: true });
          }
          check();
          emit(Events.RUN_UPDATED, { run: getRun(runId) });
          return null;
        }
      };
      // Runner state only reports a failed or still-starting turn, and each reading costs
      // runner-file reads on the review node. The 1 s loop keeps polling the signal, and
      // rereads runner state when acceptance changes, startup looks blocked, the reading
      // ages out, or the monitor deadline is near (a failure must win over a timeout).
      let runnerState: ReviewRunnerState | null = null;
      let runnerStateKey: string | undefined;
      let runnerStateAt = 0;
      while (Date.now() < deadline) {
        check();
        await progress.publish();
        check();
        if (run.transport === 'tmux') {
          const signal = await observe(() => readReviewWorkspaceSignal(runId));
          check();
          const current = currentWorkspaceRun(runId, generation);
          const context = current.agentContexts?.find((entry) => entry.id === 'review');
          const acceptance = await observe(() => observeReviewPromptAcceptance(current));
          check();
          if (
            resolveReviewMode({ run: current }) === 'warm' &&
            acceptance &&
            acceptance.sessionId !== current.repeatReviewContext?.session?.priorSessionId
          )
            throw new Error('WARM reviewer accepted a different saved session');
          const startup = reviewTmuxStartupState(signal, acceptance, {
            startedAt: context?.promptDeliveryStartedAt ?? started,
            now: Date.now(),
            ...(resolveReviewMode({ run: current }) === 'warm' &&
            getRunnerDefinition(current.metrics.runner).sessionContinuation.terminal
              ? { retainedSessionId: current.repeatReviewContext?.session?.priorSessionId }
              : {}),
          });
          const status = startup === 'acknowledged' ? 'working' : 'launching';
          if (
            context &&
            (context.status !== status ||
              (signal?.attemptId !== undefined && context.signalAttemptId !== signal.attemptId) ||
              (acceptance &&
                (!context.promptAcceptance ||
                  context.promptAcceptance.deliveryStartedAt !== acceptance.deliveryStartedAt ||
                  context.promptAcceptance.sessionId !== acceptance.sessionId ||
                  context.promptAcceptance.runner !== acceptance.runner)))
          ) {
            await upsertAgentContext(
              runId,
              'review',
              { id: 'review' },
              {
                resolvePatch: () => {
                  check();
                  return {
                    id: 'review',
                    status,
                    ...(signal?.attemptId ? { signalAttemptId: signal.attemptId } : {}),
                    ...(acceptance
                      ? {
                          promptAcceptance: acceptance,
                          runnerSessionId: acceptance.sessionId,
                          runnerSessionPath: acceptance.sessionPath,
                          runnerSessionCapturedAt: new Date(acceptance.observedAt).toISOString(),
                        }
                      : {}),
                  };
                },
              },
            );
            await persistRunNow(getRun(runId)!, 'reviewer startup acknowledgment');
            emit(Events.RUN_UPDATED, { run: getRun(runId) });
          }
          if (
            resolveReviewMode({ run: current }) === 'warm' &&
            getRunnerDefinition(current.metrics.runner).sessionContinuation.terminal &&
            startup !== 'acknowledged'
          ) {
            await delay(1000);
            continue;
          }
          const completion = freshAfterRepair(signal) ? await readCompletion() : null;
          check();
          if (completion) {
            if (
              !completion.result ||
              (completion.signal.outcome !== 'success' && completion.signal.status !== 'blocked')
            )
              throw new BlockedRunError(
                completion.signal.reason ?? 'Review did not complete',
                'review-incomplete',
              );
            const partialReason =
              completion.signal.status === 'blocked'
                ? `Review found ${completion.result.lineComments.length} issue(s), but the required comparison evidence was not available. The report and line comments are ready for the publication decision.`
                : undefined;
            if (partialReason) {
              await persistRunNow(
                updateRun(runId, { error: partialReason }),
                'review findings ready',
              );
            }
            await recordWorkspaceReviewCompletion(runId, generation, completion.result, {
              checklistTiming: completion.signal.checklistTiming,
            });
            emit(Events.RUN_UPDATED, { run: getRun(runId) });
            return {
              outputs: {
                workerSignal: completion.signal,
                headSha: run.reviewWorkspaceSubject?.headSha,
                ...(completion.signal.status === 'blocked' ? { partial: true } : {}),
                ...(repair ? { reviewOutputRepair: repair } : {}),
              },
            };
          }
          const stateKey = acceptance
            ? `${acceptance.sessionId}:${acceptance.turnToken ?? ''}:${acceptance.observedAt}`
            : '';
          if (
            stateKey !== runnerStateKey ||
            startup === 'blocked' ||
            Date.now() - runnerStateAt >= REVIEW_RUNNER_STATE_INTERVAL_MS ||
            deadline - Date.now() <= REVIEW_RUNNER_STATE_INTERVAL_MS
          ) {
            runnerState = await observe(() =>
              observeReviewRunnerState(currentWorkspaceRun(runId, generation), acceptance),
            );
            check();
            runnerStateKey = stateKey;
            runnerStateAt = Date.now();
          }
          if (runnerState?.failure) {
            await upsertAgentContext(runId, 'review', { id: 'review', status: 'failed' });
            throw new RunnerExecutionError(runnerState.failure);
          }
          if (startup === 'blocked' && !runnerState?.startupPending)
            throw new BlockedRunError(
              'Reviewer has not acknowledged its task. Check its terminal for a startup prompt, sign-in or usage limit. This run will resume when the original reviewer starts or finishes.',
              'review-startup-unacknowledged',
            );
          const state = await observe(() =>
            reviewTmuxOperation(currentWorkspaceRun(runId, generation), 'inspect'),
          );
          check();
          if (!state.exists)
            throw new GatewayMethodError(
              'REVIEW_WORKER_STOPPED',
              'Reviewer exited before completing its review',
            );
          await delay(1000);
          continue;
        }
        const snapshot = await readReviewWorkspaceWorker(runId, { deadline });
        check();
        run = currentWorkspaceRun(runId, generation);
        const binding = run.agentContexts?.find(
          (context) => context.id === 'review',
        )?.nativeSession;
        const command = snapshot.commands.find(
          (entry) => entry.commandId === (repair?.commandId ?? binding?.commandId),
        );
        const signal = repair ? await observe(() => readReviewWorkspaceSignal(runId)) : null;
        const priorRepair = repair;
        const completion =
          command?.accepted && command.outcome === 'completed' && freshAfterRepair(signal)
            ? await readCompletion()
            : null;
        check();
        if (!priorRepair && repair) continue;
        if (completion && command?.accepted && command.outcome === 'completed') {
          if (
            !completion.result ||
            !['complete', 'done'].includes(completion.signal.status) ||
            completion.signal.outcome !== 'success'
          ) {
            throw new BlockedRunError(
              completion.signal.reason ?? 'Reviewer did not complete the static review',
              'review-incomplete',
            );
          }
          await recordWorkspaceReviewCompletion(runId, generation, completion.result, {
            checklistTiming: completion.signal.checklistTiming,
          });
          emit(Events.RUN_UPDATED, { run: getRun(runId) });
          return {
            outputs: {
              workerSignal: completion.signal,
              headSha: run.reviewWorkspaceSubject?.headSha,
              ...(repair ? { reviewOutputRepair: repair } : {}),
              nativeCommandId: command.commandId,
            },
          };
        }
        if (
          command?.outcome === 'failed' ||
          command?.outcome === 'interrupted' ||
          ['closed', 'failed'].includes(snapshot.session.state)
        ) {
          throw new BlockedRunError(
            'Reviewer stopped before producing a valid result for the frozen head',
            'review-worker-stopped',
          );
        }
        if (command?.outcome === 'completed' && !completion) {
          throw new BlockedRunError(
            'Reviewer finished its turn without a complete review result',
            'review-result-missing',
          );
        }
        await delay(1000);
      }
      throw new BlockedRunError(
        'Static review exceeded the configured monitoring timeout',
        'review-timeout',
      );
    }
    case PipelineSteps.HUMAN_GATE:
      return { outputs: await holdWorkspaceReview(runId) };
    case PipelineSteps.COMPLETE:
      if (!run.reviewResult)
        throw new Error('Cannot complete a workspace review without its result');
      await teardownReviewWorkspace(runId);
      return { outputs: { headSha: run.reviewWorkspaceSubject?.headSha, artifactsRetained: true } };
    default:
      throw new Error(`Unsupported workspace review step: ${step}`);
  }
}
