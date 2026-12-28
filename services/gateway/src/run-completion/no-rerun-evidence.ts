// A recorded no-rerun decision keeps a moved HEAD publishable without a new recipe run. It says
// nothing about the new HEAD, so the captures it waives are left out of the PR.

import path from 'node:path';

import {
  NO_RERUN_DECISION_PATHS,
  RECIPE_DECISION_PATH,
  recordsNoRerunDecision,
} from '@farmslot/agent-runtime/scripts/no-rerun-decision.cjs';
import {
  type ArtifactRef,
  isRecord,
  type ReadyGatePrPackage,
  RecordedEvidenceReadError,
} from '@farmslot/protocol';

import {
  type EvidenceManifest,
  normalizeEvidenceManifestArtifactPath,
} from './evidence-manifest.js';
import type { PublicationBaselineContext } from './publication-artifacts.js';
import {
  type PublicationManifestReadIO,
  readEvidenceManifestFile,
  type ResolvedPublicationManifest,
} from './publication-manifest-file.js';

const DECISION_PATHS = [...NO_RERUN_DECISION_PATHS, RECIPE_DECISION_PATH];

/** Whether a selection was read from the decision that waived its recipe attempt. */
export function isNoRerunDecisionPath(artifactPath: string): boolean {
  return DECISION_PATHS.includes(artifactPath);
}

/**
 * Whether a frozen package left its stale recipe attempt out. Only the gateway freezes a decision
 * as the selection's source, so an attempt that is merely missing never reads as waived.
 */
export function packageWaivesRecipeAttempt(
  inventory: readonly ArtifactRef[] | null | undefined,
): boolean {
  return (
    inventory?.some(
      ({ path: file, purpose }) =>
        purpose === 'evidence-manifest-source' && isNoRerunDecisionPath(file),
    ) ?? false
  );
}

/** Whether a package selects captures a recipe has to prove; plain ones need none once waived. */
export function selectsRecipeEvidence(
  prPackage: Pick<ReadyGatePrPackage, 'selectedEvidenceKeys' | 'evidenceManifest'> | null,
): boolean {
  return Boolean(
    prPackage?.selectedEvidenceKeys?.length &&
    !packageWaivesRecipeAttempt(prPackage.evidenceManifest),
  );
}

async function readRecord(
  file: string,
  io: PublicationManifestReadIO,
): Promise<Record<string, unknown> | null> {
  const bytes = await io.readText(file);
  if (bytes === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(bytes);
  } catch (cause) {
    throw new RecordedEvidenceReadError(
      'evidence-package-unverifiable',
      `The selected recipe attempt ${path.basename(file)} is invalid JSON.`,
      { cause },
    );
  }
  return isRecord(value) ? value : null;
}

/**
 * Whether an attempt ran on other code. The harness and the recipe runner each record the checkout
 * they saw, and as in the task artifact check, either one can say so.
 */
async function attemptIsStale(
  directory: string,
  headSha: string,
  io: PublicationManifestReadIO,
): Promise<boolean> {
  const isSha = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-f0-9]{7,64}$/iu.test(value);
  const [product, summary] = await Promise.all([
    readRecord(path.join(directory, 'product-provenance.json'), io),
    readRecord(path.join(directory, 'summary.json'), io),
  ]);
  const head = headSha.toLowerCase();
  return (
    product?.dirty === true ||
    (isSha(summary?.sourceCommit) && summary?.sourceDirty !== false) ||
    [product?.git_ref, product?.sourceSha, summary?.sourceCommit]
      .filter(isSha)
      .some((sha) => !head.startsWith(sha.toLowerCase()))
  );
}

interface RecordedDecision {
  valid?: { file: string; bytes: string };
  /** No-rerun files that decide nothing. */
  undecided: string[];
}

async function readDecision(
  artifactsDir: string,
  io: PublicationManifestReadIO,
): Promise<RecordedDecision | null> {
  const files = await Promise.all(
    DECISION_PATHS.map(async (file) => ({
      file,
      bytes: await io.readText(path.join(artifactsDir, path.posix.relative('artifacts', file))),
    })),
  );
  const undecided: string[] = [];
  for (const { file, bytes } of files) {
    if (bytes === null) continue;
    if (recordsNoRerunDecision(file, bytes)) return { valid: { file, bytes }, undecided: [] };
    // Other recipe decisions are valid there; only a no-rerun file claims to be this one.
    if (file !== RECIPE_DECISION_PATH) undecided.push(file);
  }
  return undecided.length ? { undecided } : null;
}

