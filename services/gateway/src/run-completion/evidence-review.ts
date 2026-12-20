// ADR-082: the evidence bundle a publication package names. It is frozen with the package, so the
// operator approves its id with everything else, and it leaves the farm only after that approval.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { EvidenceScrubber } from '@farmslot/adapter-sdk/evidence';
import { sinkCredentialSecrets } from '@farmslot/credential-store';
import {
  type ArtifactRef,
  assertEvidenceReviewBundle,
  canonicalEvidenceBundleJson,
  evidenceBundleBlobs,
  evidenceBundleId,
  type EvidencePublishPolicy,
  type ProjectEvidenceConfig,
  type ReadyGateEvidenceReview,
  type ReadyGatePrPackage,
  resolveEvidencePublishPolicy,
  type ReviewDiffSnapshot,
  type Run,
  sanitizeLatestValidRecipeRunPointer,
  validateProjectEvidenceConfig,
} from '@farmslot/protocol';

import { getProjectFieldRaw, loadProjectVars } from '../core/config.js';

import { withPublicationProvenance } from './evidence-attestation.js';
import { resolveSelectedEvidenceRef } from './evidence-paths.js';
import { linkPublishedEvidence, type PrBodyEvidence } from './pr-body-render.js';
import { assertPublicationTextSafe } from './publication-secrets.js';
import { retainedArtifactRun } from './retained-artifacts.js';

/** In the task folder, beside `artifacts/`: gateway-owned, never part of the worker's mirror. */
export const EVIDENCE_REVIEW_DIR = 'evidence-review';
const POINTER = 'artifacts/latest-valid-recipe-run.json';
const BUNDLE_SCRUBBER_VERSION = 1;

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'EVIDENCE_REVIEW_INVALID' });
}

/** The project's `evidence.publish`, validated; undefined when the project declares none. */
async function projectEvidencePolicy(
  project: string,
): Promise<{ policy: EvidencePublishPolicy; root: string; repo?: string } | undefined> {
  const vars = await loadProjectVars(project);
  const evidence = getProjectFieldRaw(vars.projectJson, 'evidence');
  if (evidence === undefined) return undefined;
  validateProjectEvidenceConfig(evidence);
  const config: ProjectEvidenceConfig = evidence;
  if (!config.publish) return undefined;
  const repo = getProjectFieldRaw(vars.projectJson, 'ci.repo');
  return {
    policy: resolveEvidencePublishPolicy(config),
    root: path.dirname(vars.projectConfig),
    ...(typeof repo === 'string' && repo ? { repo } : {}),
  };
}

/** Text with a stored sink secret refuses the bundle; the full secret scan runs on its JSON. */
function gatewayEvidenceScrubber(): EvidenceScrubber {
  const secrets = sinkCredentialSecrets();
  return {
    name: 'gateway-publication',
    version: BUNDLE_SCRUBBER_VERSION,
    scrub: (text) =>
      secrets.some((secret) => text.includes(secret))
        ? { text, secret: 'sink-credential' }
        : { text },
  };
}

const frozenDir = (run: Run, bundleId: string) => {
  if (!run.taskFile) refuse('The evidence review needs the run task folder.');
  const hex = /^sha256:([0-9a-f]{64})$/u.exec(bundleId)?.[1];
  if (!hex) refuse('The package names no evidence bundle id.');
  return path.join(path.dirname(run.taskFile), EVIDENCE_REVIEW_DIR);
};

/** How a package body is prepared: its slot tolerance, comparison and frozen evidence. */
export interface PreparedDraftBodyOptions {
  tolerateMissingSlot?: boolean;
  publicationComparison?: ReviewDiffSnapshot;
  evidence?: PrBodyEvidence;
}

export interface FreezeEvidenceReviewInput {
  headSha: string;
  /** The reviewed base; a package without one cannot name what its evidence compares. */
  baseSha: string | null | undefined;
  /** The package's selected evidence; a still or recording outside it is left out. */
  selectedEvidenceKeys: readonly string[];
  evidenceManifest: ArtifactRef[];
}

