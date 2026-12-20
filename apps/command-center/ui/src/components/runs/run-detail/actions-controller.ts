import {
  type DevInteractiveCompletionAction,
  Methods,
  type Run,
  type RunDecision,
  type RunRereviewLatestHeadResult,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getState } from '../../../state.js';
import { navigateHash } from '../../../utils/url-state.js';
import {
  checkInteractiveHandoffSignal,
  confirmForceComplete,
  confirmRunDecision,
  confirmRunLifecycleAction,
  jumpToSuccessorWhenAvailable,
  rescueRunLinkage,
  resolveBranchNudgePick,
  resolveInteractiveDevAction,
  resolveSlotPick,
  resumeStoppedNativeWorker,
  type RunLifecycleAction,
} from '../run-detail-actions.js';
import { buildRunDiagnosisPrompt } from '../run-detail-model.js';
import {
  canResolveWithPostureChoice,
  postureChoiceForResolve,
} from '../run-detail-posture-gate-renderers.js';
import { runInventoryHashFromDetail } from '../run-detail-url-state.js';

import { closeOutput } from './evidence-review-controller.js';
import {
  adoptResolvedPostureTransition,
  postureGateStateForRender,
  postureTransitionObservation,
} from './posture-controller.js';
import type { RunDetailHost } from './types.js';

function confirmTimerContext(host: RunDetailHost) {
  return {
    actionsBlocked: () => host._actionsBlocked(),
    pendingConfirm: () => host._pendingConfirm,
    setPendingConfirm: (pending: string | null) => {
      host._pendingConfirm = pending;
    },
    confirmTimer: () => host._confirmTimer,
    setConfirmTimer: (timer: ReturnType<typeof setTimeout> | undefined) => {
      host._confirmTimer = timer;
    },
  };
}

function slotDecisionContext(host: RunDetailHost) {
  return {
    actionsBlocked: () => host._actionsBlocked(),
    selectedSlotId: () => host._selectedSlotId,
    resetBranch: () => host._resetBranch,
    setSelectedSlotId: (slotId: string | null) => {
      host._selectedSlotId = slotId;
    },
    setResetBranch: (resetBranch: boolean) => {
      host._resetBranch = resetBranch;
    },
    setBranchNudgeShowPicker: (show: boolean) => {
      host._branchNudgeShowPicker = show;
    },
  };
}

export async function rereviewLatestHead(host: RunDetailHost, run: Run): Promise<void> {
  if (host._actionsBlocked() || host._rereviewInFlight) return;
  host._rereviewInFlight = true;
  const current = host._captureView(run.id);
  try {
    const result = await gateway.request<RunRereviewLatestHeadResult>(
      Methods.RUN_REREVIEW_LATEST_HEAD,
      { runId: run.id },
      30_000,
    );
    if (!current()) return;
    if (result.mode === 'warm-handoff' && result.runId) {
      // The follow-up went to the retained reviewer session; watch it there.
      navigateHash(`sessions?kind=run&run=${result.runId}`);
      return;
    }
    const pr = result.submission?.request.pr;
    if (!pr) throw new Error('The gateway did not return a review round to follow');
    const params = new URLSearchParams({
      prSection: 'reviews',
      prScope: 'all',
      prPane: 'review',
      pr: String(pr.number),
      repo: pr.repo,
      view: 'detail',
    });
    // The round lives in the review queue; follow it there.
    navigateHash(`prs?${params.toString()}`);
  } catch (err) {
    if (!current()) return;
    alert(`Re-review failed: ${(err as Error).message}`);
  } finally {
    if (current()) host._rereviewInFlight = false;
  }
}

export function requestCopilotRunDiagnosis(host: RunDetailHost, run: Run): void {
  host.dispatchEvent(
    new CustomEvent('copilot-prompt-request', {
      detail: {
        prompt: buildRunDiagnosisPrompt(run),
        intent: 'diagnostic-readonly',
        runId: run.id,
        sourceSurface: 'run-detail',
        contextOverride: {
          selectedRunId: run.id,
          surfaceId: 'run-detail',
          affordances: ['failed-run-diagnosis', 'recovery-proposal'],
        },
      },
      bubbles: true,
      composed: true,
    }),
  );
}

