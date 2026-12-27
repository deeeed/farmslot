import {
  type EvalCase,
  type EvalComparisonEligibility,
  evalComparisonEligibility,
  type EvalExperimentManifest,
  type EvalPackageSource,
  type ExperimentTrial,
  type ResultPackageManifest,
} from '../contracts/evals.js';
import type { SkillsSourceOverrideProvenance } from '../contracts/execution-templates.js';
import { resolveEvalHarnessIdentity } from '../contracts/harness-profile.js';
import type { Run } from '../contracts/runs.js';
import { githubPullUrl } from '../integrations/github-ref.js';
import type { EvalTrialResultGetResult } from '../rpc/eval.js';

import { isEvalRun } from './eval-runs.js';
import { runLinkedTicketsView } from './linked-tickets.js';

/**
 * Operator-only presentation of what an eval trial is compared with. It names the reference
 * answer, so only Command Center and Companion screens may render it: never copy its output into
 * TASK.md, a worker prompt, a branch name, an environment variable or a blind capsule input.
 */
export interface EvalRunProvenanceView {
  /** Null until the trial result is read, or when that read named no source. */
  reference: EvalReferenceView | null;
  /** Tickets this run explicitly names; prose and the generated EVAL- key never count. */
  tickets: { ref: string; url: string | null }[];
  facts: EvalProvenanceFact[];
  eligibility: EvalEligibilityView | null;
  /** The run is linked to a trial, so `eval.trial.result.get` can answer for it. */
  hasTrial: boolean;
}

export type EvalReferenceLink = { kind: 'url'; url: string } | { kind: 'run'; runId: string };

export interface EvalReferenceView {
  kind: EvalPackageSource['kind'];
  kindLabel: string;
  label: string;
  title: string | null;
  link: EvalReferenceLink | null;
}

export interface EvalProvenanceFact {
  id: 'base' | 'reference-head' | 'dataset' | 'case' | 'skills' | 'harness';
  label: string;
  value: string;
  /** The full value or the context the short one leaves out. */
  detail: string;
  warn: boolean;
}

export type EvalEligibilityTone = 'pending' | 'ok' | 'warn' | 'fail';

export interface EvalEligibilityView {
  status: EvalComparisonEligibility['status'];
  tone: EvalEligibilityTone;
  reason: string | null;
}

type EvalProvenanceRun = Pick<Run, 'id' | 'lane' | 'ticketOrPr'> &
  Partial<
    Pick<
      Run,
      | 'engineState'
      | 'harnessProfile'
      | 'linkedTicketRefs'
      | 'links'
      | 'metrics'
      | 'skillsSourceOverride'
      | 'startRef'
      | 'templateProvenance'
      | 'ticketData'
    >
  >;

/** The parts of an `eval.trial.result.get` reply this view reads. */
export type EvalProvenanceTrialResult = Pick<EvalTrialResultGetResult, 'comparisonEligibility'> & {
  run: Pick<Run, 'id'>;
  candidatePackage: Pick<
    ResultPackageManifest,
    'comparisonEligibility' | 'harnessProfile' | 'role' | 'source'
  >;
  experimentManifest?: Pick<EvalExperimentManifest, 'datasetId'> & {
    case: Pick<EvalCase, 'caseId' | 'label' | 'source'>;
    trials: readonly Pick<ExperimentTrial, 'harnessProfile' | 'trialId'>[];
  };
};

const ELIGIBILITY_TONES: Record<EvalComparisonEligibility['status'], EvalEligibilityTone> = {
  pending: 'pending',
  eligible: 'ok',
  contaminated: 'warn',
  invalid: 'fail',
};

const FULL_SHA = /^[0-9a-f]{40}$/i;
const EXPERIMENT_FAMILY = /^experiment-.{1,8}/;

/** A git sha shortened for display; a ref name is kept whole. */
function shortSha(value: string): string {
  return FULL_SHA.test(value) ? value.slice(0, 7) : value;
}

/**
 * A family id for display. Eval families are `experiment-<hash>`, whose first eight characters
 * are the same word for every experiment, so the prefix is kept and the hash shortened.
 */
export function shortFamilyId(familyId: string | null | undefined): string {
  if (!familyId) return '-';
  return EXPERIMENT_FAMILY.exec(familyId)?.[0] ?? familyId.slice(0, 8);
}

function httpUrl(value: string | undefined): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}

