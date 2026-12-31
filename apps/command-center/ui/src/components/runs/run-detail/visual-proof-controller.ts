import { nothing } from 'lit';

import type { FamilyObservabilityArtifact, Run } from '@farmslot/protocol';
import { type RunVisualEvidence, type RunVisualPair } from '@farmslot/review-dispatch';

import { navigateHash } from '../../../utils/url-state.js';
import { pickRecipeEvidence, readRecipeEvidence } from '../../recipe/recipe-evidence-url-state.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';
import { runDetailPanelOpen, toggleRunDetailPanel } from '../run-detail-panels.js';
import { runDetailRecipeEvidenceHash } from '../run-detail-url-state.js';
import { runScreenshotCaptions } from '../run-screenshot-captions.js';
import { collectRunEvidenceArtifacts } from '../run-utils.js';
import { renderRunVisualProof, type RunDetailVisual } from '../run-visual-proof.js';

import { artifactUrlForRun, onEvidenceArtifactClick } from './evidence-lightbox-controller.js';
import { buildComparisonContext } from './evidence-review-controller.js';
import {
  buildPinnedManifestArtifacts,
  createPinnedArtifactUrlResolver,
  evaluatePinnedSnapshot,
  snapshotPinKey,
} from './pinned-snapshot.js';
import type { RunDetailHost } from './types.js';
import {
  type PinnedUrl,
  reviewedCaptures,
  visualEvidenceFor,
  visualUrl,
} from './visual-evidence-selection.js';

type Evidence = RunVisualEvidence<FamilyObservabilityArtifact>;

/** The run's own capture opens among its others; an attempt's opens in that attempt's viewer. */
function openVisual(
  host: RunDetailHost,
  run: Run,
  evidence: Evidence,
  visual: RunDetailVisual,
  urlOf: (visual: RunDetailVisual) => string,
): void {
  if (visual.source === 'recipe') {
    const selection = pickRecipeEvidence(readRecipeEvidence(new URLSearchParams()), {
      attempt: visual.group.id,
      artifact: visual.artifact.path,
    });
    navigateHash(
      runDetailRecipeEvidenceHash(run.id, { ...selection, viewerOpen: true }),
      'replace',
    );
    host.requestUpdate();
    return;
  }
  const urls = new Map(
    evidence.visuals.flatMap((each) =>
      each.source === 'run' ? [[each.artifact, urlOf(each)] as const] : [],
    ),
  );
  const artifacts = [...urls.keys()];
  const index = artifacts.indexOf(visual.artifact);
  onEvidenceArtifactClick(
    host,
    new CustomEvent('step-artifact-click', { detail: { artifacts, index } }),
    (artifact) => urls.get(artifact) ?? artifactUrlForRun(artifact),
  );
}

/** A pair opens as its side does in the acceptance comparison: in the criterion's review. */
function openPair(
  host: RunDetailHost,
  pair: RunVisualPair<FamilyObservabilityArtifact>,
  visual: RunDetailVisual,
  fallback: () => void,
): void {
  const comparison = buildComparisonContext(host);
  const row = comparison?.model.comparisons.find(({ claim }) => claim.id === pair.claimId);
  const media = visual === pair.after ? row?.selectedAfter : row?.selectedBefore;
  if (comparison && media) comparison.openMedia(media);
  else fallback();
}

export function renderRunDetailVisualProof(host: RunDetailHost, run: Run): unknown {
  const pin = linkedRunEvidencePin(run);
  let pinnedUrl: PinnedUrl | undefined;
  let evidence: Evidence;
  if (pin) {
    const state = evaluatePinnedSnapshot(host, pin, '');
    // The evidence panel says why a pinned snapshot is not on screen.
    if (state.status !== 'ready' || pin.status === 'unavailable') return nothing;
    pinnedUrl = createPinnedArtifactUrlResolver(state.pinnedDigest, state.pinnedDecisionId);
    evidence = visualEvidenceFor(
      host,
      [run, host._recordedEvidence, snapshotPinKey(pin)],
      () => reviewedCaptures(buildPinnedManifestArtifacts(host, run, pin), pin),
      true,
    );
  } else evidence = visualEvidenceFor(host, [run], () => collectRunEvidenceArtifacts(run));
  const urlOf = (visual: RunDetailVisual) => visualUrl(run.id, visual, pinnedUrl);
  const open = (visual: RunDetailVisual) => openVisual(host, run, evidence, visual, urlOf);
  return renderRunVisualProof({
    evidence,
    loading: host._recipeObservation.status === 'loading' && !host._recipeObservation.data,
    expanded: runDetailPanelOpen('run-visual-proof'),
    onToggleExpanded: () => {
      toggleRunDetailPanel('run-visual-proof');
      host.requestUpdate();
    },
    url: urlOf,
    captions: runScreenshotCaptions(host.evidenceModel, host._recordedEvidence),
    open,
    openPair: (pair, visual) => openPair(host, pair, visual, () => open(visual)),
  });
}
