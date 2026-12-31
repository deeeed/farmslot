import { html } from 'lit';

import { runEvidenceView } from '@farmslot/adapter-sdk/evidence';
import type { Run } from '@farmslot/protocol';

import { hashParams } from '../../../utils/url-state.js';
import { runMirrorRefreshUnavailableReason } from '../../shared/run-mirror-refresh.js';
import { isWorkspaceDiffArtifact } from '../../workspace/workspace-artifacts.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';
import {
  renderRunArtifactExplorer,
  renderRunEvidence,
  type RunEvidenceRenderContext,
} from '../run-detail-renderers.js';
import { runDetailRequestsDiffTab } from '../run-detail-url-state.js';
import { runScreenshotCaptions } from '../run-screenshot-captions.js';
import { collectRunInteractivePacketArtifacts } from '../run-utils.js';

import {
  artifactBrowserRouteView,
  changeArtifactBrowserView,
} from './artifact-browser-controller.js';
import { onReviewerView } from './evidence-hash-controller.js';
import {
  artifactUrlForRun,
  closeEvidenceLightbox,
  evidenceReviewerForHost,
  navigateEvidenceLightbox,
  onEvidenceArtifactClick,
  openClaimFiles,
  selectEvidenceClaim,
  updateEvidenceArtifactHash,
} from './evidence-lightbox-controller.js';
import { closeOutput, refreshOutput } from './evidence-review-controller.js';
import {
  buildPinnedManifestArtifacts,
  createPinnedArtifactUrlResolver,
  evaluatePinnedSnapshot,
  isPinnedToHistoricalSnapshot,
  type LinkedEvidencePin,
} from './pinned-snapshot.js';
import type { RunDetailHost } from './types.js';

export function buildRunEvidenceContext(host: RunDetailHost, run: Run): RunEvidenceRenderContext {
  return {
    selectedSharedEvidence: hashParams().get('panel') === 'evidence',
    taskProgress: host.taskProgress,
    evidenceLightboxItems: host._evidenceLightboxItems,
    screenshotCaptions: runScreenshotCaptions(host.evidenceModel, host._recordedEvidence),
    evidenceLightboxOpen: host._evidenceLightboxOpen,
    evidenceLightboxIndex: host._evidenceLightboxIndex,
    evidenceLightboxScope: host._evidenceLightboxScope,
    evidenceArtifactUnavailable: host._evidenceArtifactUnavailable,
    artifactUrl: artifactUrlForRun,
    onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event),
    closeEvidenceLightbox: () => closeEvidenceLightbox(host),
    reviewerView: (view) => onReviewerView(host, view, run.id),
    evidenceReviewer: evidenceReviewerForHost(host),
    showEvidenceGallery: (claimId) => openClaimFiles(host, claimId),
    reviewEvidence:
      host._evidenceLightboxCriterionId && host.evidenceModel
        ? () => {
            host._evidenceGallery = false;
            updateEvidenceArtifactHash(
              host,
              host._evidenceLightboxItems[host._evidenceLightboxIndex] ?? null,
            );
          }
        : undefined,
    selectEvidenceClaim: (claimId) => selectEvidenceClaim(host, claimId),
    navigateEvidenceLightbox: (index) => navigateEvidenceLightbox(host, index),
    replaceEvidenceLightbox: ({ items, index }) => {
      host._evidenceLightboxItems = items;
      navigateEvidenceLightbox(host, index);
    },
    refreshOutput: () => void refreshOutput(host, run),
    refreshingOutput: host._refreshingOutput,
    refreshOutputUnavailable: runMirrorRefreshUnavailableReason(run, host._fleetSlots),
    outputError: host._outputError,
    closingOutput: host._closingOutput,
    actionsBlocked: host._actionsBlocked(),
    closeOutput: (decision) => void closeOutput(host, run, decision),
  };
}

function renderPinnedEvidenceStatus(testId: string, message: string) {
  return html`<section
    class="evidence-section"
    data-shared-run-panel="evidence"
    data-testid=${testId}
    tabindex="-1"
  >
    <p role="status">${message}</p>
  </section>`;
}

