import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '@farmslot/protocol';
import { RECIPE_EVIDENCE_PARAMS } from '@farmslot/protocol/surfaces/view-links';

/** What is picked in a run's recipe evidence. An empty text is the default choice. */
export interface RecipeEvidenceSelection {
  attempt: string;
  /** An included recipe, by its file; empty is the main recipe. */
  recipe: string;
  node: string;
  /** Evidence of the picked step only, or of the whole attempt. */
  mode: 'all' | 'node';
  artifact: string;
  viewerOpen: boolean;
  viewerMode: 'single' | 'compare';
  viewerPair: number;
}

export function readRecipeEvidence(params: URLSearchParams): RecipeEvidenceSelection {
  const text = (key: (typeof RECIPE_EVIDENCE_PARAMS)[number]) => params.get(key) ?? '';
  const node = text('recipeNode');
  const attempt = text('recipeRun');
  const pair = Number(text('recipeViewerPair'));
  return {
    // A Companion link says so when its file belongs to a decision and not to an attempt.
    attempt: attempt === DECISION_EVIDENCE_RECIPE_RUN_PARAM ? '' : attempt,
    recipe: text('recipeDependency'),
    node,
    mode: node && text('recipeEvidenceMode') !== 'all' ? 'node' : 'all',
    artifact: text('recipeArtifact'),
    viewerOpen: text('recipeViewer') === '1',
    viewerMode: text('recipeViewerMode') === 'compare' ? 'compare' : 'single',
    viewerPair: Number.isSafeInteger(pair) && pair > 0 ? pair : 0,
  };
}

/** The address with this selection in place of any other; without one, with none. */
export function writeRecipeEvidence(
  params: URLSearchParams,
  selection?: RecipeEvidenceSelection,
): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of RECIPE_EVIDENCE_PARAMS) next.delete(key);
  if (!selection) return next;
  const { attempt, recipe, node, mode, artifact, viewerOpen, viewerMode, viewerPair } = selection;
  const compare = viewerOpen && viewerMode === 'compare';
  for (const [key, value] of [
    ['recipeRun', attempt],
    ['recipeDependency', recipe],
    ['recipeNode', node],
    ['recipeEvidenceMode', node && mode === 'all' ? 'all' : ''],
    ['recipeArtifact', artifact],
    ['recipeViewer', viewerOpen ? '1' : ''],
    ['recipeViewerMode', compare ? 'compare' : ''],
    ['recipeViewerPair', compare && viewerPair ? String(viewerPair) : ''],
  ] as const)
    if (value) next.set(key, value);
  return next;
}

/** A pick ends whatever was picked within the former one. */
export function pickRecipeEvidence(
  selection: RecipeEvidenceSelection,
  pick: Partial<Pick<RecipeEvidenceSelection, 'attempt' | 'recipe' | 'node' | 'mode' | 'artifact'>>,
): RecipeEvidenceSelection {
  const next = { ...selection, viewerOpen: false, artifact: '', ...pick };
  if ('attempt' in pick) next.recipe = '';
  if ('attempt' in pick || 'recipe' in pick) next.node = '';
  if (!('mode' in pick) && !('artifact' in pick)) next.mode = next.node ? 'node' : 'all';
  return next;
}
