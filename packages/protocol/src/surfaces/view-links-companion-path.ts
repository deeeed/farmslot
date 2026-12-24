import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from './run-view-state.js';
import { PRIVATE_VIEW_QUERY_PARAMETERS } from './view-links-schema.js';

export const VIEW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function isSafeRelativeViewPath(value: string | null | undefined): value is string {
  return Boolean(
    value &&
    value.length <= 512 &&
    !value.startsWith('/') &&
    !/[\\\u0000-\u001f]/.test(value) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    !value.split('/').includes('..'),
  );
}

export function isSafeNativeFileViewPath(value: string | null | undefined): value is string {
  if (!value || value.length > 512) return false;
  const path = value.startsWith('~/') ? value.slice(2) : value.replace(/^\//, '');
  return isSafeRelativeViewPath(path);
}

/** A recipe attempt: the id its runner recorded, else its folder in the task's files. */
export function isRecipeRunViewId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value) && !value.split('/').includes('..');
}

/** A recorded attempt, rather than the evidence of a decision. */
export function isRecipeAttempt(recipeRun: string): boolean {
  return Boolean(recipeRun) && recipeRun !== DECISION_EVIDENCE_RECIPE_RUN_PARAM;
}

/** A file of one recipe attempt in a run's recipe evidence; the viewer shows it on its own. */
export function recipeFileParams(
  recipeRun: string,
  file: string,
  viewer: boolean,
): Record<string, string> {
  return {
    panel: 'evidence',
    tab: 'evidence',
    recipeRun,
    recipeArtifact: file,
    recipeViewer: viewer && file ? '1' : '',
  };
}

export function appendRemainingParams(
  source: URLSearchParams,
  target: URLSearchParams,
  consumed: ReadonlySet<string>,
): void {
  for (const [key] of source) {
    if (consumed.has(key) || PRIVATE_VIEW_QUERY_PARAMETERS.has(key) || target.has(key)) continue;
    for (const entry of source.getAll(key)) target.append(key, entry);
  }
}

export function formatCompanionPath(pathname: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** A saved snapshot of a run's evidence: Command Center's parameter, then Companion's. */
export const SNAPSHOT_PINS = [
  ['snapshotDecision', 'evidenceDecision'],
  ['snapshotBundle', 'bundleDigest'],
] as const;
