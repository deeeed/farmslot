import type { QaInput, QaMode, QaProfileSelection } from './qa.js';

/** `replay-all` reruns every case; `delta-only` may carry proved, unaffected cases forward. */
export type QaDeltaPolicy = 'replay-all' | 'delta-only';

/** Warm QA choices shared by run creation and dispatch preview. */
export interface WarmQaRequest {
  qaMode?: QaMode;
  priorQaRunId?: string;
  /** Warm QA only; omitted means `replay-all`. */
  qaDeltaPolicy?: QaDeltaPolicy;
}

export type QaDeltaRelation = 'fast-forward' | 'rewritten' | 'identical' | 'unknown';

export type QaDeltaUpgradeCode =
  | 'head-unknown'
  | 'history-unknown'
  | 'history-rewritten'
  | 'same-head'
  | 'release-branch'
  | 'prior-unproved'
  | 'inputs-changed'
  | 'template-changed'
  | 'criteria-changed'
  | 'high-impact-change';

/** A case the prior run's evidence gate validated, with the recipe that proved it. */
export interface QaProvedCase {
  caseId: string;
  recipeDigest: string;
}

/** Gateway-owned outcome of a `delta-only` request, frozen when the task inputs are staged. */
export interface QaDeltaDecision {
  policy: QaDeltaPolicy;
  deltaRelation: QaDeltaRelation;
  headSha?: string;
  /** Present exactly when the request was upgraded to `replay-all`. */
  upgradeReason?: { code: QaDeltaUpgradeCode; detail: string };
  /** The only cases that may be carried forward. */
  carryForwardCases: QaProvedCase[];
}

export interface PriorQaReference {
  version: 1;
  runId: string;
  headSha: string;
  baseSha: string;
  proofDigest?: string;
  stagedDir: 'inputs/prior-qa';
  /** Gateway-computed digest of the admitted drafts. Run records and previews carry it; staging
   * re-checks it, and priorQaInput() strips it from the worker's inputs/qa.json. */
  draftsDigest: string;
  priorSlotId?: string;
  priorStatus: string;
  /** Set only for an explicit `delta-only` request; absent means `replay-all`. */
  requestedDeltaPolicy?: 'delta-only';
  /** What that request became for the frozen head, recorded when the inputs are staged. */
  delta?: QaDeltaDecision;
}

/* The worker and source revalidation bind only retained evidence. Slot and status
 * describe admission time and may change when an operator releases the slot. The
 * drafts digest is left out so inputs/qa.json keeps the skill's schema. */
export function priorQaInput(prior: PriorQaReference | undefined) {
  if (!prior) return;
  const { version, runId, headSha, baseSha, proofDigest, stagedDir } = prior;
  return { version, runId, headSha, baseSha, ...(proofDigest ? { proofDigest } : {}), stagedDir };
}

/** A case proved at an earlier commit and not executed at the reported head. */
export interface QaCarriedForwardVerdict extends QaProvedCase {
  verdict: 'CARRIED_FORWARD';
  provedAtSha: string;
  priorProofDigest: string;
  priorRunId: string;
}

export interface QaDeltaFile {
  path: string;
  submodule?: boolean;
}

