import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type EvalBlindTrial,
  type EvalExperimentManifest,
  type EvalPackageSource,
  type EvalProofInput,
  type EvalProofSource,
  type EvalTrialStartParams,
  isRecord,
  type QaInput,
  type QaProfileSelection,
  type ResultPackageManifest,
} from '@farmslot/protocol';

import { github, type GitHubService } from '../integrations/github-client.js';

import { FULL_COMMIT } from './blind-inputs.js';
import { computeExperimentKey } from './package-store.js';
import { suppliedSource, usesEvalTrialCapsule } from './trial-policy.js';

export const SCRUBBED_PROOF_IDENTITY = 'Farmslot Blind Eval <blind@farmslot.invalid>';
export const SCRUBBED_PROOF_TIMESTAMP = '946684800 +0000';
export const SCRUBBED_PROOF_BASE_MESSAGE = 'Blind proof base snapshot';
export const SCRUBBED_PROOF_HEAD_MESSAGE = 'Blind proof implementation snapshot';

const REPOSITORY_RE = /^[\w.-]+\/[\w.-]+$/;

function normalizeFullHash(value: string, label: string): string {
  if (!FULL_COMMIT.test(value)) {
    throw new Error(`Invalid Git object hash for ${label}: ${value}`);
  }
  return value.toLowerCase();
}

/**
 * Compute the exact Git commit object hash (`sha1` or `sha256`) that
 * `git commit-tree` produces for a neutral blind-proof commit object.
 */
export function buildScrubbedCommitSha(
  treeSha: string,
  message: string,
  parentSha?: string,
): string {
  const tree = normalizeFullHash(treeSha, 'tree');
  const parent = parentSha !== undefined ? normalizeFullHash(parentSha, 'parent') : undefined;
  if (parent !== undefined && parent.length !== tree.length) {
    throw new Error('Scrubbed commit tree and parent hashes must share the same object format.');
  }
  const lines = [`tree ${tree}`];
  if (parent !== undefined) lines.push(`parent ${parent}`);
  lines.push(`author ${SCRUBBED_PROOF_IDENTITY} ${SCRUBBED_PROOF_TIMESTAMP}`);
  lines.push(`committer ${SCRUBBED_PROOF_IDENTITY} ${SCRUBBED_PROOF_TIMESTAMP}`);
  const body = Buffer.from(`${lines.join('\n')}\n\n${message}\n`, 'utf8');
  const header = Buffer.from(`commit ${body.length}\0`, 'utf8');
  const algorithm = tree.length === 64 ? 'sha256' : 'sha1';
  return createHash(algorithm).update(header).update(body).digest('hex');
}

/** Return the scrubbed base/head commits when present, or the raw commits for legacy proof records. */
export function effectiveProofCommits(proof: Pick<EvalProofInput, 'source'> | EvalProofSource): {
  baseSha: string;
  headSha: string;
} {
  const source = 'source' in proof ? proof.source : proof;
  return {
    baseSha: source.scrubbedBaseSha ?? source.baseSha,
    headSha: source.scrubbedHeadSha ?? source.headSha,
  };
}

export function effectiveProofHeadSha(proof: EvalProofInput | undefined): string | undefined {
  return proof ? effectiveProofCommits(proof).headSha : undefined;
}

export function assertProofExecutionProvenance(
  provenance: unknown,
  proof: EvalProofInput | undefined,
  requireProof: (condition: unknown, message: string) => asserts condition,
): void {
  const expected = effectiveProofHeadSha(proof);
  requireProof(
    isRecord(provenance) &&
      provenance.schemaVersion === 1 &&
      provenance.valid === true &&
      Array.isArray(provenance.drift) &&
      provenance.drift.length === 0 &&
      Array.isArray(provenance.snapshots) &&
      provenance.snapshots.length > 0,
    'proof execution source provenance is missing or records drift',
  );
  for (const snapshot of provenance.snapshots)
    requireProof(
      isRecord(snapshot) &&
        isRecord(snapshot.product) &&
        snapshot.product.head === expected &&
        snapshot.product.status === '',
      'proof recipe executed different or temporarily modified product source',
    );
}

