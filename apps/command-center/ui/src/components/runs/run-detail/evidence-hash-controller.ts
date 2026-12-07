import type { FamilyObservabilityArtifact, Run } from '@farmslot/protocol';
import { pendingOutputReview } from '@farmslot/review-dispatch';

import { runAcceptanceCriterionEvidence } from '../../progress-tracker/acceptance-panel.js';
import {
  type EvidenceReviewerView,
  evidenceReviewerViewFromHash,
  evidenceReviewerViewKey,
  reviewLinkMatchesRun,
  writeEvidenceReviewerHash,
} from '../../shared/evidence-reviewer-url-state.js';
import {
  linkedRunEvidencePin,
  runMountsPublicationGate,
} from '../run-detail-decision-renderers.js';
import {
  isRunWorking,
  recipeReviewLinkFailure,
  resolveEvidenceLightboxLink,
} from '../run-detail-model.js';
import {
  artifactSelectionFromRunDetailHash,
  GALLERY_ARTIFACT_VIEW,
  isRunDetailHashForRun,
  STEP_ARTIFACT_VIEW,
} from '../run-detail-url-state.js';

import {
  artifactUrlForRun,
  evidenceFileItem,
  linkableRunArtifacts,
  openEvidenceLightbox,
} from './evidence-lightbox-controller.js';
import {
  buildPinnedManifestArtifacts,
  createPinnedArtifactUrlResolver,
  evaluatePinnedSnapshot,
  type LinkedEvidencePin,
  snapshotPinKey,
} from './pinned-snapshot.js';
import type { RunDetailHost } from './types.js';

function clearEvidenceLightboxItems(host: RunDetailHost): void {
  host._evidenceLightboxOpen = false;
  host._evidenceLightboxItems = [];
  host._evidenceLightboxIndex = 0;
  host._evidenceLightboxPinKey = '';
}

export function closeStaleEvidenceLightbox(host: RunDetailHost): void {
  clearEvidenceLightboxItems(host);
  host._reviewLinkKey = '';
  host._reviewLink = undefined;
}

/** Run detail's review leaves the link; the gate's own review keeps its link. */
export function dropReviewLink(host: RunDetailHost): void {
  if (evidenceReviewerViewFromHash() && !(host.run && runMountsPublicationGate(host.run))) {
    writeEvidenceReviewerHash(null);
  }
  host._reviewLink = undefined;
  host._reviewLinkKey = '';
}

/** The review reports its view; the link follows unless the gate owns review links. */
export function onReviewerView(
  host: RunDetailHost,
  view: EvidenceReviewerView,
  runId: string,
): void {
  if (
    !reviewLinkMatchesRun(runId) ||
    host.run?.id !== runId ||
    runMountsPublicationGate(host.run)
  ) {
    return;
  }
  const linkedGroup = evidenceReviewerViewFromHash()?.recipeGroupId;
  if (linkedGroup && linkedGroup !== host._evidenceGroupId) return;
  const linkedView = {
    ...view,
    recipeGroupId: host._evidenceTaskRelative ? undefined : (host._evidenceGroupId ?? undefined),
  };
  host._reviewLink = {
    ...host._reviewLink,
    recordingPath: linkedView.recordingPath,
    recordingRevision: linkedView.recordingRevision,
  };
  const pinKey = snapshotPinKey(linkedRunEvidencePin(host.run));
  host._reviewLinkKey = `${pinKey}|${evidenceReviewerViewKey(linkedView)}`;
  writeEvidenceReviewerHash(linkedView);
}

