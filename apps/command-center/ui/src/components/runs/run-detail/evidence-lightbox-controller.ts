import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type { FamilyObservabilityArtifact, Run } from '@farmslot/protocol';
import { pendingOutputReview } from '@farmslot/review-dispatch';

import { navigateHash } from '../../../utils/url-state.js';
import {
  type AcceptanceEvidenceOpen,
  runAcceptanceCriterionEvidence,
} from '../../progress-tracker/acceptance-panel.js';
import type { EvidenceReviewerSelection } from '../../shared/evidence-reviewer.js';
import { evidenceReviewerSelection } from '../../shared/evidence-reviewer-recording.js';
import type { LightboxItem } from '../../shared/media-lightbox-types.js';
import {
  frozenGateArtifactUrl,
  recipeRunArtifactUrl,
  runArtifactUrl,
} from '../../workspace/workspace-artifacts.js';
import {
  linkedRunEvidencePin,
  runMountsPublicationGate,
} from '../run-detail-decision-renderers.js';
import {
  acceptanceEvidenceSelection,
  type EvidenceLightboxSelection,
  runArtifactsWithOperationLogs,
  runOutputEvidenceSelection,
} from '../run-detail-model.js';
import { runDetailEvidenceArtifactHash } from '../run-detail-url-state.js';

import { dropReviewLink } from './evidence-hash-controller.js';
import { pinnedDecisionIdOf, readyReviewSnapshotOf, snapshotPinKey } from './pinned-snapshot.js';
import type { OpenEvidenceLightboxOptions, RunDetailHost } from './types.js';

export function artifactUrlForRun(artifact: FamilyObservabilityArtifact): string {
  return runArtifactUrl(artifact.runId, artifact);
}

/**
 * Every artifact run detail can open: the run's evidence plus the worker command
 * logs from the live progress or, for a finished run, the selected step's
 * progress (the panel that rendered the link). One list for every opener, so a
 * link one of them writes always resolves on reload.
 */
export function linkableRunArtifacts(host: RunDetailHost, run: Run): FamilyObservabilityArtifact[] {
  return runArtifactsWithOperationLogs(run, [
    ...(host.taskProgress?.operations ?? []),
    ...(host.selectedStepProgress?.operations ?? []),
  ]);
}

/**
 * Evidence link for the acceptance panel. The ledger records task-dir relative
 * paths, which is exactly what the run-artifact endpoint serves.
 */
export function captureEvidenceResolver(
  host: RunDetailHost,
  pinCurrentGroup = false,
): (path: string) => string {
  const runId = host.runId;
  const pin = host.run ? linkedRunEvidencePin(host.run) : undefined;
  const group = host._evidenceTaskRelative
    ? null
    : host._recipeRuns.find((candidate) => candidate.id === host._evidenceGroupId);
  if (pin && pin.status !== 'unavailable') {
    const bundleDigest =
      pin.bundleDigest ?? host._recordedEvidence?.report?.artifactBundle?.bundleDigest;
    const decisionId = pinnedDecisionIdOf(pin);
    return (path) => {
      // When the evidence source is a named recipe execution group (`!host._evidenceTaskRelative`),
      // keep paths scoped to that execution inside the pinned bundle instead of overriding with a
      // same-named promoted task-root artifact.
      if (group && (pin.status === 'run-output' || pin.status === 'review')) {
        return recipeRunArtifactUrl(runId, group, { path, bundleDigest }, { pinCurrentGroup });
      }
      return frozenGateArtifactUrl(runId, path, { bundleDigest, decisionId });
    };
  }
  const bundleDigest = pendingOutputReview(host.run)
    ? host.run?.output?.artifactBundle?.bundleDigest
    : undefined;
  return (path) =>
    group
      ? recipeRunArtifactUrl(runId, group, { path }, { pinCurrentGroup })
      : runArtifactUrl(runId, { path, bundleDigest });
}

