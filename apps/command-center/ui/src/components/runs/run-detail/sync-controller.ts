import {
  Methods,
  type Run,
  type RunGetResult,
  type RunListRow,
  sortRunsForFamilyView,
  type TaskProgressResult,
  taskProgressWithStepDetails,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import type { AppState } from '../../../state.js';
import { acceptanceLedgerRead, runFamilyPrStatus } from '../run-detail-model.js';
import { publicationReviewStepForName, runHasTaskSource } from '../run-pipeline-model.js';
import { runWorkerPanelOpen } from '../run-worker-panel-preferences.js';

import { applySelectedStepFromHash } from './artifact-browser-controller.js';
import { maybeRefreshLiveTimeoutPrStatus } from './ci-timeout-controller.js';
import {
  maybeClearInapplicablePostureChoice,
  maybeRefreshPostureStatus,
  maybeResetPostureGate,
  resetPostureGate,
} from './posture-controller.js';
import { resetPriorRecipeReplay } from './prior-recipe-replay-controller.js';
import { resetRecipeRuns } from './recipe-controller.js';
import type { RunDetailHost } from './types.js';

export function syncAppState(host: RunDetailHost, s: AppState): void {
  host._fleetSlots = s.fleet?.slots ?? [];
  syncRunState(host, s);
}

function syncMockRun(host: RunDetailHost, s: AppState): void {
  const prev = host.run;
  host.progressQuery.setQuery(undefined);
  host.selectedProgressQuery.setQuery(undefined);
  host._hydrating = false;
  host._bootstrapFailed = false;
  host._connectionStale = false;
  host._directRunUnavailable = false;
  host._directRunRefreshFailed = false;
  host._directRunRefreshing = false;
  host.run = host.mockRun;
  host.prStatus = host.run ? runFamilyPrStatus(host.run, [host.run, ...s.runs], s.prs ?? []) : null;
  if (host.run && prev?.id !== host.run.id) applySelectedStepFromHash(host);
}

function resetRunViewState(host: RunDetailHost, workspaceKey: string | undefined): void {
  host._viewConnectionId = gateway.resourceConnectionId;
  host._viewVersion++;
  host._viewWorkspaceKey = workspaceKey;
  host._visualReviewFeedback = undefined;
  host._lastRequestedRunId = host.runId;
  host.selectedStep = null;
  host._evidenceLightboxOpen = false;
  host._evidenceLightboxItems = [];
  host._evidenceArtifactUnavailable = null;
  host._evidenceGallery = false;
  host._publicationActions = {};
  host._visualReviewReasons = {};
  host._visualReviewMessage = '';
  host._outputError = '';
  host._closingOutput = false;
  host._refreshingOutput = false;
  host._visualReviewBusy = false;
  host._rereviewInFlight = false;
  host._showTerminal = runWorkerPanelOpen(workspaceKey, host.runId, 'terminal');
  host._showNativeHistory = runWorkerPanelOpen(workspaceKey, host.runId, 'conversation');
  host._liveTimeoutRequestSeq++;
  host._liveTimeoutKey = '';
  host.liveTimeoutPrStatus = null;
  host.liveTimeoutPrStatusRefreshing = false;
  host.liveTimeoutPrStatusFailed = false;
  host._autoResolvedTimeoutDecisionIds.clear();
  // Copied/error/liveness state belongs to the run it was fetched for.
  // Carrying it across would label the next run's contexts with the
  // previous run's liveness.
  host._sessionStates = {};
  host._sessionRequestSeq = {};
  host._terminalContextId = '';
  host._terminalRole = '';
  host._triageDecisionLink = null;
  host._decisionResolveError = null;
  host._ciPoke.reset();
  host._directRunRefreshFailed = false;
  host._directRunUnavailable = false;
  host._directRunRefreshing = false;
  host._taskProgressLoading = false;
  host._presentedProgressData = undefined;
  host.taskProgress = null;
  host.liveSpend = null;
  host.acceptanceStatus = null;
  host.acceptanceCriteria = null;
  host.acceptanceStatusError = null;
  host.acceptanceEvidenceLinks = null;
  host.acceptanceEvidenceLinksError = null;
  host.priorFamilyProof = null;
  resetPriorRecipeReplay(host);
  host.selectedStepProgress = null;
  host.siblings = [];
  resetRecipeRuns(host);
  host._handoffSignalCheckBusy = false;
  host._handoffSignalCheckError = null;
  // Posture belongs to the run it was read for; carrying it across would
  // describe the previous run's providers under this run's id.
  host._postureStatus = { status: 'idle' };
  resetPostureGate(host);
  host._postureStatusKey = '';
  host._postureStatusRequestSeq++;
}

function pendingBranchNudgeDecision(run: Run | null) {
  return (
    run?.decisions.find(
      (d) =>
        !d.resolvedAt &&
        (d.payload as { kind?: string } | undefined)?.kind === 'branch_affinity_nudge',
    ) ?? null
  );
}

function syncBranchNudgeState(host: RunDetailHost, prev: Run | null): void {
  // Reset transient nudge-decision-card state when the bound run changes or when the
  // current `branch_affinity_nudge` decision has been resolved server-side. Without this,
  // _branchNudgeShowPicker / _selectedSlotId leak into the next decision render and the
  // operator clicks "Use <slot>" against a stale selection.
  const prevPendingNudge = pendingBranchNudgeDecision(prev);
  const currPendingNudge = pendingBranchNudgeDecision(host.run);
  const runChanged = prev?.id !== host.run?.id;
  const nudgeDecisionResolved =
    !!prevPendingNudge && (!currPendingNudge || currPendingNudge.id !== prevPendingNudge.id);
  if (runChanged || nudgeDecisionResolved) {
    host._branchNudgeShowPicker = false;
    host._selectedSlotId = null;
  }
}

function bindRunQueries(host: RunDetailHost, s: AppState): ResourceQueryState<RunGetResult> {
  host.detailQuery.setQuery(
    host.runId ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: host.runId }) : undefined,
  );
  const observation: ResourceQueryState<RunGetResult> = host.detailQuery.belongsToWorkspace
    ? host.detailQuery.state
    : { status: 'loading' };
  host._hydrating = observation.status === 'loading' && !observation.data;
  host._bootstrapFailed = Boolean(observation.error);
  host._connectionStale = !host.detailQuery.ready;
  host._directRunRefreshing =
    gateway.connectionState === 'connected' &&
    (observation.status === 'loading' || (observation.status === 'stale' && !observation.error));
  host._directRunRefreshFailed = Boolean(observation.error);
  host._directRunUnavailable = observation.error?.code === 'RUN_NOT_FOUND';
  // Stored run facts render while run.get checks live gate prerequisites; only
  // the ordinary read is ready for actions (see assertRunReady).
  host.snapshotQuery.setQuery(
    host.runId && !observation.data
      ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: host.runId, view: 'snapshot' })
      : undefined,
  );
  const snapshotRun = host.snapshotQuery.belongsToWorkspace
    ? host.snapshotQuery.state.data?.run
    : undefined;
  // The list row paints the header while run.get (snapshot or full) loads; it leaves out the
  // step outputs and decision payloads the rest of the page renders, so detail and its
  // freshness belong solely to that observation.
  host.run = observation.data?.run ?? snapshotRun ?? null;
  host.standInRow = host.run ? null : (s.runs.find((run) => run.id === host.runId) ?? null);
  return observation;
}