function guardPinnedSnapshotForHash(
  host: RunDetailHost,
  pin: NonNullable<LinkedEvidencePin>,
  path: string,
  closeLightbox: () => void,
):
  | { ready: false }
  | {
      ready: true;
      pinnedDigest: string | undefined;
      pinnedDecisionId: string | undefined;
    } {
  const state = evaluatePinnedSnapshot(
    host,
    pin,
    'The pinned evidence snapshot could not be loaded.',
  );
  if (state.status === 'unavailable') {
    closeLightbox();
    host._evidenceArtifactUnavailable = { path, reason: state.reason };
    return { ready: false };
  }
  if (state.status === 'loading') {
    closeLightbox();
    if (state.failure) {
      host._evidenceArtifactUnavailable = { path, reason: state.failure };
    }
    return { ready: false };
  }
  if (state.status === 'mismatch') {
    closeLightbox();
    host._evidenceArtifactUnavailable = {
      path,
      reason: 'The loaded evidence snapshot does not match the pinned bundle.',
    };
    return { ready: false };
  }
  return {
    ready: true,
    pinnedDigest: state.pinnedDigest,
    pinnedDecisionId: state.pinnedDecisionId,
  };
}

function closeIfPinChanged(host: RunDetailHost, pinKey: string): void {
  if (host._evidenceLightboxOpen && host._evidenceLightboxPinKey !== pinKey) {
    closeStaleEvidenceLightbox(host);
  }
}

function checkReviewLinkPrerequisites(
  host: RunDetailHost,
  run: Run,
  view: EvidenceReviewerView,
  pinKey: string,
): 'handled' | 'ready' {
  if (view.recipeGroupId && view.recipeGroupId !== host._evidenceGroupId) {
    closeIfPinChanged(host, pinKey);
    const reason = recipeReviewLinkFailure(
      host.recipeQuery,
      view.recipeGroupId,
      Boolean(pendingOutputReview(run)),
      host._now,
    );
    if (reason) {
      closeStaleEvidenceLightbox(host);
      host._evidenceArtifactUnavailable = { path: view.recipeGroupId, reason };
    }
    return 'handled';
  }
  if (!host.evidenceModel) {
    closeIfPinChanged(host, pinKey);
    return 'handled';
  }
  const needsRecordingLoad =
    (view.recordingPath || view.atMs !== undefined || view.timelinePage !== undefined) &&
    !host._recordedEvidence &&
    host.recipeQuery.state.status === 'loading';
  if (needsRecordingLoad) {
    closeIfPinChanged(host, pinKey);
    return 'handled';
  }
  return 'ready';
}

/**
 * A review link opens the review on its criterion, file, moment and step check,
 * also over a review already open. The publication gate owns review links
 * whenever run detail mounts it.
 */
export function applyReviewFromHash(host: RunDetailHost): boolean {
  const run = host.run;
  const view = evidenceReviewerViewFromHash();
  if (!view) {
    host._reviewLinkKey = '';
    host._reviewLink = undefined;
  }
  if (!run || !view || runMountsPublicationGate(run)) return false;
  const pin = linkedRunEvidencePin(run);
  const pinKey = snapshotPinKey(pin);
  if (pin) {
    const guard = guardPinnedSnapshotForHash(host, pin, view.path ?? view.claimId, () =>
      closeStaleEvidenceLightbox(host),
    );
    if (!guard.ready) return true;
  }
  if (checkReviewLinkPrerequisites(host, run, view, pinKey) === 'handled') return true;
  const model = host.evidenceModel;
  if (!model || !model.claims.some((claim) => claim.id === view.claimId)) return false;
  const key = `${pinKey}|${evidenceReviewerViewKey(view)}`;
  if (
    host._evidenceLightboxOpen &&
    key === host._reviewLinkKey &&
    host._evidenceLightboxPinKey === pinKey
  ) {
    return true;
  }
  host._reviewLinkKey = key;
  host._reviewLink = {
    atMs: view.atMs,
    check: view.check,
    timelinePage: view.timelinePage,
    recordingPath: view.recordingPath,
    recordingRevision: view.recordingRevision,
    link: (host._reviewLink?.link ?? 0) + 1,
  };
  openEvidenceLightbox(
    host,
    {
      items: view.path ? [evidenceFileItem(host, view.path, model)] : [],
      index: 0,
      scope: `${view.claimId} evidence`,
      criterionId: view.claimId,
    },
    { writeHash: false },
  );
  return true;
}

