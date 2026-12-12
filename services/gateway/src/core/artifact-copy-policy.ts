import { INTERNAL_RUN_ARTIFACT_TOP_LEVELS } from '@farmslot/protocol';

export const GATEWAY_OWNED_DIFF_ARTIFACTS = [
  'diff.txt',
  'diff-stat.json',
  'iteration-diff.txt',
  'iteration-diff-stat.json',
] as const;
/** Task-relative paths of the diff files the gateway writes after the worker's output. */
export const GATEWAY_OWNED_DIFF_ARTIFACT_PATHS: ReadonlySet<string> = new Set(
  GATEWAY_OWNED_DIFF_ARTIFACTS.map((name) => `artifacts/${name}`),
);
export const GATEWAY_OWNED_RUN_ARTIFACTS = ['session-metrics.json'] as const;
export const PUBLICATION_SELECTION_DIR = 'pr-package-evidence';
export const BASELINE_MARKER_DIR = 'baseline-marker-verification';
/** The frozen eval worker's copies of the files its judge rewrites; only the freeze writes it. */
export const EVAL_WORKER_EVIDENCE_DIR = 'eval-worker-evidence';
export const GATEWAY_OWNED_EVAL_ARTIFACTS = [
  'experiment-manifest.json',
  'packages/reference.result-package.json',
  'packages/candidate.result-package.json',
] as const;
// Runtime/browser launch outputs, harness boot diagnostics, and runner launch
// snapshots are useful while a run is executing, but are not publishable review
// evidence and can add thousands of irrelevant files to package previews.
export const INTERNAL_ARTIFACT_COPY_EXCLUDES = INTERNAL_RUN_ARTIFACT_TOP_LEVELS;
// Ad-hoc `recipe-runner call` debug output directories (`artifacts/calls/<tool>-<uuid>/`).
// Long runs can invoke hundreds of ad-hoc tool calls, each writing ~14 files including
// summary.json + trace.json markers that would otherwise bloat artifactManifest payloads
// and package previews. Files remain on disk if browsed directly via filesystem.
export const EPHEMERAL_CALL_ARTIFACT_TOP_LEVELS = ['calls'] as const;
export const SCAN_ARTIFACT_TOP_LEVEL_EXCLUDES = [
  ...INTERNAL_ARTIFACT_COPY_EXCLUDES,
  ...EPHEMERAL_CALL_ARTIFACT_TOP_LEVELS,
] as const;

const INTERNAL_ARTIFACT_EXCLUDE_SET = new Set<string>(INTERNAL_ARTIFACT_COPY_EXCLUDES);
const SCAN_ARTIFACT_EXCLUDE_SET = new Set<string>(SCAN_ARTIFACT_TOP_LEVEL_EXCLUDES);

export function shouldScanArtifactPath(relativePath: string, includeCalls = false): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const [topLevel] = normalized.split('/');
  if (!topLevel) return false;
  return includeCalls
    ? !INTERNAL_ARTIFACT_EXCLUDE_SET.has(topLevel)
    : !SCAN_ARTIFACT_EXCLUDE_SET.has(topLevel);
}

export const WORKER_ARTIFACT_COPY_EXCLUDES = [
  ...INTERNAL_ARTIFACT_COPY_EXCLUDES,
  'recipe-runs',
  ...EPHEMERAL_CALL_ARTIFACT_TOP_LEVELS,
  // Raw recipe-runner screenshot spool. Curated screenshots are promoted to
  // top-level evidence files and described by evidence-manifest.json; copying
  // the spool bloats publication mirrors and makes ready/publish surfaces look
  // like they contain dozens of intentional evidence items.
  'screenshots',
  ...GATEWAY_OWNED_DIFF_ARTIFACTS,
  BASELINE_MARKER_DIR,
] as const;

export const REVIEW_GATE_ARTIFACT_COPY_EXCLUDES = [
  ...INTERNAL_ARTIFACT_COPY_EXCLUDES,
  'recipe-runs',
  ...EPHEMERAL_CALL_ARTIFACT_TOP_LEVELS,
  // Unlike publication copyback, review gates must keep the review recipe's
  // generated screenshots available for visual inspection beside review.md.
  ...GATEWAY_OWNED_DIFF_ARTIFACTS,
] as const;
export const WORKER_ARTIFACT_COPY_RELATIVE_EXCLUDES = [
  ...GATEWAY_OWNED_EVAL_ARTIFACTS,
  // The harness source is pinned by harnessRef and can be re-materialized.
  // Copying the whole checkout bloats eval mirrors and can exceed artifact
  // tree-depth limits.
  'recipe-harness/source',
] as const;

// Directory names skipped at any depth: dependency installs and VCS metadata,
// the same pair node-support skips when it collects support files.
export const ARTIFACT_COPY_EXCLUDED_DIR_NAMES = ['node_modules', '.git'] as const;

// Review output directories the gateway writes at the top of artifacts/: a
// prefix followed by the loop number only. A worker directory that merely
// starts with a prefix (review-fix-20261009/) is the worker's.
const GATEWAY_OWNED_REVIEW_DIR_PREFIXES = ['review-loop-', 'review-', 'review-'];

function gatewayOwnedReviewDirNumber(name: string): string | null {
  const prefix = GATEWAY_OWNED_REVIEW_DIR_PREFIXES.find((candidate) => name.startsWith(candidate));
  return prefix ? name.slice(prefix.length) : null;
}

export function isGatewayOwnedReviewDirName(name: string): boolean {
  return /^\d+$/.test(gatewayOwnedReviewDirNumber(name) ?? '');
}

/**
 * The same names as `find` primaries matching `./<name>`, for a scan run on the
 * worker: the prefix, at least one digit, and no non-digit after the prefix.
 */
export function gatewayOwnedReviewDirFindPredicates(): string[] {
  return GATEWAY_OWNED_REVIEW_DIR_PREFIXES.map(
    (prefix) => `\\( -path './${prefix}[0-9]*' ! -path './${prefix}*[!0-9]*' \\)`,
  );
}

export function isGatewayOwnedArtifactMirrorEntry(name: string): boolean {
  return (
    (GATEWAY_OWNED_DIFF_ARTIFACTS as readonly string[]).includes(name) ||
    (GATEWAY_OWNED_RUN_ARTIFACTS as readonly string[]).includes(name) ||
    name.startsWith('diff.txt.previous.') ||
    isGatewayOwnedReviewDirName(name) ||
    /^(review|review)-\d+\.(json|md)$/.test(name) ||
    /^publication-gate-[a-z0-9-]+\.md$/i.test(name) ||
    /^pr-package\.(json|md)$/.test(name) ||
    name === 'workflow.mmd' ||
    name === 'publication-packages' ||
    name === PUBLICATION_SELECTION_DIR ||
    name === BASELINE_MARKER_DIR ||
    name === EVAL_WORKER_EVIDENCE_DIR
  );
}

export function isGatewayOwnedArtifactPath(artifactPath: string): boolean {
  const normalized = artifactPath.replace(/\\/g, '/');
  if (!normalized.startsWith('artifacts/')) return false;
  const artifactName = normalized.slice('artifacts/'.length);
  const [topLevel, ...rest] = artifactName.split('/');
  if (rest.length > 0)
    return (
      topLevel === PUBLICATION_SELECTION_DIR ||
      topLevel === BASELINE_MARKER_DIR ||
      topLevel === EVAL_WORKER_EVIDENCE_DIR ||
      topLevel === 'publication-packages' ||
      isGatewayOwnedReviewDirName(topLevel)
    );
  return isGatewayOwnedArtifactMirrorEntry(artifactName);
}