export function proofSourceMatchesExpected(
  proof: EvalProofInput,
  source: { baseSha?: unknown; headSha?: unknown },
): boolean {
  const expected = effectiveProofCommits(proof);
  return source.baseSha === expected.baseSha && source.headSha === expected.headSha;
}

const HEX_COMMIT_PREFIX_RE = /^[0-9a-f]{7,64}$/i;

function scrubCommitRefString(value: string, source: EvalProofSource): string {
  if (!source.scrubbedBaseSha || !source.scrubbedHeadSha || !HEX_COMMIT_PREFIX_RE.test(value)) {
    return value;
  }
  const lower = value.toLowerCase();
  const realHead = source.headSha.toLowerCase();
  const realBase = source.baseSha.toLowerCase();
  if (lower === realHead) return source.scrubbedHeadSha;
  if (lower === realBase) return source.scrubbedBaseSha;
  const matchesHead = realHead.startsWith(lower);
  const matchesBase = realBase.startsWith(lower);
  if (matchesHead && !matchesBase) return source.scrubbedHeadSha;
  if (matchesBase && !matchesHead) return source.scrubbedBaseSha;
  return value;
}

function scrubQaInputValue(value: QaInput, source: EvalProofSource): QaInput {
  if (!source.scrubbedBaseSha || !source.scrubbedHeadSha) return value;
  if (typeof value === 'string') return scrubCommitRefString(value, source);
  if (Array.isArray(value)) return value.map((item) => scrubQaInputValue(item, source));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, scrubQaInputValue(v, source)]),
    );
  }
  return value;
}

function scrubQaInputsMap(
  inputs: Record<string, QaInput>,
  source: EvalProofSource,
): Record<string, QaInput> {
  return Object.fromEntries(
    Object.entries(inputs).map(([k, v]) => [k, scrubQaInputValue(v, source)]),
  );
}

/** Scope options the Recipe QA resolver accepts beside a range's `kind`, `base` and `head`. */
const PROOF_RANGE_SCOPE_OPTIONS = [
  'remoteFeatureFlags',
  'proofLane',
  'mainnetOptIn',
  'priorQa',
  'allowSameHead',
] as const;

function scopeObject(scope: QaInput | undefined): Record<string, QaInput> {
  return scope !== null && typeof scope === 'object' && !Array.isArray(scope) ? scope : {};
}

/**
 * A proof implementation is exactly the local scrubbed base..head, so the worker
 * resolves it offline as a Git range; a PR scope would query GitHub for commits
 * the scrubbed repository does not contain. Options come from the scope the
 * resolver would use (same-kind preset under the admitted scope), and the same
 * range goes to both places so the resolver's overlay cannot change it.
 */
function proofRangeScope(
  preset: QaInput | undefined,
  admitted: QaInput | undefined,
  source: { scrubbedBaseSha: string; scrubbedHeadSha: string },
): QaInput {
  const fromPreset = scopeObject(preset);
  const fromAdmitted = scopeObject(admitted);
  const scope =
    fromAdmitted.kind === undefined || fromAdmitted.kind === fromPreset.kind
      ? { ...fromPreset, ...fromAdmitted }
      : fromAdmitted;
  return {
    kind: 'range',
    base: source.scrubbedBaseSha,
    head: source.scrubbedHeadSha,
    ...Object.fromEntries(
      PROOF_RANGE_SCOPE_OPTIONS.flatMap((key) =>
        scope[key] === undefined ? [] : [[key, scope[key]] as const],
      ),
    ),
  };
}

/**
 * Replace raw proof commit SHAs in admitted QA profile defaults, select options, and inputs with
 * scrubbed commits, and bind the scope to the scrubbed local range.
 */