function resolveArtifactSourceForHash(
  host: RunDetailHost,
  run: Run,
  pin: LinkedEvidencePin,
  artifact: string,
): {
  artifacts: FamilyObservabilityArtifact[];
  resolveUrl: (entry: FamilyObservabilityArtifact) => string;
} | null {
  if (!pin) {
    return {
      artifacts: linkableRunArtifacts(host, run),
      resolveUrl: artifactUrlForRun,
    };
  }
  const guard = guardPinnedSnapshotForHash(host, pin, artifact, () =>
    clearEvidenceLightboxItems(host),
  );
  if (!guard.ready || pin.status === 'unavailable') return null;
  return {
    artifacts: buildPinnedManifestArtifacts(host, run, pin),
    resolveUrl: createPinnedArtifactUrlResolver(guard.pinnedDigest, guard.pinnedDecisionId),
  };
}

export function applyEvidenceArtifactFromHash(host: RunDetailHost, preserveCurrent = false): void {
  if (!host.run || !isRunDetailHashForRun(host.run.id)) return;
  if (applyReviewFromHash(host)) return;
  const { artifactRun, artifact, artifactView, artifactAc } = artifactSelectionFromRunDetailHash();
  if (!artifact || (artifactView === STEP_ARTIFACT_VIEW && host.selectedStep)) {
    // No artifact, or one the step inspector (showing) answers for.
    host._evidenceArtifactUnavailable = null;
    host._evidenceLightboxPinKey = '';
    if (host._evidenceLightboxOpen) clearEvidenceLightboxItems(host);
    return;
  }
  if (artifactRun && artifactRun !== host.runId) return;
  const pin = linkedRunEvidencePin(host.run);
  const pinKey = snapshotPinKey(pin);
  if (
    preserveCurrent &&
    host._evidenceLightboxOpen &&
    host._evidenceLightboxItems[host._evidenceLightboxIndex]?.path === artifact &&
    host._evidenceLightboxCriterionId === artifactAc &&
    host._evidenceLightboxPinKey === pinKey
  ) {
    return;
  }
  // Re-applied when the run, worker progress or acceptance data updates, so a
  // link that arrives before they load still opens; until then, say so.
  const source = resolveArtifactSourceForHash(host, host.run, pin, artifact);
  if (!source) return;
  const selection = resolveEvidenceLightboxLink({
    path: artifact,
    criterionId: artifactAc,
    acceptanceRows: runAcceptanceCriterionEvidence(host),
    runId: host.runId,
    familyId: host.run.familyId,
    runArtifacts: source.artifacts,
    artifactUrl: source.resolveUrl,
    progress: {
      loaded: Boolean(host.taskProgress?.operations || host.selectedStepProgress?.operations),
      runActive: isRunWorking(host.run),
    },
    acceptancePending: host._taskProgressLoading,
  });
  // An AC link waits for the progress read that carries its criterion.
  if ('pending' in selection) return;
  if ('unavailable' in selection) {
    // Never leave a previous artifact showing under the notice.
    host._evidenceLightboxOpen = false;
    host._evidenceLightboxPinKey = '';
    host._evidenceArtifactUnavailable = selection.unavailable;
    return;
  }
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const traceIndex = params.get('artifactTrace');
  if (traceIndex && /^\d+$/.test(traceIndex) && Number.isSafeInteger(Number(traceIndex))) {
    selection.items[selection.index] = {
      ...selection.items[selection.index],
      initialTraceIndex: Number(traceIndex),
      initialTracePhase: params.get('artifactPhase') === 'start' ? 'start' : 'end',
    };
  }
  // The URL already names this artifact; rewriting it would drop the trace marker.
  host._evidenceLightboxPinKey = pinKey;
  openEvidenceLightbox(host, selection, {
    writeHash: false,
    gallery: artifactView === GALLERY_ARTIFACT_VIEW,
  });
}
