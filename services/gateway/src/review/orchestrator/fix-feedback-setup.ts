import { type AgentContext, type ReviewIssue, type Run } from '@farmslot/protocol';

import {
  resolveAgentTarget,
  selectAgentContext,
  upsertAgentContext,
} from '../../agents/contexts.js';
import { resolveProjectRuntimeDir } from '../../core/config.js';
import { writeTextFileOnSlot } from '../../methods/dispatch/slot-file-write.js';
import { RUNNER_LAUNCH_READY_TIMEOUT_MS } from '../../runners/launch-command.js';
import { readLaunchAckSignalSnapshot } from '../../runners/prompt-delivery-evidence.js';
import { resolveWorkerDispatchPrompt } from '../../runners/worker-prompt.js';
import { getRun, updateRun } from '../../runs/store.js';
import {
  REVIEW_FIX_CHECKLIST_TARGET,
  slotTaskRelPath,
  syncChecklistTargetForRole,
  taskDirRelPath,
} from '../../tasks/checklist-target.js';
import { watchContext } from '../../tasks/watcher.js';
import { deliverNativeFix, prepareNativeFix } from '../native-fix.js';
import { assertNativeReviewOperationCurrent } from '../native-review-operation.js';
import { readOptionalSlotFile, removeSlotFiles } from '../snapshots.js';
import { expandReviewFixTemplate } from '../templates.js';
import { ensureTmuxTargetReadyForRelaunch } from '../worker-lifecycle.js';

import {
  type FixDeliveryAcceptance,
  REVIEW_DELIVERY_RETRY_WINDOW_MS,
  ReviewFixDeliveryError,
  reviewFixPrompt,
  RunnerOutOfQuotaError,
  type SlotVars,
  windowNameFromTmuxTarget,
} from './types.js';

export interface PreparedFixArtifacts {
  runtimeDir: string;
  fixSignalPath: string;
  fixTaskRel: string;
  fixSignalBaseline: string;
  fixLaunchAckBaseline: Awaited<ReturnType<typeof readLaunchAckSignalSnapshot>>;
  replacementOwner: AgentContext | null | undefined;
  replacementReadySignal: Awaited<ReturnType<typeof readLaunchAckSignalSnapshot>> | null;
}

export interface TmuxFixDeliveryState {
  lastRetainedHoldReason: string | null;
  terminalRetainedHoldReason: string | null;
  runnerOutOfQuota: string | null;
  structuredDeliveryAccepted: boolean;
  runnerReplaced: boolean;
  acceptedTurnToken: string | undefined;
  acceptedDeliveryStartedAt: string | undefined;
  acceptedGeneration: number | undefined;
  promptSendAttempted: boolean;
  deliveryBoundaryRecorded: boolean;
}

export async function prepareReviewFixArtifacts(
  vars: SlotVars,
  run: Run,
  project: string,
  taskDir: string,
  issues: ReviewIssue[],
  fixBaseSha: string | null,
): Promise<PreparedFixArtifacts> {
  const runtimeDir = await resolveProjectRuntimeDir(project);
  const expanded = await expandReviewFixTemplate(vars, taskDir, run, issues);

  // Clear any stale fix-pass signal before sending new feedback.
  const fixSignalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  const priorPrimaryContext = selectAgentContext(run, { role: 'primary' });
  const priorFixContext = run.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.signalFile,
  );
  const replacementOwner = priorFixContext ?? priorPrimaryContext;
  const replacementReadySignal = replacementOwner?.signalFile
    ? await readLaunchAckSignalSnapshot(vars, replacementOwner.signalFile)
    : null;
  assertNativeReviewOperationCurrent();
  await removeSlotFiles(vars, [fixSignalPath]);
  const fixSignalBaseline = await readOptionalSlotFile(vars, fixSignalPath);
  const fixLaunchAckBaseline = await readLaunchAckSignalSnapshot(vars, fixSignalPath);
  assertNativeReviewOperationCurrent();

  // Write the fix task to a file on the slot
  const fixTaskRel = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  await writeTextFileOnSlot(vars, fixTaskRel, expanded);
  // Freshly expanded from the template just above: the one place a review-fix
  // checklist's optional declarations may be (re)frozen.
  await syncChecklistTargetForRole(vars, taskDir, 'review-fix', {
    ciBaseRef: fixBaseSha,
    templateJustWritten: true,
  });
  assertNativeReviewOperationCurrent();

  return {
    runtimeDir,
    fixSignalPath,
    fixTaskRel,
    fixSignalBaseline,
    fixLaunchAckBaseline,
    replacementOwner,
    replacementReadySignal,
  };
}