/**
 * Build the bundle from the selected recipe attempt and keep it, with its blobs, in the task
 * folder. Undefined when the project declares no `evidence.publish` or the run has no attempt.
 */
export async function freezePackageEvidenceReview(
  run: Run,
  input: FreezeEvidenceReviewInput,
): Promise<{ review: ReadyGateEvidenceReview; evidence: PrBodyEvidence } | undefined> {
  if (!run.taskFile) return undefined;
  // Capture moves media into the retained bundle and releases the staging copies, so the recipe
  // attempt is read from there. A run that retained nothing captured no attempt.
  const source = await retainedArtifactRun(run);
  if (!source.taskFile) return undefined;
  const taskDir = path.dirname(source.taskFile);
  let pointerText: string;
  try {
    pointerText = await readFile(path.join(taskDir, POINTER), 'utf8');
  } catch (error) {
    // A run without a recipe attempt has no criteria to report.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  // A run without project config (fixtures, imported runs) has no evidence.publish, as
  // package preparation already treats it.
  const project = await projectEvidencePolicy(run.project).catch((error: Error) => {
    if (!/not found/iu.test(error.message)) throw error;
    return undefined;
  });
  if (!project) return undefined;
  const pointer = sanitizeLatestValidRecipeRunPointer(JSON.parse(pointerText));
  if (!pointer) refuse('The selected recipe attempt pointer is invalid.');
  if (!project.repo) refuse('evidence.publish needs ci.repo to name the repository.');
  if (!input.baseSha) refuse('The package has no reviewed base commit for its evidence.');
  const selected = new Set(
    input.selectedEvidenceKeys.flatMap(
      (key) => resolveSelectedEvidenceRef(key, input.evidenceManifest)?.path ?? [],
    ),
  );
  const root = `artifacts/${pointer.relativeArtifactRoot}`;
  const { policy } = project;
  const { bundleRunEvidence } = await import('@farmslot/recipe-cli/harness');
  const { id, bundle, blobs, runPassed } = await bundleRunEvidence(path.join(taskDir, root), {
    task: {
      initialAsk:
        [run.ticketData?.title, run.ticketData?.description].filter(Boolean).join('\n\n') ||
        run.ticketOrPr,
    },
    repo: {
      name: project.repo,
      baseSha: input.baseSha,
      headSha: input.headSha,
      ...(run.prNumber ? { prNumber: run.prNumber } : {}),
    },
    policy: { mode: policy.mode, tier: policy.tier },
    producer: '@farmslot/gateway',
    scrubber: gatewayEvidenceScrubber(),
    gifPreview: policy.gifPreview,
    admit: (runPath) => selected.has(`${root}/${runPath}`),
  });
  await assertPublicationTextSafe(canonicalEvidenceBundleJson(bundle));
  const { directoryStore } = await import('@farmslot/evidence-viewer');
  const store = directoryStore(frozenDir(run, id));
  for (const ref of evidenceBundleBlobs(bundle))
    await store.put(`blobs/sha256/${ref.sha256}`, blobs.get(ref.sha256)!, ref.mediaType);
  await store.put(
    `bundles/${id.slice('sha256:'.length)}/bundle.json`,
    Buffer.from(canonicalEvidenceBundleJson(bundle)),
    'application/json',
  );
  return {
    review: { bundleId: id, mode: policy.mode, runPassed },
    evidence: { bundle, runPassed },
  };
}

/** The frozen bundle and its blob bytes, refused unless they are exactly what the package names. */
async function readFrozenEvidenceReview(run: Run, review: ReadyGateEvidenceReview) {
  const dir = frozenDir(run, review.bundleId);
  const hex = review.bundleId.slice('sha256:'.length);
  const bundle: unknown = JSON.parse(
    await readFile(path.join(dir, 'bundles', hex, 'bundle.json'), 'utf8'),
  );
  assertEvidenceReviewBundle(bundle);
  if (evidenceBundleId(bundle) !== review.bundleId || bundle.policy.mode !== review.mode)
    refuse('The frozen evidence bundle is not the one the package names; refresh the package.');
  const blobs = new Map<string, Uint8Array>();
  for (const ref of evidenceBundleBlobs(bundle)) {
    const bytes = await readFile(path.join(dir, 'blobs', 'sha256', ref.sha256));
    if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
      refuse('A frozen evidence blob changed; refresh the package.');
    blobs.set(ref.sha256, bytes);
  }
  return { bundle, blobs };
}

/** What the package's PR body renders: the frozen table, with no link before publication. */
export async function packageEvidenceForBody(
  run: Run,
  review: ReadyGateEvidenceReview | undefined,
): Promise<PrBodyEvidence | undefined> {
  if (!review) return undefined;
  const { bundle } = await readFrozenEvidenceReview(run, review);
  return { bundle, runPassed: review.runPassed };
}

/**
 * Publish the approved bundle to the project's sink and return the evidence the published body
 * renders. Mode `off`, and Farmslot Drops, whose link names the gateway, publish nothing: the
 * body keeps its table without a link.
 */
export async function publishApprovedEvidenceReview(
  run: Run,
  review: ReadyGateEvidenceReview,
): Promise<PrBodyEvidence> {
  const { bundle, blobs } = await readFrozenEvidenceReview(run, review);
  const evidence: PrBodyEvidence = { bundle, runPassed: review.runPassed };
  const project = await projectEvidencePolicy(run.project);
  if (!project)
    refuse('The approved package names an evidence bundle, but evidence.publish is gone.');
  const { policy } = project;
  // The operator approved this mode and tier. A project that turned media off since, or changed
  // who may read it, needs a new package, not the old bundle.
  if (policy.mode !== review.mode || policy.tier !== bundle.policy.tier)
    refuse('evidence.publish changed since the package was prepared; refresh the package.');
  if (review.mode === 'off' || (policy.sink.kind === 'local-drop' && !policy.sink.dir))
    return evidence;
  const { readSinkCredential } = await import('@farmslot/credential-store');
  const { createEvidencePublisher, publishEvidence } = await import('@farmslot/evidence-viewer');
  const publisher = await createEvidencePublisher(policy, {
    resolveDir: (dir) => path.resolve(project.root, dir),
    credential: (name) => readSinkCredential(name),
  });
  const publication = await publishEvidence(bundle, blobs, publisher, {
    // The gateway cannot see the repository's visibility; unknown counts as private.
    repoVisibility: 'unknown',
    allowPublicFromPrivate: policy.allowPublicFromPrivate,
  });
  return { ...evidence, publication };
}

/**
 * The approved package as it is published, with its provenance line. Without an evidence review
 * the body is unchanged; with one, the approved bundle is published now and its table linked. The
 * body is scanned again, since the link is new text.
 */
export async function publicationPackageWithEvidence<
  Package extends Pick<ReadyGatePrPackage, 'draftBody' | 'evidenceReview'>,
>(
  run: Run,
  approved: Package,
  emit: (event: string, payload: { name?: string; detail?: string }) => void,
): Promise<Package> {
  let body = approved.draftBody;
  if (approved.evidenceReview) {
    emit('substep', { name: 'publish-evidence', detail: 'Publishing the evidence review' });
    body = linkPublishedEvidence(
      body,
      await publishApprovedEvidenceReview(run, approved.evidenceReview),
    );
    await assertPublicationTextSafe(body);
  }
  return { ...approved, draftBody: withPublicationProvenance(run, body) };
}

/**
 * What the legacy `artifacts_repo` upload takes. A package that names a bundle sends it nothing:
 * the bundle carries the approved media, and with mode `off` no media leaves at all.
 */
export const artifactsRepoEvidenceKeys = (
  approved: Pick<ReadyGatePrPackage, 'evidenceReview'>,
  selectedEvidenceKeys: string[],
): string[] => (approved.evidenceReview ? [] : selectedEvidenceKeys);