export function syncRunState(host: RunDetailHost, s: AppState): void {
  if (host.mockData && host.mockRun) {
    syncMockRun(host, s);
    return;
  }
  const prev = host.run;
  const workspaceKey = getResourceWorkspaceKey();
  const viewChanged =
    host.runId !== host._lastRequestedRunId ||
    host._viewWorkspaceKey !== workspaceKey ||
    host._viewConnectionId !== gateway.resourceConnectionId;
  if (viewChanged) resetRunViewState(host, workspaceKey);
  const observation = bindRunQueries(host, s);
  syncBranchNudgeState(host, prev);
  const runsForMeta = host.run
    ? [host.run, ...s.runs.filter((row) => row.id !== host.runId)]
    : s.runs;
  host.prStatus = host.run ? runFamilyPrStatus(host.run, runsForMeta, s.prs ?? []) : null;
  if (host.run && host.selectedStep) {
    host.selectedStep =
      host.run.steps.find((step) => step.name === host.selectedStep?.name) ??
      publicationReviewStepForName(host.run, host.selectedStep.name) ??
      host.selectedStep;
  }
  bindTaskProgress(host);
  // A saved/compact run can arrive before the full snapshot names the linked
  // step. Reapply the URL when that snapshot changes, even for the same run.
  if (host.run && (viewChanged || prev !== host.run)) {
    applySelectedStepFromHash(host);
  }
  loadSelectedStepProgress(host);
  if (host.run) {
    fetchSiblings(host, host.run);
    if (observation.data?.run) host._bindRecipeRuns(observation.data.run);
    else host.recipeQuery.setQuery(undefined);
  } else {
    host.siblingQuery.setQuery(undefined);
    host.recipeQuery.setQuery(undefined);
  }
  maybeRefreshLiveTimeoutPrStatus(host);
  maybeRefreshPostureStatus(host);
  maybeResetPostureGate(host);
  maybeClearInapplicablePostureChoice(host);
}