export function acceptanceEvidenceSelectionForHost(
  host: RunDetailHost,
  {
    criterion,
    evidence,
    index,
    evidenceModel,
    initialTraceIndex,
    initialTracePhase,
  }: AcceptanceEvidenceOpen,
): EvidenceLightboxSelection | null {
  if (!host.run) return null;
  const resolveArtifactUrl = captureEvidenceResolver(host);
  return acceptanceEvidenceSelection({
    runId: host.runId,
    familyId: host.run.familyId,
    criterion,
    evidence,
    index,
    runArtifacts: linkableRunArtifacts(host, host.run),
    artifactUrl: (artifact) => resolveArtifactUrl(artifact.path),
    evidenceModel,
    ...(initialTraceIndex !== undefined ? { initialTraceIndex, initialTracePhase } : {}),
  });
}

/**
 * An acceptance criterion's evidence file opens in the run's evidence lightbox,
 * stepping through that criterion's files, not a new browser window.
 */
export function openAcceptanceEvidence(host: RunDetailHost, open: AcceptanceEvidenceOpen): void {
  const selection = acceptanceEvidenceSelectionForHost(host, open);
  if (selection) openEvidenceLightbox(host, selection);
}

/**
 * On a run showing its publication gate, a criterion's review opens in the gate's
 * review, the one owner of review links; its link replaces this artifact link.
 */
function openInGateReview(
  host: RunDetailHost,
  claimId: string,
  opened: LightboxItem | undefined,
): boolean {
  if (!host.run || !runMountsPublicationGate(host.run)) return false;
  const gate = host.renderRoot.querySelector('ready-workspace');
  if (!gate?.openEvidenceReview(claimId, opened)) return false;
  // A saved gate sits in a collapsible section; its review shows only while it is open.
  const section = gate.closest('details');
  if (section) section.open = true;
  host._evidenceLightboxOpen = false;
  host._evidenceLightboxCriterionId = null;
  updateEvidenceArtifactHash(host, null);
  return true;
}

/** The one way the evidence lightbox opens: the Evidence tab, an `artifact=` link or an AC row. */
export function openEvidenceLightbox(
  host: RunDetailHost,
  selection: EvidenceLightboxSelection,
  options: OpenEvidenceLightboxOptions = {},
): void {
  const { writeHash = true, gallery = false } = options;
  if (
    !gallery &&
    selection.criterionId &&
    openInGateReview(host, selection.criterionId, selection.items[selection.index])
  ) {
    return;
  }
  const pin = host.run ? linkedRunEvidencePin(host.run) : undefined;
  const readySnapshot = readyReviewSnapshotOf(pin);
  const readyDiffPath = readySnapshot?.diffPath;
  const readyDiffHash = readySnapshot?.diffHash;
  host._evidenceLightboxItems =
    readyDiffPath && readyDiffHash
      ? selection.items.map((item) =>
          item.path === readyDiffPath
            ? {
                ...item,
                expectedDiffHash: readyDiffHash,
                ...(readySnapshot?.untrackedFiles?.length
                  ? { expectedDiffUntrackedFiles: readySnapshot.untrackedFiles }
                  : {}),
              }
            : item,
        )
      : selection.items;
  const model = host.evidenceModel;
  if (model)
    host._evidenceLightboxItems = host._evidenceLightboxItems.map((item) =>
      item.evidenceModel ? item : { ...item, screenshot: model.screenshotCaption(item.path) },
    );
  host._evidenceLightboxIndex = selection.index;
  host._evidenceLightboxScope = selection.scope;
  host._evidenceLightboxCriterionId = selection.criterionId;
  host._evidenceGallery = gallery;
  host._evidenceArtifactUnavailable = null;
  host._evidenceLightboxPinKey = snapshotPinKey(pin);
  host._evidenceLightboxOpen = true;
  if (writeHash) updateEvidenceArtifactHash(host, selection.items[selection.index] ?? null);
}

export function updateEvidenceArtifactHash(host: RunDetailHost, item: LightboxItem | null): void {
  const next = runDetailEvidenceArtifactHash(
    host.runId,
    item,
    location.hash,
    host._evidenceLightboxCriterionId,
    host._evidenceGallery,
  );
  if (location.hash !== next) navigateHash(next, 'replace');
}

