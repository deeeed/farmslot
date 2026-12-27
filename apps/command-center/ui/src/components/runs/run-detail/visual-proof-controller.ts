import { nothing } from 'lit';

import type { FamilyObservabilityArtifact, Run } from '@farmslot/protocol';
import {
  type RunVisualEvidence,
  type RunVisualPair,
  selectRunVisualEvidence,
} from '@farmslot/review-dispatch';

import { navigateHash } from '../../../utils/url-state.js';
import { runAcceptanceCriterionEvidence } from '../../progress-tracker/acceptance-panel.js';
import { pickRecipeEvidence, readRecipeEvidence } from '../../recipe/recipe-evidence-url-state.js';
import { recipeRunArtifactUrl } from '../../workspace/workspace-artifacts.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';
import { runDetailPanelOpen, toggleRunDetailPanel } from '../run-detail-panels.js';
import { runDetailRecipeEvidenceHash } from '../run-detail-url-state.js';
import { collectRunEvidenceArtifacts } from '../run-utils.js';
import { renderRunVisualProof, type RunDetailVisual } from '../run-visual-proof.js';

import {
  artifactUrlForRun,
  onEvidenceArtifactClick,
  openAcceptanceEvidence,
} from './evidence-lightbox-controller.js';
import {
  buildPinnedManifestArtifacts,
  createPinnedArtifactUrlResolver,
  evaluatePinnedSnapshot,
} from './pinned-snapshot.js';
import type { RunDetailHost } from './types.js';

type Evidence = RunVisualEvidence<FamilyObservabilityArtifact>;
type FileUrl = (artifact: FamilyObservabilityArtifact) => string;

/** Run detail renders on every progress event; the captures change only with these. */
const selected = new WeakMap<RunDetailHost, { inputs: readonly unknown[]; evidence: Evidence }>();

function visualEvidenceFor(
  host: RunDetailHost,
  inputs: readonly unknown[],
  artifacts: () => readonly FamilyObservabilityArtifact[],
): Evidence {
  const key = [...inputs, host._recipeRuns, host._evidenceGroupId, host.evidenceModel];
  const held = selected.get(host);
  if (held && key.every((value, index) => value === held.inputs[index])) return held.evidence;
  const evidence = selectRunVisualEvidence({
    runArtifacts: artifacts(),
    recipeRuns: host._recipeRuns,
    selectedRecipeRunId: host._evidenceGroupId,
    model: host.evidenceModel,
  });
  selected.set(host, { inputs: key, evidence });
  return evidence;
}

/** The run's own capture opens among its others; an attempt's opens in that attempt's viewer. */
function openVisual(
  host: RunDetailHost,
  run: Run,
  evidence: Evidence,
  visual: RunDetailVisual,
  fileUrl: FileUrl,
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
  const artifacts = evidence.visuals.flatMap((each) =>
    each.source === 'run' ? [each.artifact] : [],
  );
  const index = artifacts.indexOf(visual.artifact);
  onEvidenceArtifactClick(
    host,
    new CustomEvent('step-artifact-click', { detail: { artifacts, index } }),
    fileUrl,
  );
}

/** A criterion's review compares its pair; without that review the capture opens on its own. */
function openPair(
  host: RunDetailHost,
  pair: RunVisualPair<FamilyObservabilityArtifact>,
  visual: RunDetailVisual,
  fallback: () => void,
): void {
  const row = runAcceptanceCriterionEvidence(host).find(({ id }) => id === pair.claimId);
  const criterion = host.evidenceModel?.claims.find(({ id }) => id === pair.claimId);
  const path = visual === pair.after ? pair.modelPaths.after : pair.modelPaths.before;
  const index = row?.evidence.indexOf(path) ?? -1;
  if (!row || !criterion || index < 0) {
    fallback();
    return;
  }
  openAcceptanceEvidence(host, {
    criterion,
    evidence: row.evidence,
    index,
    evidenceModel: host.evidenceModel ?? undefined,
  });
}

export function renderRunDetailVisualProof(host: RunDetailHost, run: Run): unknown {
  const pin = linkedRunEvidencePin(run);
  let fileUrl: FileUrl = artifactUrlForRun;
  let evidence: Evidence;
  if (pin) {
    const state = evaluatePinnedSnapshot(host, pin, '');
    // The evidence panel says why a pinned snapshot is not on screen.
    if (state.status !== 'ready' || pin.status === 'unavailable') return nothing;
    fileUrl = createPinnedArtifactUrlResolver(state.pinnedDigest, state.pinnedDecisionId);
    evidence = visualEvidenceFor(host, [run, host._recordedEvidence, state.pinnedDigest], () =>
      buildPinnedManifestArtifacts(host, run, pin),
    );
  } else evidence = visualEvidenceFor(host, [run], () => collectRunEvidenceArtifacts(run));
  const open = (visual: RunDetailVisual) => openVisual(host, run, evidence, visual, fileUrl);
  return renderRunVisualProof({
    evidence,
    loading: host._recipeObservation.status === 'loading' && !host._recipeObservation.data,
    expanded: runDetailPanelOpen('run-visual-proof'),
    onToggleExpanded: () => {
      toggleRunDetailPanel('run-visual-proof');
      host.requestUpdate();
    },
    url: (visual) =>
      visual.source === 'run'
        ? fileUrl(visual.artifact)
        : recipeRunArtifactUrl(run.id, visual.group, visual.artifact),
    open,
    openPair: (pair, visual) => openPair(host, pair, visual, () => open(visual)),
  });
}
