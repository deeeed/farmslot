import { html, nothing } from 'lit';

import { cancelledRunSlotChoices, liveGateParkView, type Run } from '@farmslot/protocol';

import '../../workspace/adopt-published-pr.js';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { progressReadNotice } from '../../../utils/progress-read-status.js';
import { renderContinueWorker } from '../../chat/continue-worker.js';
import {
  emptyArtifactBrowserView,
  hasArtifactBrowserView,
} from '../../shared/artifact-browser-model.js';
import { adoptionShownInGate } from '../../workspace/adopt-published-pr-model.js';
import { renderRunCiStatus } from '../run-detail-ci-status-renderer.js';
import { renderRunGateSection } from '../run-detail-decision-renderers.js';
import {
  buildRerunAlongsideHref,
  isLiveTimeoutPrStatusAllGreen,
  pendingCITimeoutDecision,
  persistedCiStatusFromRun,
  shouldShowRunCiStatus,
} from '../run-detail-model.js';
import {
  type RunDetailPanelId,
  runDetailPanelOpen,
  toggleRunDetailPanel,
} from '../run-detail-panels.js';
import {
  postureChoiceWithheldReason,
  postureResolveBlockReason,
} from '../run-detail-posture-gate-renderers.js';
import {
  renderRunPostureSummary,
  runPostureHeaderSummary,
} from '../run-detail-posture-renderers.js';
import {
  renderEvidenceLightbox,
  renderInteractiveDevGate,
  renderRunDetailView,
  renderRunGrade,
} from '../run-detail-renderers.js';
import { renderRunAgentSessions } from '../run-detail-session-renderers.js';
import { rememberRunWorkerPanel, toggleRunWorkerPanel } from '../run-worker-panel-preferences.js';

import {
  checkInteractiveHandoffSignalForHost,
  confirmForceCompleteForHost,
  confirmLifecycleActionForHost,
  confirmResolveDecision,
  onReplayStepForHost,
  requestCopilotRunDiagnosis,
  rereviewLatestHead,
  rescueLinkage,
  resolveBranchNudgePickForHost,
  resolveInteractiveDev,
  resolveSlotPickForHost,
  retryReviewPublication,
  setRunLinkedTickets,
  setRunTags,
} from './actions-controller.js';
import {
  artifactBrowserRouteView,
  artifactPanelOpen,
  changeArtifactBrowserView,
  syncSelectedStepToHash,
} from './artifact-browser-controller.js';
import { pokeCIWatch } from './ci-timeout-controller.js';
import {
  buildRunEvidenceContext,
  renderRunDetailArtifactExplorer,
  renderRunDetailEvidence,
  renderRunDetailInteractivePackets,
} from './evidence-renderers.js';
import { buildComparisonContext, openOutputReport } from './evidence-review-controller.js';
import { postureGateStateForRender, selectPostureGateChoice } from './posture-controller.js';
import { buildPriorRecipeReplayOptions } from './prior-recipe-replay-controller.js';
import { handleRecipeRunArtifacts } from './recipe-controller.js';
import { renderRunDetailRecipePanel } from './recipe-evidence-controller.js';
import { copyRunnerSessionCommand, openRunnerSessionOnHostForRun } from './session-controller.js';
import { loadSelectedStepProgress } from './sync-controller.js';
import type { RunDetailHost } from './types.js';
import { renderRunDetailVisualProof } from './visual-proof-controller.js';

export function renderRunDetailGateSection(host: RunDetailHost, run: Run) {
  return html`${renderDecisionSection(host, run)}${adoptionShownInGate(run)
    ? nothing
    : html`<adopt-published-pr
        .run=${run}
        .blocked=${host._actionsBlocked()}
      ></adopt-published-pr>`}`;
}

