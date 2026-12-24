import type { Run } from '@farmslot/protocol';

import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { hashParams, navigateHash } from '../../../utils/url-state.js';
import {
  type ArtifactBrowserView,
  type ArtifactBrowserViewChange,
  hasArtifactBrowserView,
} from '../../shared/artifact-browser-model.js';
import { runMirrorRefreshUnavailableReason } from '../../shared/run-mirror-refresh.js';
import { isWorkspaceDiffArtifact } from '../../workspace/workspace-artifacts.js';
import { liveArtifactRefreshActive } from '../run-artifact-live-refresh.js';
import {
  linkedRunEvidencePin,
  runMountsPublicationGate,
} from '../run-detail-decision-renderers.js';
import { runDetailPanelOpen, toggleRunDetailPanel } from '../run-detail-panels.js';
import {
  artifactBrowserViewFromRunDetailHash,
  isRunDetailHashForRun,
  liveRunDiffRedirectHash,
  runDetailArtifactBrowserHash,
  runDetailRequestsDiffTab,
  runDetailStepHash,
  selectedStepNameFromRunDetailHash,
} from '../run-detail-url-state.js';
import { publicationReviewStepForName, runHasTaskSource } from '../run-pipeline-model.js';
import { collectRunEvidenceArtifacts } from '../run-utils.js';
import { runWorkerPanelOpen } from '../run-worker-panel-preferences.js';

import { applyEvidenceArtifactFromHash } from './evidence-hash-controller.js';
import { readyReviewSnapshotOf } from './pinned-snapshot.js';
import { recipePanelOpen } from './recipe-evidence-controller.js';
import { loadSelectedStepProgress } from './sync-controller.js';
import type { RunDetailHost } from './types.js';

export function defaultDiffArtifactPath(host: RunDetailHost, run: Run): string | null {
  if (host._defaultDiffPathCache?.run === run && host._defaultDiffPathCache.output === run.output) {
    return host._defaultDiffPathCache.path;
  }
  const path =
    collectRunEvidenceArtifacts(run).find((artifact) => isWorkspaceDiffArtifact(artifact))?.path ??
    null;
  host._defaultDiffPathCache = { run, output: run.output, path };
  return path;
}

export function artifactBrowserRouteView(host: RunDetailHost): ArtifactBrowserView {
  const hash = location.hash;
  const base = artifactBrowserViewFromRunDetailHash(hash);
  const pin = host.run ? linkedRunEvidencePin(host.run, hash) : undefined;
  const pinnedPublicationGate = pin?.status === 'ready';
  const defaultDiffView =
    !hasArtifactBrowserView(base) &&
    runDetailRequestsDiffTab(hash) &&
    pin?.status !== 'unavailable' &&
    Boolean(host.run && (!runMountsPublicationGate(host.run) || pinnedPublicationGate));
  const pinnedManifest = host._recordedEvidence?.report?.artifactManifest;
  const readyReviewDiffPath = readyReviewSnapshotOf(pin)?.diffPath ?? null;
  const defaultDiffPath =
    defaultDiffView && host.run
      ? pin
        ? (readyReviewDiffPath ??
          pinnedManifest?.find((artifact) => isWorkspaceDiffArtifact(artifact))?.path ??
          null)
        : defaultDiffArtifactPath(host, host.run)
      : null;
  const key = `${hash}::${defaultDiffView ? '1' : '0'}::${defaultDiffPath ?? ''}`;
  if (host._artifactBrowserCache?.key !== key) {
    host._artifactBrowserCache = {
      key,
      view: defaultDiffView
        ? artifactBrowserViewFromRunDetailHash(hash, { defaultDiffView: true, defaultDiffPath })
        : base,
    };
  }
  return host._artifactBrowserCache.view;
}

export function artifactPanelOpen(host: RunDetailHost): boolean {
  return (
    hasArtifactBrowserView(artifactBrowserRouteView(host)) || runDetailPanelOpen('run-artifacts')
  );
}

export function changeArtifactBrowserView(
  host: RunDetailHost,
  { view, replace }: ArtifactBrowserViewChange,
  keepOpen = true,
): void {
  // A direct interaction is already in the panel; keep the search field's focus.
  host._artifactBrowserFocusedRun = host.runId;
  if (keepOpen && !runDetailPanelOpen('run-artifacts')) toggleRunDetailPanel('run-artifacts');
  const panel = hashParams().get('panel');
  if (panel === 'timeline' || panel === 'evidence') {
    host._sharedPanelFocusKey = `${host.runId}:${panel}`;
  }
  const hash = runDetailArtifactBrowserHash(host.runId, view);
  if (hash === location.hash) return;
  // Like the Runs filter writer, keep our own update out of navigation-focus handling.
  navigateHash(hash, replace ? 'replace' : 'push', history.state);
  host.requestUpdate();
}