export function applySiblings(host: RunDetailHost, rows: RunListRow[]): void {
  const next = sortRunsForFamilyView(rows.filter((row) => row.id !== host.runId));
  if (
    next.length !== host.siblings.length ||
    next.some((row, index) => row !== host.siblings[index])
  ) {
    host.siblings = next;
  }
}

export function fetchSiblings(host: RunDetailHost, run: Run): void {
  host.siblingQuery.setQuery(resourceQuery(Methods.RUN_LIST, { familyId: run.familyId }));
  applySiblings(host, host.siblingQuery.state.data?.runs ?? []);
}

export function bindTaskProgress(host: RunDetailHost): void {
  const run = host.run;
  host.progressQuery.setQuery(
    run && runHasTaskSource(run) && (run.slotId || run.reviewWorkspace)
      ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
          slotId: run.slotId ?? '',
          runId: run.id,
        })
      : undefined,
  );
  // An owner/connection reset may clear copied fields without changing the
  // canonical query id. Adopt its current state even when setQuery is a no-op.
  host._acceptProgressObservation();
}

export function acceptProgressObservation(host: RunDetailHost): void {
  if (host.mockData) return;
  const query = host.progressQuery.belongsToWorkspace ? host.progressQuery : undefined;
  const data = query?.state.data;
  const ledger = acceptanceLedgerRead(query, host._now);
  if (data !== host._presentedProgressData || !data) {
    host._presentedProgressData = data;
    host.taskProgress = taskProgressWithStepDetails(data?.structured, data?.markdown) ?? null;
  }
  host.liveSpend = data?.liveSpend ?? null;
  host.acceptanceStatus = data?.acceptanceStatus ?? null;
  host.acceptanceCriteria = data?.acceptanceCriteria ?? null;
  host.acceptanceStatusError = ledger.error;
  host.acceptanceEvidenceLinks = data?.acceptanceEvidenceLinks ?? null;
  host.acceptanceEvidenceLinksError = data?.acceptanceEvidenceLinksError ?? null;
  host.priorFamilyProof = data?.priorFamilyProof ?? null;
  host._taskProgressLoading = Boolean(
    host.run &&
    runHasTaskSource(host.run) &&
    (host.run.slotId || host.run.reviewWorkspace) &&
    ledger.pending,
  );
}

function selectedProgressArtifactPath(host: RunDetailHost): string | undefined {
  const path = host.selectedStep?.outputs?.taskProgressArtifactPath;
  return typeof path === 'string' && path.trim() ? path : undefined;
}

export function loadSelectedStepProgress(host: RunDetailHost): void {
  const run = host.run;
  const taskFile = selectedProgressArtifactPath(host);
  host.selectedProgressQuery.setQuery(
    !host.mockData && run && (run.slotId || run.reviewWorkspace) && taskFile
      ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
          slotId: run.slotId ?? '',
          runId: run.id,
          taskFile,
        })
      : undefined,
  );
  acceptSelectedProgressObservation(host);
}

export function acceptSelectedProgressObservation(host: RunDetailHost): void {
  if (host.mockData) return;
  host.selectedStepProgress = host.selectedProgressQuery.belongsToWorkspace
    ? (host.selectedProgressQuery.state.data?.structured ?? null)
    : null;
}
