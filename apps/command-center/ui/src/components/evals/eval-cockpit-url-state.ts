import { decodeEvalPlanState, encodeEvalPlanState, EVAL_PLAN_STATE } from '@farmslot/protocol';

import { buildHash, parseHashRoute } from '../../utils/url-state.js';

import type {
  EvalCaseFilterKind,
  EvalCaseFilterTaskProfile,
  EvalCaseSortDirection,
  EvalCaseSortKey,
  EvalSelectedCase,
} from './eval-suite-helpers.js';

export interface CandidateRow {
  id: string;
  enabled: boolean;
  label: string;
  templatePath: string;
  templateHash: string;
  /** Empty uses the prompt of each case's own profile. */
  promptName: string;
  promptHash: string;
  harnessRef: string;
  baseRecipePath: string;
  baseRecipeHash: string;
  reviewMode: EvalReviewMode;
  reviewName: string;
  reviewVersion: string;
  runner: string;
  model: string;
  repeat: boolean;
  /** Names separated by commas or spaces; empty uses the project's own set. */
  recipeLibraries: string;
  /** A no-recipe baseline; `recipeLibraries` is kept but not sent. */
  noRecipes: boolean;
  skillsRef: string;
}

export type EvalReviewMode = 'none' | 'default' | 'custom';

export interface EvalCockpitUrlState {
  q?: string;
  kind?: EvalCaseFilterKind;
  project?: string;
  profile?: EvalCaseFilterTaskProfile;
  status?: string;
  preview?: string;
  picker?: boolean;
  sort?: EvalCaseSortKey;
  dir?: EvalCaseSortDirection;
  /** Cases kept only in this link. Stored ones are read from their dataset. */
  selected?: EvalSelectedCase[];
  /** Cases taken from the link's dataset; all of them when absent. */
  picked?: string[];
  candidates?: CandidateRow[];
  manual?: boolean;
  advanced?: boolean;
}

export interface EvalCockpitUrlParts {
  route: string;
  params: URLSearchParams;
}

const STATE_PARAM = EVAL_PLAN_STATE.key;
const EVAL_COCKPIT_ROUTES = new Set(['evals', 'dev/eval-cockpit']);

export function parseEvalCockpitUrlParts(hash: string = location.hash): EvalCockpitUrlParts | null {
  const { route, params } = parseHashRoute(hash);
  if (!EVAL_COCKPIT_ROUTES.has(route)) return null;
  return { route, params };
}

export function encodeEvalCockpitUrlState(state: EvalCockpitUrlState): string {
  return encodeEvalPlanState(state);
}

export function decodeEvalCockpitUrlState(value: string): EvalCockpitUrlState | null {
  return decodeEvalPlanState(value);
}

export function evalCockpitUrlStateFromHash(hash: string = location.hash): {
  encoded: string;
  state: EvalCockpitUrlState | null;
} | null {
  const parts = parseEvalCockpitUrlParts(hash);
  if (!parts) return null;
  const encoded = parts.params.get(STATE_PARAM) ?? '';
  return { encoded, state: encoded ? decodeEvalCockpitUrlState(encoded) : null };
}

export function evalCockpitUrlStateHash(
  state: EvalCockpitUrlState,
  hash: string = location.hash,
): { encoded: string; hash: string } | null {
  const parts = parseEvalCockpitUrlParts(hash);
  if (!parts) return null;
  const encoded = encodeEvalCockpitUrlState(state);
  parts.params.set(STATE_PARAM, encoded);
  return { encoded, hash: buildHash(parts.route, parts.params) };
}
