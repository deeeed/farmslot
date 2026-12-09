import path from 'node:path';

import {
  type AgentContext,
  isRecord,
  PipelineSteps,
  type Run,
  workspaceReviewRoundAdmissionId,
} from '@farmslot/protocol';

import { upsertAgentContext } from '../agents/contexts.js';
import { loadProjectVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { slotFileExists } from '../core/slot-io.js';
import { admitReviewRound } from '../review/review-round-budget.js';
import {
  launchReviewWorkspaceWorker,
  observeReviewWorkspaceTransport,
} from '../runners/native/review-workspace.js';
import { reviewTmuxOperation, reviewTmuxSession } from '../runners/review-tmux.js';
import { getRun, persistRunNow, updateRun, updateRunStep } from '../runs/store.js';
import { workspaceTerminalOperation } from '../runtime/workspace-terminal.js';

import { readReviewWorkspaceCompletion, reviewWorkspaceProgressLocation } from './task.js';

export type RetainedReviewDispatchOutcome =
  | { kind: 'resumed'; outputs: Record<string, unknown> }
  | { kind: 'cold-relaunch'; commandId: string };

interface MatchingTmuxLaunch {
  startedAt?: string;
  signalAttemptId?: string;
  resumeSessionId?: string;
}

type TmuxInspectionPlan =
  | { kind: 'cold-relaunch' }
  | { kind: 'reconcile-exited-cold'; launch: MatchingTmuxLaunch }
  | { kind: 'continue'; tmuxExists: boolean; matchingResumeLaunch?: MatchingTmuxLaunch };

/** Guidance shown when monitor replay finds no complete saved review on a stopped or cleaned run. */
export function incompleteSavedReviewMessage(run: Run): string {
  const reviewer = run.agentContexts?.find((entry) => entry.id === 'review');
  if (run.reviewWorkspace?.cleanedAt || !reviewer) {
    return 'No complete saved review is available. Repair the retained artifacts and replay monitor, or request a new review.';
  }
  if (reviewer.runnerSessionId?.trim() || reviewer.nativeSession) {
    return 'No complete saved review is available. Repair the retained artifacts and replay monitor, or replay dispatch to continue the original reviewer.';
  }
  return 'No complete saved review is available. Repair the retained artifacts and replay monitor, or replay dispatch to start a fresh reviewer session if no draft review artifacts remain.';
}

/** True when the retained task directory already has review report or result artifacts on disk. */
export async function hasReviewWorkspaceSavedOutput(runId: string): Promise<boolean> {
  const location = await reviewWorkspaceProgressLocation(runId);
  for (const relative of ['artifacts/review.md', 'artifacts/review-result.json']) {
    if (await slotFileExists(location.io, path.posix.join(location.taskDir, relative))) {
      return true;
    }
  }
  return false;
}

async function hasSavedOrInvalidReview(runId: string, check: () => void): Promise<boolean> {
  const savedFiles = await observeReviewWorkspaceTransport(
    () => hasReviewWorkspaceSavedOutput(runId),
    check,
    Date.now() + 300_000,
    'observation',
  );
  check();
  if (savedFiles) return true;
  try {
    const completion = await observeReviewWorkspaceTransport(
      () => readReviewWorkspaceCompletion(runId),
      check,
      Date.now() + 300_000,
      'observation',
    );
    check();
    return Boolean(completion?.result);
  } catch (error) {
    if (error instanceof GatewayMethodError && error.code === 'REVIEW_OUTPUT_INVALID') {
      return true;
    }
    throw error;
  }
}

async function clearStoppedMarkerForColdRelaunch(
  runId: string,
  currentRun: () => Run,
): Promise<void> {
  const current = currentRun();
  if (!current.reviewWorkspace?.executionStoppedAt) return;
  updateRun(runId, {
    reviewWorkspace: { ...current.reviewWorkspace, executionStoppedAt: undefined },
  });
  await persistRunNow(currentRun(), 'clear stopped marker for fresh reviewer launch');
}

async function reconcileExitedColdRelaunch(input: {
  runId: string;
  run: Run;
  context: AgentContext;
  generation: number;
  launch: MatchingTmuxLaunch;
  check: () => void;
  currentRun: () => Run;
}): Promise<RetainedReviewDispatchOutcome> {
  const { runId, run, context, generation, launch, check, currentRun } = input;
  const roundId = workspaceReviewRoundAdmissionId(run, generation);
  await admitReviewRound(runId, roundId);
  check();
  if (getRun(runId)?.engineState?.workspaceReviewDispatchGeneration !== generation) {
    const admitted = currentRun();
    await persistRunNow(
      updateRun(runId, {
        engineState: { ...admitted.engineState, workspaceReviewDispatchGeneration: generation },
      }),
      'reconcile cold relaunch review round',
    );
  }
  check();
  await upsertAgentContext(runId, 'review', {
    id: context.id,
    status: 'launching',
    completedAt: undefined,
    ...(launch.startedAt ? { promptDeliveryStartedAt: launch.startedAt } : {}),
    ...(launch.signalAttemptId ? { signalAttemptId: launch.signalAttemptId } : {}),
  });
  await clearStoppedMarkerForColdRelaunch(runId, currentRun);
  await persistRunNow(currentRun(), 'reconcile completed cold relaunch delivery');
  return {
    kind: 'resumed',
    outputs: { session: reviewTmuxSession(run), slotId: null, transport: 'tmux' },
  };
}

async function planRetainedTmuxReplay(input: {
  runId: string;
  run: Run;
  context: AgentContext;
  commandId: string;
  check: () => void;
}): Promise<TmuxInspectionPlan> {
  const { runId, run, context, commandId, check } = input;
  const inspected = await reviewTmuxOperation(run, 'inspect');
  check();
  const tmuxExists = Boolean(inspected.exists);
  const launch = inspected.launch;
  if (launch?.resumeCommandId === commandId) {
    if (!launch.resumeSessionId) {
      return tmuxExists ? { kind: 'cold-relaunch' } : { kind: 'reconcile-exited-cold', launch };
    }
    if (tmuxExists) return { kind: 'continue', tmuxExists, matchingResumeLaunch: launch };
  }
  if (!tmuxExists && !context.runnerSessionId?.trim()) {
    if (await hasSavedOrInvalidReview(runId, check)) {
      throw new Error(
        'The original reviewer session identity is unavailable; use monitor replay to validate repaired output',
      );
    }
    return { kind: 'cold-relaunch' };
  }
  return { kind: 'continue', tmuxExists };
}

async function deliverRetainedContinuation(input: {
  runId: string;
  run: Run;
  context: AgentContext;
  text: string;
  retainedCommandId: string;
  nativeCommandId?: string;
  tmuxPlan?: Extract<TmuxInspectionPlan, { kind: 'continue' }>;
  check: () => void;
}): Promise<void> {
  const { runId, run, context, text, retainedCommandId, nativeCommandId, tmuxPlan, check } = input;
  check();
  if (run.transport === 'tmux') {
    if (tmuxPlan?.matchingResumeLaunch) {
      await upsertAgentContext(runId, 'review', {
        id: context.id,
        ...(tmuxPlan.matchingResumeLaunch.startedAt
          ? { promptDeliveryStartedAt: tmuxPlan.matchingResumeLaunch.startedAt }
          : {}),
        ...(tmuxPlan.matchingResumeLaunch.signalAttemptId
          ? { signalAttemptId: tmuxPlan.matchingResumeLaunch.signalAttemptId }
          : {}),
      });
    } else if (tmuxPlan?.tmuxExists) {
      await workspaceTerminalOperation(run, 'send', { text, enter: true });
    } else {
      const resumed = await reviewTmuxOperation(run, 'resume', text, retainedCommandId);
      check();
      await upsertAgentContext(runId, 'review', {
        id: context.id,
        promptDeliveryStartedAt: resumed.startedAt,
        ...(resumed.signalAttemptId ? { signalAttemptId: resumed.signalAttemptId } : {}),
      });
    }
    return;
  }
  if (!nativeCommandId) throw new Error('Retained native reviewer binding is unavailable');
  const project = await loadProjectVars(run.project);
  check();
  await launchReviewWorkspaceWorker({
    runId,
    project: project.projectJson,
    domain: run.domain,
    prompt: text,
    resumeCommandId: nativeCommandId,
    deadline: Date.now() + 300_000,
    assertCurrent: check,
  });
}

/**
 * Handle an operator DISPATCH replay on a retained static review workspace.
 * Continues or resumes the original reviewer whenever a live terminal or
 * recorded session identity exists. When a tmux reviewer exited before any
 * `runnerSessionId` was captured and no saved review artifacts exist, falls
 * back to launching a fresh cold reviewer session instead of dead-ending.
 */
export async function executeRetainedReviewDispatch(input: {
  runId: string;
  run: Run;
  generation: number;
  check: () => void;
  currentRun: () => Run;
}): Promise<RetainedReviewDispatchOutcome | null> {
  const { runId, run, generation, check, currentRun } = input;
  const retained = run.steps.find((entry) => entry.name === PipelineSteps.DISPATCH)?.outputs
    ?.retainedReviewResume;
  if (
    !isRecord(retained) ||
    typeof retained.requestedAt !== 'string' ||
    typeof retained.commandId !== 'string'
  ) {
    return null;
  }
  if (!run.reviewWorkspace || run.reviewWorkspace.cleanedAt) {
    throw new Error('The retained source workspace is unavailable for reviewer continuation');
  }
  const context = run.agentContexts?.find((entry) => entry.id === 'review');
  if (!context) throw new Error('The retained review has no original reviewer context');

  let tmuxPlan: Extract<TmuxInspectionPlan, { kind: 'continue' }> | undefined;
  if (run.transport === 'tmux') {
    const plan = await planRetainedTmuxReplay({
      runId,
      run,
      context,
      commandId: retained.commandId,
      check,
    });
    if (plan.kind === 'cold-relaunch') {
      await clearStoppedMarkerForColdRelaunch(runId, currentRun);
      return { kind: 'cold-relaunch', commandId: retained.commandId };
    }
    if (plan.kind === 'reconcile-exited-cold') {
      return reconcileExitedColdRelaunch({
        runId,
        run,
        context,
        generation,
        launch: plan.launch,
        check,
        currentRun,
      });
    }
    tmuxPlan = plan;
  }

  const text = [
    `Operator replay of this retained review, generation ${generation}.`,
    `Continue the original task at ${run.reviewWorkspace.taskPath}; do not start another review.`,
    `Validation failure (data): ${JSON.stringify(retained.reason)}.`,
    run.reviewWorkspace.reviewTask
      ? `Keep the existing findings. Repair the round in ${run.reviewWorkspace.reviewTask.folder} and run its finish command again.`
      : 'Keep the existing findings and attempt identity. Repair the requested output, record findings once in review-result.json issues with the full problem, evidence and concrete ask, and finish through ./mark complete --mark-last.',
  ].join('\n');
  const nativeCommandId = context.nativeSession ? retained.commandId : undefined;
  const monitor = run.steps.find((entry) => entry.name === PipelineSteps.MONITOR);
  updateRunStep(runId, PipelineSteps.MONITOR, {
    outputs: {
      ...monitor?.outputs,
      reviewOutputRepair: {
        requestedAt: retained.requestedAt,
        error: String(retained.reason),
        ...(nativeCommandId ? { commandId: nativeCommandId } : {}),
      },
    },
  });
  await persistRunNow(currentRun(), 'retained reviewer continuation');

  await deliverRetainedContinuation({
    runId,
    run,
    context,
    text,
    retainedCommandId: retained.commandId,
    nativeCommandId,
    tmuxPlan,
    check,
  });
  check();
  await upsertAgentContext(runId, 'review', {
    id: context.id,
    status: 'working',
    completedAt: undefined,
  });
  const current = currentRun();
  if (current.reviewWorkspace?.executionStoppedAt) {
    updateRun(runId, {
      reviewWorkspace: { ...current.reviewWorkspace, executionStoppedAt: undefined },
    });
  }
  return {
    kind: 'resumed',
    outputs: {
      retainedReviewResume: retained,
      resumed: true,
      workspaceId: run.reviewWorkspace.workspaceId,
    },
  };
}