function renderDecisionSection(host: RunDetailHost, run: Run) {
  const posture = postureGateStateForRender(host);
  return renderRunGateSection(run, {
    allRuns: getState().runs,
    pendingDecisions: getState().decisions,
    bootstrapFailed: host._runBootstrapBlocked(),
    directRunRefreshFailed: host._directRunRefreshFailed,
    actionsBlocked: host._actionsBlocked(),
    pendingConfirm: host._pendingConfirm,
    decisionResolveError:
      host._decisionResolveError?.runId === run.id &&
      host._decisionResolveError.decisionId === run.decisions.find((d) => !d.resolvedAt)?.id
        ? host._decisionResolveError.message
        : null,
    recipeRuns: host._recipeRuns,
    selectedRecipeRunId: host._selectedRecipeRunId,
    selectedSlotId: host._selectedSlotId,
    resetBranch: host._resetBranch,
    branchNudgeShowPicker: host._branchNudgeShowPicker,
    liveTimeoutPrStatus: host.liveTimeoutPrStatus,
    liveTimeoutPrStatusRefreshing: host.liveTimeoutPrStatusRefreshing,
    liveTimeoutPrStatusFailed: host.liveTimeoutPrStatusFailed,
    isLiveTimeoutAllGreen: () => isLiveTimeoutPrStatusAllGreen(host.liveTimeoutPrStatus),
    setSelectedSlot: (slotId, resetBranch) => {
      host._selectedSlotId = slotId;
      if (resetBranch !== undefined) host._resetBranch = resetBranch;
    },
    setResetBranch: (resetBranch) => {
      host._resetBranch = resetBranch;
    },
    setBranchNudgeShowPicker: (show) => {
      host._branchNudgeShowPicker = show;
    },
    openOutputReport: () => void openOutputReport(host),
    evidenceModel: host.evidenceModel,
    comparison: buildComparisonContext(host),
    visualReviewMessage: host._visualReviewMessage,
    openEvidence: host._openAcceptanceEvidence,
    confirmResolve: (runId, decision, actionId, reason) =>
      confirmResolveDecision(host, runId, decision, actionId, reason),
    posture,
    postureBlockedReason: postureResolveBlockReason(posture),
    selectPostureChoice: (choice) => void selectPostureGateChoice(host, run.id, choice),
    checkInteractiveHandoffSignal: (runId, decision) =>
      checkInteractiveHandoffSignalForHost(host, runId, decision),
    resumeStoppedWorker: (runId, decision) =>
      checkInteractiveHandoffSignalForHost(host, runId, decision, true),
    handoffSignalCheckBusy: host._handoffSignalCheckBusy,
    handoffSignalCheckError: host._handoffSignalCheckError,
    resolveSlotPick: (runId, decisionId) => resolveSlotPickForHost(host, runId, decisionId),
    resolveBranchNudgePick: (runId, decisionId) =>
      resolveBranchNudgePickForHost(host, runId, decisionId),
    handleRecipeRunArtifacts: (targetRun, detail) =>
      handleRecipeRunArtifacts(host, targetRun, detail),
  });
}

function renderRunDetailPosture(host: RunDetailHost, run: Run) {
  // The gate disappears when the decision resolves, so the correlated result
  // and the pending notice live on the persistent summary instead.
  return renderRunPostureSummary(
    host._postureStatus,
    {
      ...(host._postureGate.appliedTransition
        ? { appliedTransition: host._postureGate.appliedTransition }
        : {}),
      ...(host._postureGate.appliedTransitionAttributed !== undefined
        ? { appliedTransitionAttributed: host._postureGate.appliedTransitionAttributed }
        : {}),
      ...(host._postureGate.reconciliationPending !== undefined
        ? { reconciliationPending: host._postureGate.reconciliationPending }
        : {}),
      // The gate panel is hidden exactly when a choice is withheld, so the
      // persistent summary is the only place the operator can be told.
      withheldChoiceReason: postureChoiceWithheldReason(postureGateStateForRender(host)),
    },
    // The park record is the authority for where this run's slot went; the
    // posture read only says what the run is holding.
    liveGateParkView(run),
    run.slotId,
  );
}

