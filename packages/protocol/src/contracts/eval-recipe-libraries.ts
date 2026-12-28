// Which recipe libraries an eval trial's worker may use, and what its task pinned of them.
import { isRecord } from '../recipe/common.js';

/** A library the project declares for the trial's domain. */
export interface EvalRecipeLibrarySource {
  name: string;
  /**
   * `library`: declared in `recipe.libraries[]`. `bundled`: ships inside the recipe provider.
   * `path`: only an entry of the project's `RECIPE_LIBRARY_PATH`.
   */
  kind: 'library' | 'bundled' | 'path';
  owner?: string;
  /** Lowest commit the project accepts; task initialization refuses a source without it. */
  revision?: string;
  /** SHA-256 of the project's declaration of this source, not of its content. */
  declarationSha256: string;
}

/** Content the worker's task bound for one library, from its node-verified receipt. */
export interface EvalPinnedRecipeLibrary {
  /** Name in the task binding; a bundled library is recorded under the provider's own name. */
  name: string;
  /** Git commit or `<package>@<version>` of its source; null for a plain directory. */
  head: string | null;
  sourceFingerprint: string;
}

export interface EvalRecipeLibrarySelection {
  /** Empty for a no-recipe baseline, whose worker gets no recipe library and no recipe harness. */
  requested: string[];
  resolved: EvalRecipeLibrarySource[];
  /** The worker's `MM_HARNESS_LIBRARIES`: the selection in the order its domain lists libraries. */
  harnessLibraries: string;
  /** Absent until the task is initialized on its node, before its worker starts. */
  pinned?: EvalPinnedRecipeLibrary[];
}

/** Absent when the trial uses every library of its domain. */
export interface EvalRecipeLibraryRecord {
  recipeLibraries?: EvalRecipeLibrarySelection;
}

export const hasEvalRecipeLibraries = (value: Record<string, unknown>) =>
  value.recipeLibraries == null || isEvalRecipeLibrarySelection(value.recipeLibraries);

/** An explicit empty selection. Without a selection the trial uses every library of its domain. */
export const selectsNoRecipes = (record: EvalRecipeLibraryRecord | null | undefined): boolean =>
  record?.recipeLibraries?.requested.length === 0;

/** Why a proof trial cannot be a no-recipe baseline; both apps, the CLI and the gateway say it. */
export const EVAL_NO_RECIPES_PROOF_REASON =
  'recipes are the only output of a proof trial, so it cannot run without them';

const isOptionalString = (value: unknown) => value === undefined || typeof value === 'string';
const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function isEvalRecipeLibrarySelection(value: unknown): value is EvalRecipeLibrarySelection {
  return (
    isRecord(value) &&
    Array.isArray(value.requested) &&
    value.requested.every((name) => typeof name === 'string') &&
    Array.isArray(value.resolved) &&
    value.resolved.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        ['library', 'bundled', 'path'].includes(String(entry.kind)) &&
        isOptionalString(entry.owner) &&
        isOptionalString(entry.revision) &&
        isDigest(entry.declarationSha256),
    ) &&
    typeof value.harnessLibraries === 'string' &&
    (value.requested.length > 0 ||
      (value.resolved.length === 0 &&
        value.harnessLibraries === '' &&
        value.pinned === undefined)) &&
    (value.pinned === undefined ||
      (Array.isArray(value.pinned) &&
        value.pinned.every(
          (entry) =>
            isRecord(entry) &&
            typeof entry.name === 'string' &&
            (entry.head === null || typeof entry.head === 'string') &&
            typeof entry.sourceFingerprint === 'string',
        )))
  );
}
