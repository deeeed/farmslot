import { sanitizeLatestValidRecipeRunPointer } from '@farmslot/protocol';

/** Required Recipe v1 triad identifying a complete retained artifact package root. */
export const REQUIRED_RECIPE_V1_PACKAGE_FILES = [
  'summary.json',
  'trace.json',
  'artifact-manifest.json',
] as const;

export interface ResolveRecipePackageRootsOptions {
  /**
   * Authoritative selected root from `artifacts/latest-valid-recipe-run.json`
   * (`relativeArtifactRoot`), either prefixed (`artifacts/recipe-runs/attempt-1`)
   * or relative to `artifacts/` (`recipe-runs/attempt-1`).
   */
  selectedArtifactRoot?: string;
  /** Parsed `artifacts/latest-valid-recipe-run.json` document when available. */
  latestValidRecipeRun?: unknown;
}

function normalizePosixPath(value: string): string {
  return value
    .replace(/\\/gu, '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '');
}

function basenamePosix(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? filePath : filePath.slice(index + 1);
}

function dirnamePosix(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

function joinPosix(dir: string, file: string): string {
  return dir ? `${dir}/${file}` : file;
}

function depthOf(dir: string): number {
  return dir ? dir.split('/').length : 0;
}

function compareDepthThenLex(left: string, right: string): number {
  return depthOf(left) - depthOf(right) || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * Return whether `dir` is nested inside an attempt root in `kept`.
 * Separate attempts under `artifacts/recipe-runs/<id>` (or `recipe-runs/<id>`)
 * are independent attempts rather than nested sub-artifacts of a legacy `artifacts` root.
 */
function isNestedUnderKeptAttempt(dir: string, outer: string): boolean {
  if (outer === 'artifacts' && dir.startsWith('artifacts/recipe-runs/')) return false;
  if (outer === '' && dir.startsWith('recipe-runs/')) return false;
  return true;
}

/** O(depth) ancestor-prefix check against a set of already-kept outer roots. */
function hasAncestorInSet(dir: string, kept: ReadonlySet<string>): boolean {
  if (dir === '') return false;
  if (kept.has('') && isNestedUnderKeptAttempt(dir, '')) return true;
  let slash = dir.lastIndexOf('/');
  while (slash !== -1) {
    const ancestor = dir.slice(0, slash);
    if (kept.has(ancestor) && isNestedUnderKeptAttempt(dir, ancestor)) return true;
    slash = dir.lastIndexOf('/', slash - 1);
  }
  return false;
}

function resolveSelectedRoot(
  normalizedPaths: readonly string[],
  selectedRoot: string,
): string | undefined {
  const normalized = normalizePosixPath(selectedRoot.trim());
  if (!normalized) return undefined;
  const candidates = normalized.startsWith('artifacts/')
    ? [normalized]
    : [normalized, `artifacts/${normalized}`];
  return candidates.find((candidate) =>
    normalizedPaths.some((file) => file.startsWith(`${candidate}/`)),
  );
}

/**
 * Resolve Recipe v1 artifact package roots from a bundle or inventory path list.
 *
 * When an authoritative `selectedArtifactRoot` or `latestValidRecipeRun` pointer is
 * supplied, only that root is selected (never a nested `summary.json` under it).
 * Otherwise, keep every outer complete triad root (`summary.json`, `trace.json`,
 * `artifact-manifest.json`) shallowest-first, prune any nested `summary.json`
 * directories inside a kept outer root in O(depth), and preserve independent
 * incomplete sibling roots so publication/closure checks still refuse incomplete
 * selected siblings.
 */
export function resolveRecipePackageRoots(
  paths: readonly string[],
  options?: ResolveRecipePackageRootsOptions,
): string[] {
  const normalizedPaths = paths.map(normalizePosixPath).filter(Boolean);
  const hasExplicitSelectionOption =
    options?.selectedArtifactRoot !== undefined || options?.latestValidRecipeRun !== undefined;
  if (hasExplicitSelectionOption) {
    const pointerRoot =
      options?.latestValidRecipeRun !== undefined
        ? sanitizeLatestValidRecipeRunPointer(options.latestValidRecipeRun)?.relativeArtifactRoot
        : undefined;
    const explicitSelection = options?.selectedArtifactRoot ?? pointerRoot;
    if (explicitSelection === undefined) return [];
    const resolved = resolveSelectedRoot(normalizedPaths, explicitSelection);
    return resolved !== undefined ? [resolved] : [];
  }

  const pathSet = new Set(normalizedPaths);
  const summaryDirs = [
    ...new Set(
      normalizedPaths
        .filter(
          (file) =>
            basenamePosix(file) === 'summary.json' &&
            !file.split('/').includes('comparison-dependencies'),
        )
        .map(dirnamePosix),
    ),
  ];
  const completeCandidates: string[] = [];
  const incompleteCandidates: string[] = [];
  for (const dir of summaryDirs) {
    const hasTriad = REQUIRED_RECIPE_V1_PACKAGE_FILES.every((required) =>
      pathSet.has(joinPosix(dir, required)),
    );
    if (hasTriad) completeCandidates.push(dir);
    else incompleteCandidates.push(dir);
  }
  completeCandidates.sort(compareDepthThenLex);
  incompleteCandidates.sort(compareDepthThenLex);

  const keptComplete: string[] = [];
  const keptCompleteSet = new Set<string>();
  for (const dir of completeCandidates) {
    if (hasAncestorInSet(dir, keptCompleteSet)) continue;
    keptComplete.push(dir);
    keptCompleteSet.add(dir);
  }

  const keptIncomplete: string[] = [];
  const keptIncompleteSet = new Set<string>();
  for (const dir of incompleteCandidates) {
    if (hasAncestorInSet(dir, keptCompleteSet) || hasAncestorInSet(dir, keptIncompleteSet))
      continue;
    keptIncomplete.push(dir);
    keptIncompleteSet.add(dir);
  }

  return [...keptComplete, ...keptIncomplete];
}

/** Resolve the single primary Recipe v1 package root for a bundle or inventory. */
export function resolveRecipePackageRoot(
  paths: readonly string[],
  options?: ResolveRecipePackageRootsOptions,
): string | undefined {
  return resolveRecipePackageRoots(paths, options)[0];
}