/** The reference an eval case names, with its link. */
export function evalReferenceView(source: EvalPackageSource): EvalReferenceView {
  switch (source.kind) {
    case 'merged-pr':
      return {
        kind: source.kind,
        kindLabel: 'Merged PR',
        label: `${source.repo}#${source.prNumber}`,
        title: source.title?.trim() || null,
        link: {
          kind: 'url',
          url: httpUrl(source.url) ?? githubPullUrl({ repo: source.repo, number: source.prNumber }),
        },
      };
    case 'git-ref':
      return {
        kind: source.kind,
        kindLabel: 'Git ref',
        label: shortSha(source.ref),
        title: source.repository?.trim() || null,
        link: null,
      };
    case 'prior-run':
      return {
        kind: source.kind,
        kindLabel: 'Prior run',
        label: `#run/${source.runId.slice(0, 8)}`,
        title: null,
        link: { kind: 'run', runId: source.runId },
      };
    case 'package':
      return {
        kind: source.kind,
        kindLabel: 'Package',
        label: source.packageId,
        title: null,
        link: null,
      };
  }
}

function sourceCommits(source: EvalPackageSource | undefined): { base?: string; head?: string } {
  if (source?.kind === 'merged-pr')
    return { base: source.baseSha, head: source.headSha ?? source.mergeCommitSha };
  if (source?.kind === 'git-ref') return { base: source.baseSha, head: source.headSha };
  return {};
}

function skillsFact(skills: SkillsSourceOverrideProvenance): EvalProvenanceFact {
  const sha = shortSha(skills.resolvedSha);
  const requested = skills.requestedRef?.trim();
  const ref = requested || (skills.mode === 'path' ? 'local checkout' : '');
  const revision = !ref || FULL_SHA.test(ref) ? sha : `${ref} @ ${sha}`;
  return {
    id: 'skills',
    label: 'Skills',
    value: skills.dirty ? `${revision} · dirty` : revision,
    detail: `${skills.resolvedSha}${skills.dirty ? ' with uncommitted changes' : ''}`,
    warn: skills.dirty,
  };
}

function fact(
  id: EvalProvenanceFact['id'],
  label: string,
  value: string | undefined,
  detail = value,
): EvalProvenanceFact[] {
  return value && detail ? [{ id, label, value, detail, warn: false }] : [];
}

function harnessFact(
  run: EvalProvenanceRun,
  result: EvalProvenanceTrialResult | undefined,
): EvalProvenanceFact[] {
  const trialId = run.engineState?.evalExperiment?.trialId;
  const trial = result?.experimentManifest?.trials.find((entry) => entry.trialId === trialId);
  const harnessProfile =
    run.harnessProfile ?? result?.candidatePackage.harnessProfile ?? trial?.harnessProfile;
  const runner = run.metrics?.runner;
  if (!harnessProfile && !runner) return [];
  const harness = resolveEvalHarnessIdentity({ harnessProfile, runner });
  return fact(
    'harness',
    'Harness',
    harness.label,
    harness.inferred ? `${harness.id} (inferred from the runner)` : harness.id,
  );
}

function eligibilityView(result: EvalProvenanceTrialResult): EvalEligibilityView {
  const eligibility =
    result.comparisonEligibility ?? evalComparisonEligibility(result.candidatePackage);
  return {
    status: eligibility.status,
    tone: ELIGIBILITY_TONES[eligibility.status],
    reason: eligibility.reason?.trim() || null,
  };
}

/**
 * The eval reference and provenance for Run Detail, from the run and, once read, its
 * `eval.trial.result.get` reply. A reply for another run is ignored. Null for ordinary runs.
 */
export function evalRunProvenanceView(
  run: EvalProvenanceRun,
  trialResult?: EvalProvenanceTrialResult | null,
): EvalRunProvenanceView | null {
  const link = run.engineState?.evalExperiment;
  const skills = run.skillsSourceOverride ?? run.templateProvenance?.skillsSourceOverride;
  if (!link && !(isEvalRun(run) && skills)) return null;

  const result = link && trialResult?.run.id === run.id ? trialResult : undefined;
  const manifest = result?.experimentManifest;
  const source = manifest?.case.source ?? result?.candidatePackage.source;
  const commits = sourceCommits(source);
  const base = commits.base ?? link?.blind?.baseSha ?? run.startRef?.resolvedSha;
  const caseLabel = manifest?.case.label?.trim();
  return {
    reference: source ? evalReferenceView(source) : null,
    tickets: runLinkedTicketsView(run)
      .tickets.filter((ticket) => ticket.named)
      .map(({ ref, url }) => ({ ref, url })),
    facts: [
      ...fact('base', 'Base', base && shortSha(base), base),
      ...fact(
        'reference-head',
        'Reference head',
        commits.head && shortSha(commits.head),
        commits.head,
      ),
      ...fact('dataset', 'Dataset', manifest?.datasetId),
      ...fact(
        'case',
        'Case',
        manifest?.case.caseId,
        caseLabel ? `${manifest?.case.caseId} · ${caseLabel}` : manifest?.case.caseId,
      ),
      ...(skills ? [skillsFact(skills)] : []),
      ...harnessFact(run, result),
    ],
    eligibility: result ? eligibilityView(result) : null,
    hasTrial: Boolean(link),
  };
}