function renderRunDetailCiStatus(host: RunDetailHost, run: Run) {
  return renderRunCiStatus(run, {
    ci: persistedCiStatusFromRun(run),
    timeoutDecision: pendingCITimeoutDecision(run),
    liveTimeoutPrStatus: host.liveTimeoutPrStatus,
    prStatus: host.prStatus,
    liveTimeoutPrStatusRefreshing: host.liveTimeoutPrStatusRefreshing,
    liveTimeoutPrStatusFailed: host.liveTimeoutPrStatusFailed,
    poking: host._ciPoking,
    pokeStatus: host._ciPokeStatus,
    onPokeNow: () => void pokeCIWatch(host, run.id),
    now: Date.now(),
  });
}

function renderRunDetailAgentSessions(host: RunDetailHost, run: Run) {
  return renderRunAgentSessions(run, {
    renderContinue: (context) => renderContinueWorker(run, context, host._actionsBlocked()),
    nativeHistoryOpen: host._showNativeHistory,
    onToggleNativeHistory: () => {
      host._showNativeHistory = toggleRunWorkerPanel(
        getResourceWorkspaceKey(),
        host.runId,
        'conversation',
      );
    },
    actionsBlocked: host._actionsBlocked(),
    states: host._sessionStates,
    onCopy: (row, kind) => void copyRunnerSessionCommand(host, run, row, kind),
    onOpenOnHost: (row) => void openRunnerSessionOnHostForRun(host, run, row),
  });
}

function linkedTriageAssessmentId(host: RunDetailHost): string {
  return host._triageDecisionLink?.runId === host.runId &&
    host.run?.decisions.some((d) => d.id === host._triageDecisionLink?.decisionId && !d.resolvedAt)
    ? host._triageDecisionLink.assessmentId
    : '';
}

function toggleDetailPanel(host: RunDetailHost, id: RunDetailPanelId): void {
  if (id === 'run-artifacts' && hasArtifactBrowserView(artifactBrowserRouteView(host))) {
    if (runDetailPanelOpen(id)) toggleRunDetailPanel(id);
    changeArtifactBrowserView(host, { view: emptyArtifactBrowserView(), replace: false }, false);
    return;
  }
  toggleRunDetailPanel(id);
  host.requestUpdate();
}

function toggleRunTerminal(host: RunDetailHost): void {
  if (!host._showTerminal) {
    host._terminalContextId = '';
    host._terminalRole = '';
  }
  host._showTerminal = !host._showTerminal;
  rememberRunWorkerPanel(getResourceWorkspaceKey(), host.runId, 'terminal', host._showTerminal);
}

