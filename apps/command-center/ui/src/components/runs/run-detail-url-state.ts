import { isTerminalRunStatus, type Run } from '@farmslot/protocol';
import {
  ARTIFACT_BROWSER_PARAMS,
  RECIPE_EVIDENCE_PARAMS,
} from '@farmslot/protocol/surfaces/view-links';

import { isRunInventoryHash, runInventoryHash } from '../../utils/run-inventory-hash.js';
import { buildHash, type HashRouteState, parseHashRoute } from '../../utils/url-state.js';
import {
  readRecipeEvidence,
  type RecipeEvidenceSelection,
  writeRecipeEvidence,
} from '../recipe/recipe-evidence-url-state.js';
import {
  type ArtifactBrowserView,
  hasArtifactBrowserView,
} from '../shared/artifact-browser-model.js';
import type { LightboxItem } from '../shared/media-lightbox-types.js';
import { slotTool } from '../slot-view/slot-view-tabs.js';
import { slotViewHash } from '../slot-view/slot-view-url-state.js';
import { ARTIFACT_TYPES, type ArtifactType } from '../workspace/workspace-artifacts.js';

export interface RunDetailArtifactSelection {
  artifactRun: string | null;
  artifact: string | null;
  /** Which viewer opened the artifact; `step` means the step inspector owns it. */
  artifactView: string | null;
  /** The acceptance criterion whose evidence the lightbox was stepping through. */
  artifactAc: string | null;
}

const STEP_PARAM = 'step';
const [
  BROWSER_QUERY,
  BROWSER_TYPES,
  BROWSER_FILE,
  BROWSER_PREVIEW,
  BROWSER_SEARCH,
  BROWSER_CONTENT,
  BROWSER_LINE,
  BROWSER_BUNDLE,
  BROWSER_SHA,
] = ARTIFACT_BROWSER_PARAMS;

export interface RunDetailArtifactBrowserOptions {
  /** When true, `#run/<id>?tab=diff` opens the artifact explorer filtered to diff artifacts outside publication gates. */
  defaultDiffView?: boolean;
  /** Optional first diff artifact path to pre-select when opening via `?tab=diff`. */
  defaultDiffPath?: string | null;
}

export function runDetailRequestsDiffTab(hash: string = location.hash): boolean {
  return parseHashRoute(hash).params.get('tab') === 'diff';
}

/**
 * When `#run/<id>?tab=diff` targets an active run with a bound slot before any mirrored diff
 * artifact exists, route to the run-bound live slot diff viewer instead of an empty artifact list.
 * Never redirect pinned snapshot links (`snapshotDecision` / `snapshotBundle` / `reviewDecision` / `artifactBundle`)
 * to live slot diffs.
 */
export function liveRunDiffRedirectHash(
  run: Pick<Run, 'id' | 'status' | 'slotId'>,
  hash: string,
  hasMirroredDiffArtifact: boolean,
): string | null {
  const { params } = parseHashRoute(hash);
  if (
    isTerminalRunStatus(run.status) ||
    !run.slotId ||
    hasMirroredDiffArtifact ||
    params.has('snapshotDecision') ||
    params.has('snapshotBundle') ||
    params.has('reviewDecision') ||
    params.has('artifactBundle') ||
    !runDetailRequestsDiffTab(hash) ||
    hasArtifactBrowserView(artifactBrowserViewFromRunDetailHash(hash))
  ) {
    return null;
  }
  return slotViewHash({ slotId: run.slotId, shown: [slotTool('branch')], runId: run.id });
}

export function artifactBrowserViewFromRunDetailHash(
  hash: string = location.hash,
  options: RunDetailArtifactBrowserOptions = {},
): ArtifactBrowserView {
  const { params } = parseHashRoute(hash);
  const path = params.get(BROWSER_FILE) || null;
  const requestedTypes = new Set((params.get(BROWSER_TYPES) ?? '').split(','));
  const base: ArtifactBrowserView = {
    ...(params.get(BROWSER_SEARCH) === 'contents'
      ? { contentQuery: params.get(BROWSER_CONTENT) ?? '' }
      : {}),
    ...(Number.isSafeInteger(Number(params.get(BROWSER_LINE))) &&
    Number(params.get(BROWSER_LINE)) > 0
      ? { line: Number(params.get(BROWSER_LINE)) }
      : {}),
    ...(params.get(BROWSER_BUNDLE) ? { bundleDigest: params.get(BROWSER_BUNDLE)! } : {}),
    ...(params.get(BROWSER_SHA) ? { contentSha256: params.get(BROWSER_SHA)! } : {}),
    query: params.get(BROWSER_QUERY) ?? '',
    types: new Set(ARTIFACT_TYPES.filter((type) => requestedTypes.has(type))),
    path,
    preview: Boolean(path) && params.get(BROWSER_PREVIEW) !== 'closed',
  };
  if (options.defaultDiffView && params.get('tab') === 'diff' && !hasArtifactBrowserView(base)) {
    const diffPath = options.defaultDiffPath ?? null;
    return {
      ...base,
      types: new Set<ArtifactType>(['diff']),
      path: diffPath,
      preview: Boolean(diffPath) && params.get(BROWSER_PREVIEW) !== 'closed',
    };
  }
  return base;
}

