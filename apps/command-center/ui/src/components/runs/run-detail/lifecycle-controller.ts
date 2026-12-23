import { createEvidenceReviewModel, runEvidencePending } from '@farmslot/adapter-sdk/evidence';
import type { Run } from '@farmslot/protocol';
import { pendingOutputReview } from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState, subscribe } from '../../../state.js';
import { isNonRecipeFollowUpFlow } from '../../progress-tracker/acceptance-panel-helpers.js';
import { subscribeFileTransferStore } from '../../shared/file-transfer-progress-store.js';
import { readFailureText } from '../../shared/resource-query-controller.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';
import { pendingCITimeoutDecision, readCiWatchOutputs } from '../run-detail-model.js';
import { showsRunProgress } from '../run-list-model.js';
import { acceptanceRowHeldRunId } from '../run-pipeline-model.js';

import { focusSharedPanel, syncLiveArtifacts } from './artifact-browser-controller.js';
import { maybeRefreshLiveTimeoutPrStatus } from './ci-timeout-controller.js';
import { applyEvidenceArtifactFromHash } from './evidence-hash-controller.js';
import { resetPriorRecipeReplay } from './prior-recipe-replay-controller.js';
import {
  acceptSelectedProgressObservation,
  syncAppState,
  syncRunState,
} from './sync-controller.js';
import type { RunDetailHost } from './types.js';

const RUN_SYNC_KEYS = ['runId', 'mockData', 'mockRun', '_runObservation', '_snapshotObservation'];
const EVIDENCE_MODEL_KEYS = [
  'run',
  '_runObservation',
  '_recipeObservation',
  '_recordedEvidence',
  'acceptanceStatus',
  'acceptanceCriteria',
  'acceptanceEvidenceLinks',
];
const EVIDENCE_HASH_KEYS = [
  'run',
  'taskProgress',
  'selectedStepProgress',
  '_recipeObservation',
  '_recordedEvidence',
  'acceptanceStatus',
  'acceptanceCriteria',
  'acceptanceEvidenceLinks',
  '_taskProgressLoading',
];

export function connectRunDetail(host: RunDetailHost): void {
  host._unsubTransfers = subscribeFileTransferStore(() => host.requestUpdate());
  syncAppState(host, getState());
  window.addEventListener('hashchange', host._onHashChange);
  host.unsub = subscribe((s) => syncAppState(host, s));
  host._clock = setInterval(() => onClockTick(host), 1000);
}

export function disconnectRunDetail(host: RunDetailHost): void {
  window.removeEventListener('hashchange', host._onHashChange);
  host.unsub?.();
  host._unsubTransfers?.();
  host._unsubTransfers = undefined;
  if (host._clock) clearInterval(host._clock);
  if (host._jumpTimer) clearTimeout(host._jumpTimer);
  host._ciPoke.dispose();
  host._liveArtifacts.dispose();
  resetPriorRecipeReplay(host);
}

function onClockTick(host: RunDetailHost): void {
  const now = Date.now();
  const recipeGraceChanged =
    readFailureText(host.recipeQuery, now) !== readFailureText(host.recipeQuery, host._now);
  const displayedRun = host.run ?? host.standInRow;
  const progressMinuteChanged =
    displayedRun &&
    showsRunProgress(displayedRun) &&
    Math.floor(now / 60_000) !== Math.floor(host._now / 60_000);
  if (
    host._taskProgressLoading ||
    recipeGraceChanged ||
    progressMinuteChanged ||
    host.run?.status === 'ci-watching' ||
    (host.run && pendingCITimeoutDecision(host.run))
  ) {
    host._now = now;
  }
  maybeRefreshLiveTimeoutPrStatus(host);
}

export function handleRunDetailWillUpdate(
  host: RunDetailHost,
  changed: Map<string, unknown>,
): void {
  if (RUN_SYNC_KEYS.some((key) => changed.has(key))) {
    syncRunState(host, getState());
  }
  if (
    changed.has('_recipeObservation') ||
    (changed.has('_now') && host.recipeQuery.failingSince !== undefined)
  ) {
    host._acceptRecipeObservation(host._recipeObservation);
  }
  if (changed.has('_progressObservation') || (changed.has('_now') && host._taskProgressLoading)) {
    host._acceptProgressObservation();
  }
  if (changed.has('_selectedProgressObservation')) {
    acceptSelectedProgressObservation(host);
  }
  host._acceptanceRowRunId = acceptanceRowHeldRunId(
    host.run,
    host._acceptanceRowRunId,
    host._taskProgressLoading,
  );
  if (EVIDENCE_MODEL_KEYS.some((key) => changed.has(key))) {
    refreshEvidenceReviewModel(host);
  }
}

