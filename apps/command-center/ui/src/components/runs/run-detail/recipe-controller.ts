import {
  Methods,
  type Run,
  type RunRecipeRunsForRunParams,
  type RunRecipeRunsForRunResult,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';
import { pendingOutputReview } from '@farmslot/review-dispatch';

import { evidenceReviewerViewFromHash } from '../../shared/evidence-reviewer-url-state.js';
import {
  firstAvailableRecipeRunId,
  replayedRecipeRunId,
} from '../../shared/recipe-run-selection-model.js';
import { readFailureText } from '../../shared/resource-query-controller.js';
import type { RecipeCompleteDetail } from '../../workspace/recipe-output-panel.js';
import {
  type ComposedEvidencePosition,
  composedEvidencePositionFromHash,
  composedEvidenceRecipeGroup,
} from '../composed-evidence-model.js';
import {
  linkedRunEvidencePin,
  runMountsPublicationGate,
} from '../run-detail-decision-renderers.js';
import { runDetailDesiredRecipeRunId } from '../run-detail-model.js';
import { isRunDetailHashForRun } from '../run-detail-url-state.js';

import type { RunDetailHost } from './types.js';

export function resetRecipeRuns(host: RunDetailHost): void {
  host._recipeRequestedId = '';
  host._restoredRecipeCall = '';
  host._linkRecipeOverride = '';
  host._pendingRecipeReplay = '';
  host.recipeQuery.setQuery(undefined);
  host._recipeRuns = [];
  host.evidenceModel = null;
  host._recordedEvidence = undefined;
  host._evidenceTaskRelative = true;
  host._evidenceGroupId = null;
  host._evidenceServedGroupId = null;
  host._selectedRecipeRunId = '';
}

export function bindRecipeRuns(host: RunDetailHost, run: Run): void {
  const pin = linkedRunEvidencePin(run);
  if (pin?.status === 'unavailable' || (pin?.status === 'review' && !pin.bundleDigest)) {
    host.recipeQuery.setQuery(undefined);
    host._recipeRuns = [];
    host._recordedEvidence = {
      artifactPrefix: 'artifacts/',
      contractVersion: run.recordedEvidenceContractVersion ?? 0,
      errors: [
        pin.status === 'unavailable'
          ? pin.reason
          : 'The pinned review snapshot has no retained artifact bundle.',
      ],
    };
    return;
  }
  const outputDecision =
    pin?.status === 'output-review'
      ? pin.decision
      : pin?.status === 'ready' || pin?.status === 'review' || pin?.status === 'run-output'
        ? undefined
        : pendingOutputReview(run);
  const readyDecision = pin?.status === 'ready' ? pin.decision : undefined;
  const recipeRunId = host._recipeRequestedId;
  const recordedRecipeRunId = host._recipeRuns.find(
    (group) => group.id === recipeRunId,
  )?.recipeRunId;
  const params: RunRecipeRunsForRunParams = {
    runId: run.id,
    includeRecordedEvidence: true,
    ...(recipeRunId ? { recipeRunId } : {}),
    ...(pin?.bundleDigest ? { bundleDigest: pin.bundleDigest } : {}),
    // Only `output-review` and `ready` decisions carry frozen recorded-evidence packages;
    // retained `review` decisions read their recorded recipes via `bundleDigest` above.
    ...(outputDecision
      ? {
          decisionId: outputDecision.id,
          ...(recordedRecipeRunId ? { recordedRecipeRunId } : {}),
          evidenceSnapshotHash: outputDecision.payload.manifestDigest,
        }
      : readyDecision
        ? {
            decisionId: readyDecision.id,
            ...(recordedRecipeRunId ? { recordedRecipeRunId } : {}),
            evidenceSnapshotHash:
              readyDecision.payload?.kind === 'ready'
                ? readyDecision.payload.prPackage?.packageHash
                : undefined,
          }
        : {}),
  };
  host.recipeQuery.setQuery(resourceQuery(Methods.RUN_RECIPE_RUNS_FOR_RUN, params));
}

function clearStaleLinkRecipeOverride(host: RunDetailHost, run: Run): boolean {
  const stillSelected = host._recipeRequestedId === host._linkRecipeOverride;
  host._linkRecipeOverride = '';
  host._restoredRecipeCall = '';
  if (!stillSelected) return false;
  host._recipeRequestedId = '';
  host._selectedRecipeRunId = '';
  host._evidenceGroupId = null;
  host._evidenceServedGroupId = null;
  host._recordedEvidence = undefined;
  host._bindRecipeRuns(run);
  return true;
}

function rebindRecipeRunSelection(
  host: RunDetailHost,
  run: Run,
  recipeRunId: string,
  asLinkOverride: boolean,
): void {
  if (asLinkOverride) host._linkRecipeOverride = recipeRunId;
  host._recipeRequestedId = recipeRunId;
  host._selectedRecipeRunId = recipeRunId;
  host._recordedEvidence = undefined;
  host._bindRecipeRuns(run);
}

function recipeCallGroup(
  host: RunDetailHost,
  position: ComposedEvidencePosition | null,
  result: RunRecipeRunsForRunResult,
): string | undefined {
  const key = position ? JSON.stringify(position) : '';
  if (!key) host._restoredRecipeCall = '';
  if (key === host._restoredRecipeCall) return undefined;
  const group = composedEvidenceRecipeGroup(
    result.recipeRuns,
    position,
    result.selectedRecipeRunId,
  );
  if (group) host._restoredRecipeCall = key;
  return group;
}

function resolveRecipeHashTargets(run: Run | null, hasOutputDecision: boolean) {
  if (!run || hasOutputDecision) return { position: null, reviewGroup: undefined };
  const position = composedEvidencePositionFromHash(run.id, location.hash);
  const reviewGroup =
    !runMountsPublicationGate(run) && isRunDetailHashForRun(run.id)
      ? evidenceReviewerViewFromHash()?.recipeGroupId
      : undefined;
  return { position, reviewGroup };
}

function clearMissingRecipeObservation(
  host: RunDetailHost,
  run: Run | null,
  failure: string | undefined,
): void {
  host._recipeRuns = [];
  host._recordedEvidence =
    run && failure
      ? {
          artifactPrefix: 'artifacts/',
          contractVersion: run.recordedEvidenceContractVersion ?? 0,
          errors: [failure],
        }
      : undefined;
  host._evidenceGroupId = null;
  host._evidenceServedGroupId = null;
  host._evidenceTaskRelative = true;
}

function shouldFallbackSelectedRecipe(
  host: RunDetailHost,
  hasOutputDecision: boolean,
  selectedRecipeRunId: string | null,
): selectedRecipeRunId is string {
  return Boolean(
    !hasOutputDecision &&
    host._recipeRequestedId &&
    selectedRecipeRunId &&
    host._recipeRequestedId !== selectedRecipeRunId,
  );
}

/**
 * The attempt this read's evidence came from. A decision read names no selection, because its
 * media is task-relative, so ask for no other attempt than the one it already served.
 */
function servedRecipeGroupId(
  host: RunDetailHost,
  { recipeRuns, recordedEvidence, selectedRecipeRunId }: RunRecipeRunsForRunResult,
): string | null {
  if (selectedRecipeRunId || !recordedEvidence) return selectedRecipeRunId;
  const attempt = recordedEvidence.input?.claims?.recipeRunId;
  const served =
    (attempt && recipeRuns.find((group) => group.recipeRunId === attempt)?.id) ||
    recipeRuns.find((group) => group.id === host._recipeRequestedId)?.id;
  return served || firstAvailableRecipeRunId(recipeRuns) || null;
}

export function acceptRecipeObservation(
  host: RunDetailHost,
  state: ResourceQueryState<RunRecipeRunsForRunResult>,
): void {
  const run = host.run;
  const outputDecision = run ? pendingOutputReview(run) : undefined;
  const { position, reviewGroup } = resolveRecipeHashTargets(run, Boolean(outputDecision));
  if (run && !position && !reviewGroup && host._linkRecipeOverride) {
    if (clearStaleLinkRecipeOverride(host, run)) return;
  }
  const result = host.recipeQuery.belongsToWorkspace ? state.data : undefined;
  if (!run || !result) {
    clearMissingRecipeObservation(host, run, readFailureText(host.recipeQuery, host._now));
    return;
  }
  host._recipeRuns = result.recipeRuns;
  if (shouldFallbackSelectedRecipe(host, Boolean(outputDecision), result.selectedRecipeRunId)) {
    // A removed preference falls back through another canonical query, so its
    // hint error never replaces the retained package that remains readable.
    rebindRecipeRunSelection(host, run, result.selectedRecipeRunId, false);
    return;
  }
  const linkedGroup = reviewGroup
    ? result.recipeRuns.find((group) => group.id === reviewGroup)?.id
    : recipeCallGroup(host, position, result);
  if (linkedGroup && linkedGroup !== result.selectedRecipeRunId) {
    rebindRecipeRunSelection(host, run, linkedGroup, true);
    return;
  }
  host._recordedEvidence = result.recordedEvidence;
  host._evidenceGroupId = result.selectedRecipeRunId;
  const served = servedRecipeGroupId(host, result);
  host._evidenceServedGroupId = served;
  host._evidenceTaskRelative = Boolean(outputDecision) || !result.recordedEvidence?.input;
  const replayed = replayedRecipeRunId(result.recipeRuns, host._pendingRecipeReplay);
  const desired = runDetailDesiredRecipeRunId({
    recipeRuns: result.recipeRuns,
    pendingRecipeRunId: replayed ?? '',
    // Only an attempt someone asked for outlives a read; the automatic one follows the pointer.
    currentRecipeRunId: host._recipeRequestedId,
    gatewaySelectedRecipeRunId: served,
  });
  host._selectedRecipeRunId = desired;
  if (replayed) host._pendingRecipeReplay = '';
  if (desired && desired !== served) {
    host._recipeRequestedId = desired;
    host._bindRecipeRuns(run);
  }
}

export function handleRecipeRunArtifacts(
  host: RunDetailHost,
  run: Run,
  detail: RecipeCompleteDetail,
): void {
  if (detail.requestId) host._pendingRecipeReplay = detail.requestId;
  // Acquisition publishes the artifacts key. Keep the requested selection until
  // that query observes the new group instead of guessing a mirror delay.
  host._bindRecipeRuns(run);
}