export function runDetailArtifactBrowserHash(
  runId: string,
  view: ArtifactBrowserView,
  hash: string = location.hash,
): string {
  const { params } = parseHashRoute(hash);
  for (const [key, value] of [
    [BROWSER_SEARCH, view.contentQuery !== undefined ? 'contents' : undefined],
    [BROWSER_CONTENT, view.contentQuery],
    [BROWSER_LINE, view.line ? String(view.line) : undefined],
    [BROWSER_BUNDLE, view.bundleDigest],
    [BROWSER_SHA, view.contentSha256],
  ]) {
    if (value) params.set(key!, value);
    else params.delete(key!);
  }
  if (view.query) params.set(BROWSER_QUERY, view.query);
  else params.delete(BROWSER_QUERY);
  const types = ARTIFACT_TYPES.filter((type) => view.types.has(type));
  if (types.length) params.set(BROWSER_TYPES, types.join(','));
  else params.delete(BROWSER_TYPES);
  if (view.path) params.set(BROWSER_FILE, view.path);
  else params.delete(BROWSER_FILE);
  if (view.path && !view.preview) params.set(BROWSER_PREVIEW, 'closed');
  else params.delete(BROWSER_PREVIEW);
  // Clearing or switching away from the diff filter releases a `#run/<id>?tab=diff` fallback.
  if (!view.types.has('diff') && params.get('tab') === 'diff') params.delete('tab');
  return runDetailHash(runId, hash, params);
}
export const ARTIFACT_RUN_PARAM = 'artifactRun';
export const ARTIFACT_PARAM = 'artifact';
export const ARTIFACT_AC_PARAM = 'artifactAc';
/**
 * Marks an artifact the step inspector opened in its own viewer. Both viewers
 * share `artifactRun`/`artifact`, and run detail must not answer for a step
 * file it never listed.
 */
export const ARTIFACT_VIEW_PARAM = 'artifactView';
export const STEP_ARTIFACT_VIEW = 'step';
/** A criterion's file gallery, opened from the review; it stays in run detail. */
export const GALLERY_ARTIFACT_VIEW = 'gallery';

export function isRunDetailHashForRun(runId: string, hash: string = location.hash): boolean {
  const current = parseHashRoute(hash);
  return (
    current.route === runDetailRoute(runId) ||
    hostsRun(runId, current) ||
    (isRunInventoryHash(hash) && current.params.get('run') === runId)
  );
}

export function selectedStepNameFromRunDetailHash(hash: string = location.hash): string | null {
  const { params } = parseHashRoute(hash);
  return params.get(STEP_PARAM);
}

export function artifactSelectionFromRunDetailHash(
  hash: string = location.hash,
): RunDetailArtifactSelection {
  const { params } = parseHashRoute(hash);
  return {
    artifactRun: params.get(ARTIFACT_RUN_PARAM),
    artifact: params.get(ARTIFACT_PARAM),
    artifactView: params.get(ARTIFACT_VIEW_PARAM),
    artifactAc: params.get(ARTIFACT_AC_PARAM),
  };
}

export function runDetailStepHash(
  runId: string,
  stepName: string | null,
  hash: string = location.hash,
): string {
  const { params } = parseHashRoute(hash);
  // Choosing another step closes the file the last step had open. Only here:
  // back/forward lands on a URL whose step and file already belong together.
  if (
    params.get(ARTIFACT_VIEW_PARAM) === STEP_ARTIFACT_VIEW &&
    params.get(STEP_PARAM) !== stepName
  ) {
    params.delete(ARTIFACT_RUN_PARAM);
    params.delete(ARTIFACT_PARAM);
    params.delete(ARTIFACT_AC_PARAM);
    params.delete(ARTIFACT_VIEW_PARAM);
  }
  if (stepName) {
    params.set(STEP_PARAM, stepName);
  } else {
    params.delete(STEP_PARAM);
  }
  return runDetailHash(runId, hash, params);
}