export function workerQaSelection(
  qa: QaProfileSelection,
  proof: EvalProofInput | undefined,
): QaProfileSelection {
  const { scrubbedBaseSha, scrubbedHeadSha } = proof?.source ?? {};
  if (!proof || !scrubbedBaseSha || !scrubbedHeadSha) return qa;
  const source = { ...proof.source, scrubbedBaseSha, scrubbedHeadSha };
  const presetInputs = scrubQaInputsMap(qa.profile.inputs ?? {}, source);
  const inputs = scrubQaInputsMap(qa.inputs, source);
  const scope = proofRangeScope(presetInputs.scope, inputs.scope, source);
  return {
    profile: {
      ...qa.profile,
      inputs: { ...presetInputs, scope },
      ...(qa.profile.input_fields
        ? {
            input_fields: qa.profile.input_fields.map((field) => {
              if (!field.options) return field;
              const seen = new Set<string>();
              const options = [];
              for (const opt of field.options) {
                const value = scrubCommitRefString(opt.value, source);
                if (seen.has(value)) continue;
                seen.add(value);
                options.push({ ...opt, value });
              }
              return { ...field, options };
            }),
          }
        : {}),
    },
    inputs: { ...inputs, scope },
  };
}

/** Worker-facing proof metadata with effective (scrubbed) SHAs and without raw commit anchors. */
export function workerProofInput(proof: EvalProofInput): EvalProofInput {
  const { baseSha, headSha } = effectiveProofCommits(proof);
  const {
    baseTreeSha: _baseTreeSha,
    scrubbedBaseSha: _scrubbedBaseSha,
    scrubbedHeadSha: _scrubbedHeadSha,
    ...rest
  } = proof.source;
  return {
    ...proof,
    qa: workerQaSelection(proof.qa, proof),
    source: { ...rest, baseSha, headSha },
  };
}

/** Attach deterministic neutral scrubbed commit SHAs derived from the base and head tree SHAs. */
export function scrubbedProofSource(source: EvalProofSource, baseTreeSha: string): EvalProofSource {
  const normalizedBaseTree = normalizeFullHash(baseTreeSha, 'baseTreeSha');
  const normalizedHeadTree = normalizeFullHash(source.treeSha, 'treeSha');
  if (normalizedBaseTree.length !== normalizedHeadTree.length) {
    throw new Error('Proof base and implementation trees must share the same Git object format.');
  }
  const scrubbedBaseSha = buildScrubbedCommitSha(normalizedBaseTree, SCRUBBED_PROOF_BASE_MESSAGE);
  const scrubbedHeadSha = buildScrubbedCommitSha(
    normalizedHeadTree,
    SCRUBBED_PROOF_HEAD_MESSAGE,
    scrubbedBaseSha,
  );
  return {
    ...source,
    baseTreeSha: normalizedBaseTree,
    scrubbedBaseSha,
    scrubbedHeadSha,
  };
}

/** Fetch and validate a commit's Git tree SHA from GitHub REST. */
export async function fetchCommitTreeSha(
  repository: string,
  commitSha: string,
  request: GitHubService = github,
  label = 'Proof base',
): Promise<string> {
  const commit: unknown = await request.rest<unknown>(
    'GET',
    `repos/${repository}/git/commits/${commitSha}`,
  );
  if (
    !isRecord(commit) ||
    commit.sha !== commitSha ||
    !isRecord(commit.tree) ||
    typeof commit.tree.sha !== 'string' ||
    !FULL_COMMIT.test(commit.tree.sha)
  ) {
    throw new Error(`${label} commit/tree could not be verified.`);
  }
  return commit.tree.sha.toLowerCase();
}

function repositoryForProofSource(
  source: EvalPackageSource,
  referencePackage: ResultPackageManifest,
): string {
  const repository =
    source.kind === 'merged-pr'
      ? source.repo
      : source.kind === 'git-ref'
        ? source.repository
        : referencePackage.diff.repository;
  if (!repository || !REPOSITORY_RE.test(repository)) {
    throw new Error('Proof trial requires the recorded repository to derive scrubbed commits.');
  }
  return repository;
}

/**
 * Ensure a proof input carries consistent deterministic scrubbed commits.
 * Already-scrubbed inputs are verified without network calls; stored pre-scrub
 * experiments resolve `baseTreeSha` on demand without recreating the experiment.
 */