function scopeOf(value: QaInput | undefined): Record<string, QaInput> {
  if (typeof value === 'string') return { kind: value };
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Why a QA selection may not use `delta-only`, or undefined for a PR dev loop. Release,
 * daily and regression runs use range, window or ref scopes, so only an explicit PR scope passes.
 * The profile must declare it too: request inputs cannot turn a release profile into a dev loop.
 */
export function deltaOnlyRefusal({ profile, inputs }: QaProfileSelection): string | undefined {
  if (profile.sign_off) return `QA profile ${profile.id} is a sign-off profile`;
  const preset = scopeOf(profile.inputs?.scope);
  const admitted = scopeOf(inputs.scope);
  const scope =
    admitted.kind === undefined || admitted.kind === preset.kind
      ? { ...preset, ...admitted }
      : admitted;
  for (const { kind } of [preset, scope])
    if (kind !== 'pr')
      return `QA scope ${typeof kind === 'string' ? kind : 'without a kind'} is not a PR dev loop`;
  // A profile or request names its lane in the scope or beside it, in either spelling.
  for (const { proofLane, proof_lane } of [preset, scope, profile.inputs ?? {}, inputs])
    for (const lane of [proofLane, proof_lane])
      if (lane !== undefined && lane !== 'source-dev')
        return `proof lane ${String(lane)} validates a release build`;
  return undefined;
}

const LOCKFILE =
  /(^|[.-])lock(b|file)?$|(^|[.-])lock\.(json|ya?ml|hcl)$|^npm-shrinkwrap\.json$|^go\.sum$|\.resolved$/i;
const BUILD_FILE =
  /^((package|composer|deno|nx|turbo|lerna|workspace|project)\.json|pom\.xml|mix\.exs|meson\.build|(docker|make|pod|gem|pip|just|rake|jenkins)file.*|cmakelists\.txt|go\.mod|setup\.py|requirements.*\.txt|build\..+)$|\.(gradle|kts|podspec|pbxproj|xcconfig|xcscheme|cmake|mk|bazel|bzl|gemspec|sln|\w+proj|props|targets)$/i;
const CONFIG_FILE =
  /^\.|^(app|tsconfig.*|jsconfig.*|manifest.*)\.json$|\.(toml|ya?ml|ini|env|properties|plist|entitlements|cfg|conf)$/i;
const BUILD_WORDS = new Set(['build', 'ci', 'scripts', 'patches', 'ios', 'android', 'webpack']);
const CONFIG_WORDS = new Set(['config', 'configs', 'configuration', 'env', 'settings', 'rc']);
const SHARED_WORDS = new Set(
  'shared core common lib libs library libraries util utils utilities helper helpers packages vendor'.split(
    ' ',
  ),
);

/** The class of change that can affect any case, or undefined for an ordinary source file. */
export function highImpactChange(file: QaDeltaFile): string | undefined {
  if (file.submodule) return 'submodule';
  const segments = file.path.split('/');
  const name = segments.at(-1)!;
  if (LOCKFILE.test(name)) return 'lockfile';
  if (BUILD_FILE.test(name)) return 'build';
  if (CONFIG_FILE.test(name) || segments.some((segment) => segment.startsWith('.')))
    return 'config';
  const words = file.path
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  if (words.some((word) => SHARED_WORDS.has(word))) return 'shared or core';
  if (words.some((word) => CONFIG_WORDS.has(word))) return 'config';
  if (words.some((word) => BUILD_WORDS.has(word))) return 'build';
  return undefined;
}

export interface QaDeltaFacts {
  headSha?: string;
  deltaRelation: QaDeltaRelation;
  deltaFiles: readonly QaDeltaFile[];
  branch?: string | null;
  /** Cases from the prior run's validated evidence receipt; empty when it has none. */
  provedCases: readonly QaProvedCase[];
  /** Same admitted profile and inputs, so the same flags and fixtures. */
  sameInputs: boolean;
  /** Same execution template content from the same source revision and skills override. */
  sameTemplate: boolean;
  /** Same PR and ticket text, so a case id still stands for the same criterion. */
  sameCriteria: boolean;
}

function deltaUpgrade(facts: QaDeltaFacts): QaDeltaDecision['upgradeReason'] {
  if (!facts.headSha)
    return { code: 'head-unknown', detail: 'The new head was not frozen before staging.' };
  if (facts.deltaRelation === 'unknown')
    return { code: 'history-unknown', detail: 'Git could not compare the prior and new heads.' };
  if (facts.deltaRelation === 'rewritten')
    return {
      code: 'history-rewritten',
      detail: 'The prior head is not an ancestor of the new head.',
    };
  if (facts.deltaRelation === 'identical')
    return { code: 'same-head', detail: 'The prior head is the new head.' };
  if (/^release([/-]|$)/i.test(facts.branch ?? ''))
    return { code: 'release-branch', detail: `${facts.branch} is a release branch.` };
  if (!facts.provedCases.length)
    return {
      code: 'prior-unproved',
      detail: 'The prior run has no validated evidence receipt with a proof digest at its head.',
    };
  if (!facts.sameInputs)
    return {
      code: 'inputs-changed',
      detail: 'The QA profile or inputs differ from the prior run.',
    };
  if (!facts.sameTemplate)
    return {
      code: 'template-changed',
      detail: 'The execution template or its skills source is not known to match the prior run.',
    };
  if (!facts.sameCriteria)
    return {
      code: 'criteria-changed',
      detail: 'The PR or ticket text is not known to match the prior run.',
    };
  const impacts = facts.deltaFiles.flatMap((file) => {
    const kind = highImpactChange(file);
    return kind ? [`${file.path} (${kind})`] : [];
  });
  if (!impacts.length) return undefined;
  const more = impacts.length > 5 ? ` and ${impacts.length - 5} more` : '';
  return {
    code: 'high-impact-change',
    detail: `Changed ${impacts.slice(0, 5).join(', ')}${more}.`,
  };
}

/** Fail closed: every doubt upgrades `delta-only` to `replay-all` with its reason. */
export function decideQaDelta(facts: QaDeltaFacts): QaDeltaDecision {
  const upgradeReason = deltaUpgrade(facts);
  return {
    policy: upgradeReason ? 'replay-all' : 'delta-only',
    deltaRelation: facts.deltaRelation,
    ...(facts.headSha ? { headSha: facts.headSha } : {}),
    ...(upgradeReason ? { upgradeReason } : {}),
    carryForwardCases: upgradeReason ? [] : [...facts.provedCases],
  };
}

/** The delta fields added to `inputs/qa.json.priorQa`. An absent policy means `replay-all`. */
export function qaDeltaInput(delta: QaDeltaDecision | undefined) {
  if (!delta) return {};
  return {
    requestedDeltaPolicy: 'delta-only' as const,
    deltaPolicy: delta.policy,
    deltaRelation: delta.deltaRelation,
    ...(delta.upgradeReason ? { deltaUpgradeReason: delta.upgradeReason } : {}),
    carryForwardCases: delta.carryForwardCases,
  };
}

/** One line for run previews: the requested policy and, once staged, what it became. */
export function renderQaDeltaPolicy(prior: PriorQaReference): string | undefined {
  if (!prior.requestedDeltaPolicy) return undefined;
  const reason = prior.delta?.upgradeReason;
  return reason ? `replay-all (upgraded from delta-only: ${reason.detail})` : 'delta-only';
}

/** Warns whoever reviews a `delta-only` run's output that it may hold carried-forward cases. */
export function renderDeltaOnlyNotice(prior: PriorQaReference | undefined): string | undefined {
  if (prior?.delta?.policy !== 'delta-only') return undefined;
  return `This was a delta-only dev loop: CARRIED_FORWARD cases were proved at ${prior.headSha.slice(0, 9)} by run ${prior.runId.slice(0, 8)} and not rerun at the new head. It is not release or sign-off evidence.`;
}

/** Names carried cases with the commit that proved them, apart from the fresh pass count. */
export function renderQaVerdicts(
  freshCases: number,
  headSha: string,
  carried: readonly QaCarriedForwardVerdict[] = [],
): string {
  const fresh = `${freshCases} PASS at ${headSha.slice(0, 9)}`;
  if (!carried.length) return `QA: ${fresh}`;
  const cases = carried.map(
    ({ caseId, provedAtSha, priorRunId }) =>
      `${caseId} (proved at ${provedAtSha.slice(0, 9)} by run ${priorRunId.slice(0, 8)})`,
  );
  return `QA: ${fresh}; ${carried.length} CARRIED_FORWARD, not rerun: ${cases.join(', ')}`;
}