/** Whether a recipe attempt recorded this capture, and so whether the decision waives it. */
async function isRecipeCapture(
  file: string | undefined,
  artifactsDir: string,
  io: PublicationManifestReadIO,
): Promise<boolean> {
  const normalized = file && normalizeEvidenceManifestArtifactPath(file);
  if (!normalized) return false;
  const relative = path.posix.relative('artifacts', normalized);
  if (relative.startsWith('recipe-runs/')) return true;
  for (let directory = path.posix.dirname(relative); ; directory = path.posix.dirname(directory)) {
    if ((await io.readText(path.join(artifactsDir, directory, 'artifact-manifest.json'))) !== null)
      return true;
    if (directory === '.') return false;
  }
}

/** The declarations without any recipe capture. An explicit empty list stops auto-detection. */
async function withoutRecipeCaptures(
  manifest: EvidenceManifest,
  artifactsDir: string,
  io: PublicationManifestReadIO,
): Promise<EvidenceManifest> {
  const kept = async (file: string | undefined) =>
    (await isRecipeCapture(file, artifactsDir, io)) ? undefined : file;
  const pairs = [];
  for (const pair of manifest.before_after_pairs ?? []) {
    const after = await kept(pair.after);
    // A before capture shows nothing once the after it was compared with is gone.
    if (after || !pair.after) {
      const before = await kept(pair.before);
      if (after || before) pairs.push({ ...pair, before, after });
    }
  }
  const standalone = [];
  for (const entry of manifest.standalone ?? []) if (await kept(entry.file)) standalone.push(entry);
  const videos = manifest.videos && {
    ...manifest.videos,
    before: await kept(manifest.videos.before),
    after: await kept(manifest.videos.after),
  };
  return {
    ...manifest,
    before_after_pairs: pairs,
    standalone,
    ...(videos ? { videos } : {}),
  };
}

/**
 * What to publish when the selected attempt predates the publication head and the run recorded a
 * valid no-rerun decision: its declarations without recipe captures. Null leaves the selection as
 * it is, including when no head is known to compare with. A no-rerun file that decides nothing is
 * refused rather than ignored.
 */
export async function waivedStaleSelection(
  artifactRoot: string,
  artifactsDir: string,
  io: PublicationManifestReadIO,
  baseline?: PublicationBaselineContext,
): Promise<ResolvedPublicationManifest | null> {
  const headSha =
    baseline?.headSha === undefined ? baseline?.comparison?.headSha : baseline.headSha;
  if (!headSha) return null;
  const recorded = await readDecision(artifactsDir, io);
  if (!recorded || !(await attemptIsStale(path.join(artifactsDir, artifactRoot), headSha, io)))
    return null;
  const decision = recorded.valid;
  if (!decision)
    throw new RecordedEvidenceReadError(
      'evidence-selection-invalid',
      `The selected recipe attempt predates the publication head, and ${recorded.undecided.join(', ')} does not waive it: a no-rerun decision needs "decision": "no-rerun" and a non-empty "reason". Correct the file or re-run the recipe.`,
    );
  const declarationPath = path.join(artifactsDir, 'evidence-manifest.json');
  const bytes = await io.readText(declarationPath);
  const declaration =
    bytes === null ? null : await readEvidenceManifestFile(declarationPath, null, bytes);
  if (declaration && 'issues' in declaration)
    throw new RecordedEvidenceReadError(
      'evidence-package-unverifiable',
      `The publication declarations are invalid. Correct evidence-manifest.json: ${declaration.issues.join('; ')}`,
    );
  console.log(
    `[run-completion] ${decision.file} waives stale recipe attempt ${artifactRoot}; its captures are not published`,
  );
  return {
    manifest: await withoutRecipeCaptures(
      declaration?.manifest ?? { version: 1 },
      artifactsDir,
      io,
    ),
    sourcePath: decision.file,
    sourceBytes: decision.bytes,
    ...(bytes === null
      ? {}
      : { declarationSources: [{ file: 'artifacts/evidence-manifest.json', bytes }] }),
  };
}