export function renderRunDetailHost(host: RunDetailHost) {
  return renderRunDetailView({
    embedded: host.embedded,
    run: host.run,
    prStatus: host.prStatus,
    siblings: host.siblings,
    taskProgress: host.taskProgress,
    liveSpend: host.liveSpend,
    taskProgressNotice: progressReadNotice(
      host._progressObservation,
      gateway.connectionState === 'connected',
    ),
    evidenceModel: host.evidenceModel,
    acceptanceStatus: host.acceptanceStatus,
    acceptanceCriteria: host.acceptanceCriteria,
    acceptanceStatusError: host.acceptanceStatusError,
    acceptanceRowHeld: host._acceptanceRowRunId !== null,
    acceptanceEvidenceLinks: host.acceptanceEvidenceLinks,
    acceptanceEvidenceLinksError: host.acceptanceEvidenceLinksError,
    priorFamilyProof: host.priorFamilyProof,
    replayPriorRecipe: host.run ? buildPriorRecipeReplayOptions(host, host.run) : undefined,
    acceptanceEvidenceHref: host._acceptanceEvidenceHref,
    acceptanceEvidenceOpen: host._openAcceptanceEvidence,
    openRecipeProof: host._openRecipeProof,
    selectedStep: host.selectedStep,
    selectedStepProgress: host.selectedStepProgress,
    _hydrating: host._hydrating,
    standInRow: host.standInRow,
    _bootstrapFailed: host._runBootstrapBlocked(),
    _connectionStale: host._connectionStale,
    _directRunRefreshing: host._directRunRefreshing,
    _directRunRefreshFailed: host._directRunRefreshFailed,
    _directRunUnavailable: host._directRunUnavailable,
    _rescueInProgress: host._rescueInProgress,
    _pendingConfirm: host._pendingConfirm,
    linkedTriageAssessmentId: linkedTriageAssessmentId(host),
    onTriageDecisionLink: (runId, assessmentId) => {
      if (runId !== host.runId) return;
      const pending = host.run?.decisions.find((d) => !d.resolvedAt);
      host._triageDecisionLink =
        assessmentId && pending ? { runId, decisionId: pending.id, assessmentId } : null;
    },
    _showTerminal: host._showTerminal,
    _terminalContextId: host._terminalContextId,
    _terminalRole: host._terminalRole,
    _actionsBlocked: () => host._actionsBlocked(),
    _rescueLinkage: (runId) => rescueLinkage(host, runId),
    _confirmForceComplete: (run) => confirmForceCompleteForHost(host, run),
    _confirmLifecycleAction: (run, action) => confirmLifecycleActionForHost(host, run, action),
    _requestCopilotRunDiagnosis: (run) => requestCopilotRunDiagnosis(host, run),
    _rereviewLatestHead: (run) => rereviewLatestHead(host, run),
    _rereviewInFlight: host._rereviewInFlight,
    _buildRerunAlongsideHref: buildRerunAlongsideHref,
    _slotBranchForRun: (run) =>
      getState().fleet?.slots.find((slot) => slot.slot === run.slotId)?.branch ?? '',
    _slotHealthForRun: (run) =>
      getState().fleet?.slots.find((slot) => slot.slot === run.slotId)?.health ?? null,
    _cancelledRunSlot: host.run ? cancelledRunSlotChoices(host.run, host._fleetSlots) : null,
    _setRunLinkedTickets: (run, linkedTicketRefs) =>
      setRunLinkedTickets(host, run, linkedTicketRefs),
    _setRunTags: (run, raw) => setRunTags(host, run, raw),
    _publicationActions: host._publicationActions,
    _retryReviewPublication: (run) => retryReviewPublication(host, run),
    _renderInteractiveDevGate: (run) =>
      renderInteractiveDevGate(run, {
        busyAction: host._interactiveDevActionInProgress,
        actionsBlocked: host._actionsBlocked(),
        resolveInteractiveDev: (targetRun, action) =>
          resolveInteractiveDev(host, targetRun, action),
      }),
    _currentCiStatus: (run) => persistedCiStatusFromRun(run),
    _shouldShowCiStatus: (run) => shouldShowRunCiStatus(run),
    _renderCiStatus: (run) => renderRunDetailCiStatus(host, run),
    _renderVisualProof: (run) => renderRunDetailVisualProof(host, run),
    _renderRunEvidence: (run) => renderRunDetailEvidence(host, run),
    _renderRunRecipe: (run) => renderRunDetailRecipePanel(host, run),
    _renderEvidenceOverlay: (run) => renderEvidenceLightbox(buildRunEvidenceContext(host, run)),
    _renderPosture: (run) => renderRunDetailPosture(host, run),
    postureSummary: runPostureHeaderSummary(host._postureStatus),
    _renderArtifactExplorer: (run) => renderRunDetailArtifactExplorer(host, run),
    panelOpen: (id) => (id === 'run-artifacts' ? artifactPanelOpen(host) : runDetailPanelOpen(id)),
    togglePanel: (id) => toggleDetailPanel(host, id),
    _renderInteractivePackets: (run) => renderRunDetailInteractivePackets(host, run),
    _renderAgentSessions: (run) => renderRunDetailAgentSessions(host, run),
    _onReplayStep: (stepName, skipPrepare, prepareProfile, freshDispatch) =>
      onReplayStepForHost(host, stepName, skipPrepare, prepareProfile, freshDispatch),
    renderGateSection: (run) => renderRunDetailGateSection(host, run),
    renderGrade: renderRunGrade,
    onStepSelect: (step) => {
      host.selectedStep = step;
      syncSelectedStepToHash(host);
      loadSelectedStepProgress(host);
    },
    onStepInspectorClose: () => {
      host.selectedStep = null;
      loadSelectedStepProgress(host);
      syncSelectedStepToHash(host);
    },
    toggleTerminal: () => toggleRunTerminal(host),
  });
}