export function runDetailEvidenceArtifactHash(
  runId: string,
  item: Pick<LightboxItem, 'path'> | null,
  hash: string = location.hash,
  /** Set when the lightbox steps through one acceptance criterion's evidence. */
  criterionId: string | null = null,
  /** Run detail's gallery of the criterion's files, rather than its review. */
  gallery = false,
): string {
  const { params } = parseHashRoute(hash);
  params.delete('artifactTrace');
  params.delete('artifactPhase');
  if (item) {
    params.set(ARTIFACT_RUN_PARAM, runId);
    params.set(ARTIFACT_PARAM, item.path);
  } else {
    params.delete(ARTIFACT_RUN_PARAM);
    params.delete(ARTIFACT_PARAM);
  }
  if (item && criterionId) params.set(ARTIFACT_AC_PARAM, criterionId);
  else params.delete(ARTIFACT_AC_PARAM);
  // Run detail's own viewer: never inherit the step inspector's claim.
  if (item && criterionId && gallery) params.set(ARTIFACT_VIEW_PARAM, GALLERY_ARTIFACT_VIEW);
  else params.delete(ARTIFACT_VIEW_PARAM);
  return runDetailHash(runId, hash, params);
}

/** What this run's address picks in its recipe evidence; another view's address picks nothing. */
export function recipeEvidenceFromRunDetailHash(
  runId: string,
  hash: string = location.hash,
): RecipeEvidenceSelection {
  return readRecipeEvidence(
    isRunDetailHashForRun(runId, hash) ? parseHashRoute(hash).params : new URLSearchParams(),
  );
}

export function runDetailRecipeEvidenceHash(
  runId: string,
  selection?: RecipeEvidenceSelection,
  hash: string = location.hash,
): string {
  return runDetailHash(runId, hash, writeRecipeEvidence(parseHashRoute(hash).params, selection));
}

/** What a person has open inside a run. `tab` and `file` are not here: other screens use them too. */
export const RUN_DETAIL_SELECTION_PARAMS = [
  'commentFile',
  'commentLine',
  'comment',
  'commentHead',
  'modal',
  'diffArtifact',
  'lightboxIndex',
  'lightboxRecipeRunId',
  'evidencePreview',
  'step',
  'subtasks',
  'stepDetails',
  'artifactRun',
  'artifact',
  ARTIFACT_AC_PARAM,
  ARTIFACT_VIEW_PARAM,
  'artifactTrace',
  'artifactPhase',
  'snapshotDecision',
  'snapshotBundle',
  ...ARTIFACT_BROWSER_PARAMS,
  ...RECIPE_EVIDENCE_PARAMS,
] as const;

/** Shell choices and run panels, which mean the same on a run's own page. */
const SHARED_VIEW_PARAMS = ['projects', 'machines', 'sidebarWidth', 'panels', 'round'];

/** Screens that open a run beside their own content, under `run`. */
const RUN_HOST_ROUTES = new Set(['plan', 'evals']);

function hostsRun(runId: string, { route, params }: HashRouteState): boolean {
  return RUN_HOST_ROUTES.has(route) && params.get('run') === runId;
}

export function standaloneRunDetailHash(runId: string, hash: string = location.hash): string {
  const current = parseHashRoute(hash);
  const { params } = current;
  if (hostsRun(runId, current)) {
    const kept = new Set<string>([...SHARED_VIEW_PARAMS, ...RUN_DETAIL_SELECTION_PARAMS]);
    for (const key of new Set(params.keys())) if (!kept.has(key)) params.delete(key);
  }
  params.delete('run');
  params.delete('kind');
  return buildHash(runDetailRoute(runId), params);
}

export function runInventoryHashFromDetail(hash: string = location.hash): string {
  const { params } = parseHashRoute(hash);
  for (const key of ['run', 'tab', 'file', ...RUN_DETAIL_SELECTION_PARAMS]) params.delete(key);
  return runInventoryHash(params);
}

/** A run opened beside another screen keeps that view; any other route lands on the run's page. */
function runDetailHash(runId: string, hash: string, params: URLSearchParams): string {
  if (isRunInventoryHash(hash)) return runInventoryHash(params);
  const current = parseHashRoute(hash);
  if (hostsRun(runId, current)) return buildHash(current.route, params);
  params.delete('run');
  return buildHash(runDetailRoute(runId), params);
}

function runDetailRoute(runId: string): string {
  return `run/${runId}`;
}
