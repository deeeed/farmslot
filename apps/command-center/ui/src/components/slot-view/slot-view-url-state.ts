import { WORKBENCH_POSITION_VIEW, type WorkbenchPosition } from '@farmslot/protocol';

import {
  buildHash,
  getHashParam,
  hashParams,
  hashRoute,
  navigateHash,
} from '../../utils/url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { writeSlotTabParams } from './slot-view-tabs.js';

export type RecipeEvidenceMode = 'all' | 'node';
export type RecipeViewerMode = 'single' | 'compare';

export interface SlotViewUrlState {
  slotId: string;
  runId?: string;
  contextId?: string;
  /** The workbench tabs on screen, the focused one first. */
  shown?: readonly WorkbenchTab[];
  workbench?: WorkbenchPosition | '';
  recipeRun?: string;
  recipeDependency?: string;
  recipeNode?: string;
  recipeEvidenceMode?: RecipeEvidenceMode;
  recipeArtifact?: string | null;
  recipeViewerOpen?: boolean;
  recipeViewerMode?: RecipeViewerMode;
  recipeViewerPair?: number;
  /** Open only because the address says so, which must keep saying so. */
  reviewDrawerVisit?: boolean;
  historyOpen?: boolean;
  historyRun?: string;
}

export function isSlotViewHashForSlot(slotId: string, hash: string = location.hash): boolean {
  const route = hashRoute(hash);
  return route === `slot/${slotId}` || route === `slot/${slotId}/workspace`;
}

export function slotViewHash(state: SlotViewUrlState): string {
  const params = new URLSearchParams();
  if (state.runId) params.set('runId', state.runId);
  if (state.contextId) params.set('contextId', state.contextId);
  WORKBENCH_POSITION_VIEW.write(params, state.workbench ?? '');
  writeSlotTabParams(params, state.shown ?? []);
  if (state.recipeRun) params.set('recipeRun', state.recipeRun);
  if (state.recipeDependency) params.set('recipeDependency', state.recipeDependency);
  if (state.recipeNode) params.set('recipeNode', state.recipeNode);
  if (state.recipeNode && state.recipeEvidenceMode)
    params.set('recipeEvidenceMode', state.recipeEvidenceMode);
  if (state.recipeArtifact) params.set('recipeArtifact', state.recipeArtifact);
  if (state.recipeViewerOpen) {
    params.set('recipeViewer', '1');
    if (state.recipeViewerMode === 'compare') {
      params.set('recipeViewerMode', 'compare');
      if (state.recipeViewerPair && state.recipeViewerPair > 0) {
        params.set('recipeViewerPair', String(state.recipeViewerPair));
      }
    }
  }
  if (state.reviewDrawerVisit && !DRAWER_ITEM_PARAMS.some((name) => params.has(name)))
    params.set('reviewDrawer', 'recipe');
  if (state.historyOpen) {
    params.set('history', '1');
    if (state.historyRun) params.set('historyRun', state.historyRun);
  }
  return buildHash(`slot/${state.slotId}`, params);
}

export function getSlotViewHashParam(name: string, hash: string = location.hash): string | null {
  return getHashParam(name, hash);
}

export function requestedRunFromHash(hash?: string): string | null {
  return getSlotViewHashParam('runId', hash);
}

export function requestedRecipeRunFromHash(hash?: string): string | null {
  return getSlotViewHashParam('recipeRun', hash);
}

export function requestedRecipeDependencyFromHash(hash?: string): string | null {
  return getSlotViewHashParam('recipeDependency', hash);
}

export function requestedRecipeNodeFromHash(hash?: string): string | null {
  return getSlotViewHashParam('recipeNode', hash);
}

export function requestedRecipeArtifactFromHash(hash?: string): string | null {
  return getSlotViewHashParam('recipeArtifact', hash);
}

export function requestedRecipeEvidenceModeFromHash(hash?: string): RecipeEvidenceMode | null {
  const mode = getSlotViewHashParam('recipeEvidenceMode', hash);
  return mode === 'all' || mode === 'node' ? mode : null;
}

export function requestedRecipeViewerModeFromHash(hash?: string): RecipeViewerMode {
  return getSlotViewHashParam('recipeViewerMode', hash) === 'compare' ? 'compare' : 'single';
}

/** Parameters that point at something the recipe drawer shows. A run alone does not. */
const DRAWER_ITEM_PARAMS = [
  'recipeRun',
  'recipeDependency',
  'recipeNode',
  'recipeArtifact',
  'recipeViewer',
  'reviewDrawer',
] as const;

const DRAWER_PARAMS = [
  ...DRAWER_ITEM_PARAMS,
  'recipeEvidenceMode',
  'recipeViewerMode',
  'recipeViewerPair',
] as const;

export function slotViewHashNamesDrawer(hash?: string): boolean {
  return DRAWER_ITEM_PARAMS.some((name) => {
    const value = getSlotViewHashParam(name, hash);
    if (name === 'recipeViewer') return value === '1';
    // `primary` is the gate, which is a tab of the workbench now.
    return name === 'reviewDrawer' ? value === 'recipe' : Boolean(value);
  });
}

function dropSlotViewParams(slotId: string, names: readonly string[]): void {
  if (!isSlotViewHashForSlot(slotId)) return;
  const params = hashParams();
  for (const name of names) params.delete(name);
  navigateHash(buildHash(hashRoute(), params), 'replace');
}

/** Takes a closed drawer's items out of this slot's address, or a reload would open it again. */
export function clearSlotViewDrawerParams(slotId: string): void {
  dropSlotViewParams(slotId, DRAWER_PARAMS);
}

const RECIPE_SELECTION_PARAMS = {
  recipe: ['recipeDependency', 'recipeNode', 'recipeEvidenceMode', 'recipeArtifact'],
  node: ['recipeNode', 'recipeEvidenceMode', 'recipeArtifact'],
  artifact: ['recipeArtifact'],
} as const;

/** The operator picked something else in the recipe, so what a link named from there on is over. */
export function clearLinkedRecipeSelection(
  slotId: string,
  picked: keyof typeof RECIPE_SELECTION_PARAMS,
): void {
  dropSlotViewParams(slotId, RECIPE_SELECTION_PARAMS[picked]);
}