function refreshEvidenceReviewModel(host: RunDetailHost): void {
  const pin = host.run ? linkedRunEvidencePin(host.run) : undefined;
  const output =
    pin?.status === 'output-review'
      ? pin.decision
      : pin
        ? undefined
        : pendingOutputReview(host.run);
  const scope = JSON.stringify([
    host.run?.id,
    host._recordedEvidence?.input?.claims?.recipeRunId,
    host._recordedEvidence?.visualReviewContext?.snapshotIdentity,
  ]);
  if (scope !== host._visualReviewScope) {
    host._visualReviewScope = scope;
    host._visualReviewReasons = {};
    host._visualReviewMessage = '';
    if (!host._visualReviewBusy) host._visualReviewFeedback = undefined;
  }
  host.evidenceModel = createEvidenceReviewModel({
    context: output ? 'gate' : 'run-detail',
    gateDecision: output,
    artifacts: host._recordedEvidence?.report?.artifactManifest,
    comparisonSnapshot: host._recordedEvidence?.comparisonSnapshot,
    criterionSourceUrl: host.run?.links?.find((link) => link.label === 'Jira')?.url,
    package: host._recordedEvidence?.input,
    captureLinks: host._recordedEvidence?.captureLinks,
    // Saved recipe reads have no resource stamp. Hold only a gateway-observed graph.
    pendingFlow:
      !output && host.recipeQuery.belongsToWorkspace && host._recipeObservation.resourceState
        ? host._recipeObservation.data?.pendingFlow
        : undefined,
    contractVersion: host._recordedEvidence?.contractVersion,
    claimOverrideAuthority: host._recordedEvidence?.claimOverrideAuthority,
    visualReviewAuthority: host._recordedEvidence?.visualReviewAuthority,
    visualReviewContext: host._recordedEvidence?.visualReviewContext,
    readErrors: host._recordedEvidence?.errors,
    evidencePending: host.run ? runEvidencePending(host.run) : false,
    noRecipeExpected: Boolean(
      host.run &&
      isNonRecipeFollowUpFlow(host.run.flowType) &&
      (host.acceptanceCriteria?.length || host.run.acceptanceRegistration),
    ),
    artifactPrefix: host._recordedEvidence?.artifactPrefix,
    packagePath: host._recordedEvidence?.packagePath,
    ledger: host.acceptanceStatus,
    criteria: host.acceptanceCriteria ?? undefined,
    evidenceLinks: host.acceptanceEvidenceLinks ?? undefined,
    report: host._recordedEvidence?.report,
    reportSnapshot: output?.payload?.kind === 'output-review' ? output.payload : undefined,
  });
  if (host.run && linkedRunEvidencePin(host.run) && host._recordedEvidence?.report) {
    applyEvidenceArtifactFromHash(host, true);
  }
}

export function handleRunDetailUpdated(host: RunDetailHost, changed: Map<string, unknown>): void {
  if (
    changed.has('_selectedRecipeRunId') &&
    host.run &&
    host._selectedRecipeRunId &&
    host._selectedRecipeRunId !== host._evidenceServedGroupId
  ) {
    host._recipeRequestedId = host._selectedRecipeRunId;
    host._bindRecipeRuns(host.run);
  }
  // The direct run.get snapshot may arrive after hashchange and after the
  // trimmed inventory snapshot. Apply the URL again when artifacts hydrate.
  if (EVIDENCE_HASH_KEYS.some((key) => changed.has(key))) {
    applyEvidenceArtifactFromHash(host, true);
  }
  // The CI watcher persists each poll on the run before announcing it; the shared run owns it.
  if (changed.has('run') && host.run) {
    const ciStep = host.run.steps.find((step) => step.name === 'ci-watch');
    const pollCount = readCiWatchOutputs(ciStep?.outputs)?.pollCount;
    host._ciPoke.observePoll(host.run.id, typeof pollCount === 'number' ? pollCount : null);
  }
  syncLiveArtifacts(host);
  focusSharedPanel(host);
  if (changed.has('run') && host.run) {
    host.dispatchEvent(new CustomEvent('run-detail-rendered', { bubbles: true, composed: true }));
  }
}

export function runBootstrapBlocked(host: RunDetailHost): boolean {
  return Boolean(
    host._runObservation.error &&
    !host._runObservation.data &&
    host._runObservation.error.code !== 'RUN_NOT_FOUND',
  );
}

/** Raw side reads and acknowledgements cannot outlive their displayed owner or connection. */
export function captureView(host: RunDetailHost, runId = host.runId): () => boolean {
  const version = host._viewVersion;
  const key = getResourceWorkspaceKey();
  const connection = gateway.resourceConnectionId;
  return () =>
    host.isConnected &&
    host.runId === runId &&
    host._viewVersion === version &&
    getResourceWorkspaceKey() === key &&
    gateway.resourceConnectionId === connection &&
    host.detailQuery.belongsToWorkspace;
}

export function assertRunReady(host: RunDetailHost, runId: string): Run {
  const { run } = host.detailQuery.requireReady();
  if (run.id !== runId) {
    throw new Error('The run changed. Review its current state before acting.');
  }
  return run;
}

export function actionsBlocked(host: RunDetailHost): boolean {
  return host._closingOutput || (!host.mockData && !host.detailQuery.ready);
}