export function renderRunDetailEvidence(host: RunDetailHost, run: Run) {
  const pin = linkedRunEvidencePin(run);
  if (pin) {
    const state = evaluatePinnedSnapshot(
      host,
      pin,
      'The pinned evidence snapshot could not be loaded.',
    );
    if (state.status === 'unavailable') {
      return renderPinnedEvidenceStatus('pinned-evidence-unavailable', state.reason);
    }
    if (state.status === 'mismatch') {
      return renderPinnedEvidenceStatus(
        'pinned-evidence-unavailable',
        'The loaded evidence snapshot does not match the pinned bundle.',
      );
    }
    if (state.status === 'loading') {
      return renderPinnedEvidenceStatus(
        state.failure ? 'pinned-evidence-unavailable' : 'pinned-evidence-loading',
        state.failure ?? 'Loading pinned evidence snapshot…',
      );
    }
  }
  const model = host.evidenceModel;
  const ctx = {
    ...buildRunEvidenceContext(host, run),
    suppressCurrentRunResults: isPinnedToHistoricalSnapshot(run, pin),
  };
  if (model?.flow) {
    ctx.composedEvidence = html`<composed-evidence-view
      .view=${runEvidenceView(model)}
      .runId=${run.id}
      .resolveUrl=${host._composedEvidenceUrl}
    ></composed-evidence-view>`;
  }
  return renderRunEvidence(run, ctx, false);
}

function renderPinnedArtifactExplorer(
  host: RunDetailHost,
  run: Run,
  pin: NonNullable<LinkedEvidencePin>,
) {
  const state = evaluatePinnedSnapshot(
    host,
    pin,
    'The pinned artifact snapshot could not be loaded.',
  );
  if (state.status === 'unavailable') {
    return renderRunArtifactExplorer(run, {
      artifactUrl: artifactUrlForRun,
      onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event),
      syncError: null,
      unavailableReason: state.reason,
    });
  }
  if (state.status === 'mismatch') {
    return renderRunArtifactExplorer(run, {
      artifactUrl: artifactUrlForRun,
      onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event),
      syncError: null,
      unavailableReason: 'The loaded artifact snapshot does not match the pinned bundle.',
    });
  }
  if (state.status === 'loading') {
    return renderRunArtifactExplorer(run, {
      artifactUrl: artifactUrlForRun,
      onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event),
      syncError: null,
      loading: !state.failure,
      unavailableReason: state.failure,
    });
  }
  if (pin.status === 'unavailable') return null;
  const pinnedArtifacts = buildPinnedManifestArtifacts(host, run, pin, {
    includeReadyDiffMeta: true,
  });
  const diffRequested = runDetailRequestsDiffTab(location.hash);
  const hasDiff = pinnedArtifacts.some((artifact) => isWorkspaceDiffArtifact(artifact));
  const pinnedArtifactUrl = createPinnedArtifactUrlResolver(
    state.pinnedDigest,
    state.pinnedDecisionId,
  );
  return renderRunArtifactExplorer(run, {
    artifactUrl: pinnedArtifactUrl,
    onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event, pinnedArtifactUrl),
    syncError: null,
    artifacts: pinnedArtifacts,
    artifactView: artifactBrowserRouteView(host),
    onArtifactViewChange: (change) => changeArtifactBrowserView(host, change),
    unavailableReason:
      diffRequested && !hasDiff ? 'The pinned snapshot does not include a diff artifact.' : null,
    emptyMessage: 'No files in the pinned snapshot.',
  });
}

export function renderRunDetailArtifactExplorer(host: RunDetailHost, run: Run) {
  const pin = linkedRunEvidencePin(run);
  if (pin) return renderPinnedArtifactExplorer(host, run, pin);
  return renderRunArtifactExplorer(run, {
    artifactUrl: artifactUrlForRun,
    onEvidenceArtifactClick: (event) => onEvidenceArtifactClick(host, event),
    syncError: host._artifactSyncError,
    artifactView: artifactBrowserRouteView(host),
    onArtifactViewChange: (change) => changeArtifactBrowserView(host, change),
  });
}

export function renderRunDetailInteractivePackets(host: RunDetailHost, run: Run) {
  const artifacts = collectRunInteractivePacketArtifacts(run);
  if (artifacts.length === 0) return null;
  return html`
    <interactive-operator-packets
      .runId=${run.id}
      .slotId=${run.slotId}
      .decisions=${run.decisions}
      .artifacts=${artifacts}
      .artifactTextLoader=${host.mockData ? host.mockArtifactTextLoader : null}
    ></interactive-operator-packets>
  `;
}