/** One criterion's evidence opens as the full-screen review, on the file the user chose. */
export function evidenceReviewerForHost(host: RunDetailHost): EvidenceReviewerSelection | null {
  const claimId = host._evidenceLightboxCriterionId;
  const model = host.evidenceModel;
  if (!host._evidenceLightboxOpen || host._evidenceGallery || !claimId || !model) return null;
  const resolveUrl = captureEvidenceResolver(host, true);
  const opened = host._evidenceLightboxItems[host._evidenceLightboxIndex];
  const currentGroup = !host._evidenceTaskRelative && host._evidenceGroupId === 'current-artifacts';
  return {
    ...evidenceReviewerSelection({
      model,
      claimId,
      resolveUrl,
      opened:
        opened && currentGroup
          ? { ...opened, url: resolveUrl(opened.path), resolveArtifactUrl: resolveUrl }
          : opened,
      recordingPath: host._reviewLink?.recordingPath,
      recordingRevision: host._reviewLink?.recordingRevision,
    }),
    ...host._reviewLink,
    allowHistoricalTimeline: !host._evidenceTaskRelative && Boolean(host._evidenceGroupId),
  };
}

/** One evidence file of the run, served and reviewed through its evidence model. */
export function evidenceFileItem(
  host: RunDetailHost,
  path: string,
  model: EvidenceReviewModel,
): LightboxItem {
  const resolve = captureEvidenceResolver(host);
  return {
    path,
    purpose: 'evidence',
    url: resolve(path),
    evidenceModel: model,
    resolveArtifactUrl: resolve,
  };
}

/** A criterion's files in the gallery, from the review. */
export function openClaimFiles(host: RunDetailHost, claimId: string): void {
  const row = runAcceptanceCriterionEvidence(host).find((candidate) => candidate.id === claimId);
  const criterion = host.evidenceModel?.claims.find((claim) => claim.id === claimId);
  if (!row?.evidence.length || !criterion) return;
  const selection = acceptanceEvidenceSelectionForHost(host, {
    criterion,
    evidence: row.evidence,
    index: 0,
    evidenceModel: host.evidenceModel ?? undefined,
  });
  if (!selection) return;
  // The gallery, with its file, replaces the review in the link.
  dropReviewLink(host);
  openEvidenceLightbox(host, selection, { gallery: true });
}

/**
 * A criterion chosen in the review becomes the link only when its own files list
 * the recording: the link resolver reopens exactly that pair, and nothing else.
 */
export function selectEvidenceClaim(host: RunDetailHost, claimId: string): void {
  const recording = host._evidenceLightboxItems[host._evidenceLightboxIndex];
  const reopenable = runAcceptanceCriterionEvidence(host).some(
    (row) => row.id === claimId && Boolean(recording && row.evidence.includes(recording.path)),
  );
  if (!reopenable) return;
  host._evidenceLightboxCriterionId = claimId;
  updateEvidenceArtifactHash(host, recording ?? null);
}

export function closeEvidenceLightbox(host: RunDetailHost): void {
  dropReviewLink(host);
  host._evidenceLightboxOpen = false;
  host._evidenceLightboxPinKey = '';
  host._evidenceGallery = false;
  host._evidenceArtifactUnavailable = null;
  updateEvidenceArtifactHash(host, null);
  if (host._linkRecipeOverride) host._acceptRecipeObservation(host._recipeObservation);
}

export function navigateEvidenceLightbox(host: RunDetailHost, index: number): void {
  host._evidenceLightboxIndex = index;
  updateEvidenceArtifactHash(host, host._evidenceLightboxItems[index] ?? null);
}

export function onEvidenceArtifactClick(
  host: RunDetailHost,
  e: CustomEvent<{ artifacts: FamilyObservabilityArtifact[]; index: number }>,
  resolveUrl: (artifact: FamilyObservabilityArtifact) => string = artifactUrlForRun,
): void {
  const { artifacts, index } = e.detail;
  host._evidenceLightboxPinKey = host.run ? snapshotPinKey(linkedRunEvidencePin(host.run)) : '';
  openEvidenceLightbox(host, runOutputEvidenceSelection(artifacts, index, resolveUrl));
}