export async function retryReviewPublication(host: RunDetailHost, run: Run): Promise<void> {
  if (host._publicationActions[run.id]?.busy || host._actionsBlocked()) return;
  const current = host._captureView(run.id);
  host._publicationActions = { ...host._publicationActions, [run.id]: { busy: true } };
  try {
    await gateway.request(Methods.PR_REVIEW_PUBLISH, { runId: run.id }, 60_000);
    if (!current()) return;
    host._publicationActions = { ...host._publicationActions, [run.id]: { busy: false } };
  } catch (error) {
    if (!current()) return;
    host._publicationActions = {
      ...host._publicationActions,
      [run.id]: { busy: false, error: error instanceof Error ? error.message : String(error) },
    };
  }
}

export async function setRunTags(host: RunDetailHost, run: Run, tags: string[]): Promise<void> {
  host._assertRunReady(run.id);
  await gateway.request(Methods.RUN_TAGS_SET, { runId: run.id, tags });
}

export async function setRunLinkedTickets(
  host: RunDetailHost,
  run: Run,
  linkedTicketRefs: string[],
): Promise<void> {
  host._assertRunReady(run.id);
  await gateway.request(Methods.RUN_LINKED_TICKETS_SET, { runId: run.id, linkedTicketRefs });
}

export async function rescueLinkage(host: RunDetailHost, runId: string): Promise<void> {
  await rescueRunLinkage(runId, {
    actionsBlocked: () => host._actionsBlocked(),
    rescueInProgress: () => host._rescueInProgress,
    setRescueInProgress: (inProgress) => {
      host._rescueInProgress = inProgress;
    },
  });
}

export async function resolveInteractiveDev(
  host: RunDetailHost,
  run: Run,
  action: DevInteractiveCompletionAction,
): Promise<void> {
  await resolveInteractiveDevAction(run, action, {
    actionsBlocked: () => host._actionsBlocked(),
    busyAction: () => host._interactiveDevActionInProgress,
    setBusyAction: (busyAction) => {
      host._interactiveDevActionInProgress = busyAction as DevInteractiveCompletionAction | null;
    },
  });
}

export function confirmLifecycleActionForHost(
  host: RunDetailHost,
  run: Run,
  action: RunLifecycleAction,
): void {
  void confirmRunLifecycleAction(run, action, {
    ...confirmTimerContext(host),
    navigateToRuns: () => {
      navigateHash(runInventoryHashFromDetail());
    },
  }).catch((err) => alert(`Run ${action} failed: ${(err as Error).message}`));
}

export function confirmForceCompleteForHost(host: RunDetailHost, run: Run): void {
  confirmForceComplete(run, confirmTimerContext(host));
}

export function jumpToSuccessorForHost(host: RunDetailHost, originRunId: string): void {
  jumpToSuccessorWhenAvailable(originRunId, {
    jumpTimer: () => host._jumpTimer,
    setJumpTimer: (timer) => {
      host._jumpTimer = timer;
    },
    isConnected: () => host.isConnected,
    allRuns: () => getState().runs ?? [],
    navigateToRun: (runId) => {
      navigateHash(`run/${runId}`);
    },
  });
}