export async function sendNativeFixFeedback(opts: {
  runId: string;
  project: string;
  taskDir: string;
  fixTaskRel: string;
  fixBaseSha: string | null;
  findingsArtifactScope: string | null | undefined;
  fixSignalBaseline: string;
}): Promise<FixDeliveryAcceptance> {
  const attemptStartedAt = new Date().toISOString();
  const basePrompt = await resolveWorkerDispatchPrompt(opts.project, {
    taskFile: opts.fixTaskRel,
    taskDir: opts.taskDir,
  });
  const context = await prepareNativeFix({
    runId: opts.runId,
    taskFile: opts.fixTaskRel,
    signalFile: taskDirRelPath(opts.taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal),
    attemptStartedAt,
    prompt: reviewFixPrompt(basePrompt, opts.taskDir, opts.fixTaskRel, attemptStartedAt),
    fixBaseSha: opts.fixBaseSha,
    artifactScope: opts.findingsArtifactScope,
  });
  const deadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
  do {
    const delivery = await deliverNativeFix(opts.runId, context.id);
    if (delivery.status === 'delivered')
      return { signalBaseline: opts.fixSignalBaseline, turnToken: delivery.turnToken };
    if (delivery.status === 'relaunch-required') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  // Keep the durable attempt and checklist selected while acceptance is uncertain.
  throw new ReviewFixDeliveryError('Native fix acceptance needs reconciliation');
}

export async function setupTmuxFixContext(opts: {
  vars: SlotVars;
  runId: string;
  run: Run;
  taskDir: string;
  fixTaskRel: string;
  fixBaseSha: string | null;
  findingsArtifactScope: string | null | undefined;
}): Promise<{
  session: string;
  workerTarget: string;
  fixAttemptStartedAt: string;
  fixContext: AgentContext;
}> {
  const { vars, runId, run, taskDir, fixTaskRel, fixBaseSha, findingsArtifactScope } = opts;
  // Mark REVIEW-FIX.md as the active task file for progress tracking
  updateRun(runId, { activeTaskFile: fixTaskRel });
  const primaryTarget = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
  const session = primaryTarget.session;
  const currentRun = getRun(runId);
  const primaryContext = currentRun ? selectAgentContext(currentRun, { role: 'primary' }) : null;
  const roleWindowName = primaryContext?.target?.window ?? null;
  const workerTarget = await ensureTmuxTargetReadyForRelaunch(
    vars,
    session,
    primaryTarget.target,
    roleWindowName,
    run.flowType,
  );
  // Derive the window name from the primary worker's target so resolveAgentTarget
  // can route back to the correct pane if the stored context is used.
  const workerWindow = windowNameFromTmuxTarget(workerTarget);
  const fixAttemptStartedAt = new Date().toISOString();
  const fixContext = await upsertAgentContext(runId, 'review-fix', {
    status: 'working',
    attemptStartedAt: fixAttemptStartedAt,
    reviewFixAttempt: getRun(runId)?.engineState?.reviewFixAttempt,
    artifactScope: findingsArtifactScope,
    signalAttemptId: undefined,
    promptDeliveryStartedAt: undefined,
    promptDeliveredAt: undefined,
    promptAcceptance: undefined,
    deliveryBaselineRef: fixBaseSha ?? undefined,
    taskFile: fixTaskRel,
    signalFile: taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal),
    runner: run.metrics.runner ?? null,
    model: run.metrics.model ?? null,
    target: { session, window: workerWindow, pane: null, target: workerTarget },
  });
  if (!fixContext) throw new ReviewFixDeliveryError('Review fix context changed before delivery');
  await watchContext(vars.slotId, fixContext);
  return { session, workerTarget, fixAttemptStartedAt, fixContext };
}

export function buildUnsentFixDeliveryError(
  session: string,
  fixTaskFile: string,
  state: TmuxFixDeliveryState,
  deliverySeenWindows: string[],
): ReviewFixDeliveryError {
  if (state.runnerOutOfQuota) {
    return new RunnerOutOfQuotaError(
      `Runner out of quota: ${state.runnerOutOfQuota} Fix delivery and the relaunch stopped (${fixTaskFile}).`,
    );
  }
  const seenSummary =
    deliverySeenWindows.length > 0 ? deliverySeenWindows.join('; ') : 'none inspected';
  const retainedSummary = state.lastRetainedHoldReason
    ? ` Retained-session handoff: ${state.lastRetainedHoldReason}.`
    : '';
  const failureSummary = state.terminalRetainedHoldReason
    ? 'review fix task delivery stopped after the retained runner was replaced but did not acknowledge the prompt'
    : `review fix task delivery kept deferring for ${Math.round(REVIEW_DELIVERY_RETRY_WINDOW_MS / 60_000)}min — worker never accepted the prompt`;
  return new ReviewFixDeliveryError(
    `${failureSummary} (${fixTaskFile}).${retainedSummary} Pane re-resolution found no accepting runner pane in session ${session} (windows seen: ${seenSummary}). Escape: replay the review step after restoring runner observability.`,
  );
}