export async function ensureProofScrubbedCommits(
  proof: EvalProofInput | undefined,
  source: EvalPackageSource,
  referencePackage: ResultPackageManifest,
  request: GitHubService = github,
): Promise<EvalProofInput | undefined> {
  if (!proof) return undefined;
  const { baseTreeSha, scrubbedBaseSha, scrubbedHeadSha } = proof.source;
  const present = [baseTreeSha, scrubbedBaseSha, scrubbedHeadSha].filter(Boolean).length;
  if (present === 3 && baseTreeSha && scrubbedBaseSha && scrubbedHeadSha) {
    const expected = scrubbedProofSource(proof.source, baseTreeSha);
    if (
      expected.scrubbedBaseSha !== scrubbedBaseSha.toLowerCase() ||
      expected.scrubbedHeadSha !== scrubbedHeadSha.toLowerCase()
    ) {
      throw new Error('Proof scrubbed commit identity does not match its admitted trees.');
    }
    return proof;
  }
  if (present > 0) {
    throw new Error('Proof scrubbed commit metadata is incomplete.');
  }
  const repository = repositoryForProofSource(source, referencePackage);
  const resolvedBaseTree = await fetchCommitTreeSha(repository, proof.source.baseSha, request);
  return {
    ...proof,
    source: scrubbedProofSource(proof.source, resolvedBaseTree),
  };
}

/** Synchronously validate a stored proof experiment's frozen identity without network calls. */
export function validateStoredProofCase(
  experimentManifest: EvalExperimentManifest,
  referencePackage: ResultPackageManifest,
  params: Pick<EvalTrialStartParams, 'source' | 'skillsSourceOverride' | 'skillsRef'>,
): EvalProofInput | undefined {
  const evalCase = experimentManifest.case;
  const storedProof = evalCase.proof;
  if (evalCase.taskProfile === 'proof') {
    if (!storedProof || !isDeepStrictEqual(storedProof, referencePackage.proof))
      throw new Error('Frozen proof admission differs from its reference input.');
    if (params.source)
      throw new Error('Proof trials cannot override the supplied implementation source.');
    if (params.skillsSourceOverride !== undefined || params.skillsRef !== undefined)
      throw new Error('Proof trials cannot override the Skills source.');
    const expected = computeExperimentKey({
      project: experimentManifest.project,
      source: evalCase.source,
      taskProfile: evalCase.taskProfile,
      proof: storedProof,
      objectiveHash: evalCase.objectiveHash,
      rubricId: experimentManifest.rubric.rubricId,
      rubricVersion: experimentManifest.rubric.rubricVersion,
      datasetItemId: experimentManifest.datasetItemId,
    });
    if (expected !== experimentManifest.experimentKey)
      throw new Error('Frozen proof experiment input identity changed.');
  }
  return storedProof;
}

/** Validate a stored proof experiment's frozen identity, then enrich with scrubbed commits for the new trial. */
export async function resolveTrialProof(
  experimentManifest: EvalExperimentManifest,
  referencePackage: ResultPackageManifest,
  params: Pick<EvalTrialStartParams, 'source' | 'skillsSourceOverride' | 'skillsRef'>,
  request: GitHubService = github,
): Promise<EvalProofInput | undefined> {
  const storedProof = validateStoredProofCase(experimentManifest, referencePackage, params);
  return ensureProofScrubbedCommits(
    storedProof,
    experimentManifest.case.source,
    referencePackage,
    request,
  );
}

/** Prepare options for a blind capsule trial, keeping Runway pinned to the real head commit of a supplied change. */
export function blindPrepareBaseOptions(blind: EvalBlindTrial | undefined): {
  blindBaseSha?: string;
  pinnedPrepareBaseSha?: string;
} {
  if (!usesEvalTrialCapsule(blind) || !blind) return {};
  const source = suppliedSource(blind);
  return {
    blindBaseSha: blind.baseSha,
    ...(source ? { pinnedPrepareBaseSha: source.headSha } : {}),
  };
}