export function confirmResolveDecision(
  host: RunDetailHost,
  runId: string,
  decision: RunDecision,
  actionId: string,
  reason?: string,
): void {
  // A choice the Gateway already refused in preview must not be sent: the
  // decision would be consumed and the refusal repeated with nothing to undo.
  const outputReview = decision.payload?.kind === 'output-review';
  if (outputReview && actionId === 'close-run') {
    if (host.run?.id === runId) void closeOutput(host, host.run, decision);
    return;
  }
  const postureState = postureGateStateForRender(host);
  if (!outputReview && !canResolveWithPostureChoice(postureState)) return;
  // Snapshot once: the request and the baseline must agree on what was sent.
  const forwardedChoice = outputReview ? null : (postureChoiceForResolve(postureState) ?? null);
  const observation = postureTransitionObservation(host, forwardedChoice);
  confirmRunDecision(runId, decision, actionId, {
    ...confirmTimerContext(host),
    ...(reason ? { reason } : {}),
    jumpToSuccessorWhenAvailable: (originRunId) => jumpToSuccessorForHost(host, originRunId),
    // Only ever forwarded where the Gateway would honour it; a hidden panel
    // must not send a choice the operator cannot see or clear.
    resourcePosture: () => forwardedChoice,
    triageAssessmentId: () =>
      host._triageDecisionLink?.runId === runId &&
      host._triageDecisionLink.decisionId === decision.id
        ? host._triageDecisionLink.assessmentId
        : undefined,
    onDecisionAttempt: () => {
      if (host.runId === runId) host._decisionResolveError = null;
    },
    onDecisionError: (error) => {
      if (host.runId !== runId) return;
      const selectedAdvice =
        host._triageDecisionLink?.runId === runId &&
        host._triageDecisionLink.decisionId === decision.id;
      if (selectedAdvice) host._triageDecisionLink = null;
      host._decisionResolveError = {
        runId,
        decisionId: decision.id,
        message: `Decision was not saved: ${error.message} Review the error, then choose an action again.${selectedAdvice ? ' Advice selection was cleared.' : ''}`,
      };
    },
    onDecisionResolved: (run) => {
      // A response that lands after navigation must not clear another run's choice.
      if (host.runId !== run.id) return;
      if (
        host._triageDecisionLink?.decisionId === decision.id &&
        run.decisions.some((item) => item.id === decision.id && item.resolvedAt)
      ) {
        host._triageDecisionLink = null;
      }
      // Output acknowledgement has no resource transition to wait for.
      if (!outputReview) adoptResolvedPostureTransition(host, run, observation);
    },
  });
}

export async function checkInteractiveHandoffSignalForHost(
  host: RunDetailHost,
  runId: string,
  decision: RunDecision,
  resumeWorker = false,
): Promise<void> {
  const current = host._captureView(runId);
  // A refused posture choice blocks the resume for the same reason it blocks
  // any other resolution: the decision would be consumed by a refusal.
  const postureState = postureGateStateForRender(host);
  if (!canResolveWithPostureChoice(postureState)) return;
  // Snapshot once: the request and the baseline must agree on what was sent.
  const forwardedChoice = postureChoiceForResolve(postureState) ?? null;
  const observation = postureTransitionObservation(host, forwardedChoice);
  await (resumeWorker ? resumeStoppedNativeWorker : checkInteractiveHandoffSignal)(
    runId,
    decision,
    {
      actionsBlocked: () => !current() || host._actionsBlocked(),
      busy: () => host._handoffSignalCheckBusy,
      setBusy: (busy) => {
        if (current()) host._handoffSignalCheckBusy = busy;
      },
      setError: (error) => {
        if (current()) host._handoffSignalCheckError = error;
      },
      // Only ever forwarded where the Gateway would honour it; a hidden panel
      // must not send a choice the operator cannot see or clear.
      resourcePosture: () => forwardedChoice,
      onDecisionResolved: (run) => {
        if (!current() || host.runId !== run.id) return;
        adoptResolvedPostureTransition(host, run, observation);
      },
    },
  );
}

export function resolveBranchNudgePickForHost(
  host: RunDetailHost,
  runId: string,
  decisionId: string,
): void {
  resolveBranchNudgePick(runId, decisionId, slotDecisionContext(host));
}

export function resolveSlotPickForHost(
  host: RunDetailHost,
  runId: string,
  decisionId: string,
): void {
  resolveSlotPick(runId, decisionId, slotDecisionContext(host));
}

export async function onReplayStepForHost(
  host: RunDetailHost,
  stepName: string,
  skipPrepare?: boolean,
  prepareProfile?: string,
  freshDispatch?: boolean,
): Promise<void> {
  if (host._actionsBlocked()) return;
  if (!host.run) return;
  const current = host._captureView(host.run.id);
  if (
    freshDispatch &&
    !window.confirm('Abandon the ambiguous retained handoff, stop its runner, and launch fresh?')
  ) {
    return;
  }
  try {
    await gateway.request(Methods.RUN_REPLAY_STEP, {
      runId: host.run.id,
      stepName,
      skipPrepare: skipPrepare || undefined,
      prepareProfile: prepareProfile || undefined,
      freshDispatch: freshDispatch || undefined,
    });
    if (current()) host.selectedStep = null;
  } catch (err) {
    if (!current()) return;
    const msg = (err as Error)?.message ?? String(err);
    console.error('Replay step failed:', err);
    alert(`Retry from "${stepName}" failed: ${msg}`);
  }
}