/** Sync the open explorer's mirror while the run works; never while it is collapsed or snapshot-pinned. */
export function syncLiveArtifacts(host: RunDetailHost): void {
  const run = host.run?.id === host.runId ? host.run : null;
  const pinnedSnapshot = Boolean(run && linkedRunEvidencePin(run));
  host._liveArtifacts.update({
    runId: host.runId,
    active: !pinnedSnapshot && liveArtifactRefreshActive(run),
    open: artifactPanelOpen(host),
    unavailable:
      host.mockData ||
      !run ||
      pinnedSnapshot ||
      !runHasTaskSource(run) ||
      Boolean(runMirrorRefreshUnavailableReason(run, host._fleetSlots)),
  });
}

export function focusSharedPanel(host: RunDetailHost): void {
  if (!host.run || !isRunDetailHashForRun(host.run.id)) return;
  const hash = location.hash;
  if (
    !runMountsPublicationGate(host.run) &&
    runDetailRequestsDiffTab(hash) &&
    !hasArtifactBrowserView(artifactBrowserViewFromRunDetailHash(hash))
  ) {
    const slotDiffHash = liveRunDiffRedirectHash(
      host.run,
      hash,
      Boolean(defaultDiffArtifactPath(host, host.run)),
    );
    if (slotDiffHash && slotDiffHash !== hash) {
      navigateHash(slotDiffHash, 'replace-route');
      return;
    }
  }
  if (hasArtifactBrowserView(artifactBrowserRouteView(host))) {
    if (host._artifactBrowserFocusedRun === host.run.id) return;
    const target = host.renderRoot.querySelector('[data-panel="run-artifacts"]');
    if (!(target instanceof HTMLElement) || !target.getBoundingClientRect().height) return;
    host._artifactBrowserFocusedRun = host.run.id;
    target.scrollIntoView({ block: 'start' });
    return;
  }
  host._artifactBrowserFocusedRun = '';
  const panel = hashParams().get('panel');
  if (panel !== 'timeline' && panel !== 'evidence') return;
  const key = `${host.run.id}:${panel}`;
  if (key === host._sharedPanelFocusKey) return;
  const recipe =
    panel === 'evidence' && recipePanelOpen(host.run.id) && !linkedRunEvidencePin(host.run);
  const target = host.renderRoot.querySelector(
    `[data-shared-run-panel="${recipe ? 'recipe' : panel}"]`,
  );
  if (!(target instanceof HTMLElement) || !target.getBoundingClientRect().height) return;
  // Before it has its content, the page is too short to bring the last panel to the top.
  if (recipe && !target.querySelector('run-recipe-evidence')?.settled) return;
  host._sharedPanelFocusKey = key;
  target.scrollIntoView({ block: 'start' });
  target.focus({ preventScroll: true });
}

export function handleRunDetailHashChange(host: RunDetailHost): void {
  if (!isRunDetailHashForRun(host.runId)) return;
  host._showTerminal = runWorkerPanelOpen(getResourceWorkspaceKey(), host.runId, 'terminal');
  host._showNativeHistory = runWorkerPanelOpen(
    getResourceWorkspaceKey(),
    host.runId,
    'conversation',
  );
  if (host.run) host._bindRecipeRuns(host.run);
  host._acceptRecipeObservation(host._recipeObservation);
  applySelectedStepFromHash(host);
  applyEvidenceArtifactFromHash(host);
  host._sharedPanelFocusKey = '';
  host.requestUpdate();
}

export function applySelectedStepFromHash(host: RunDetailHost): void {
  if (!host.run) return;
  const stepName = selectedStepNameFromRunDetailHash();
  if (!stepName) {
    host.selectedStep = null;
    loadSelectedStepProgress(host);
    return;
  }
  host.selectedStep =
    host.run.steps.find((s) => s.name === stepName) ??
    publicationReviewStepForName(host.run, stepName);
  loadSelectedStepProgress(host);
}

export function syncSelectedStepToHash(host: RunDetailHost): void {
  if (host._suppressHashSync) return;
  const stepName = host.selectedStep?.name;
  const next = runDetailStepHash(host.runId, stepName ?? null);
  if (location.hash !== next) {
    host._suppressHashSync = true;
    navigateHash(next);
    queueMicrotask(() => {
      host._suppressHashSync = false;
    });
  }
}
