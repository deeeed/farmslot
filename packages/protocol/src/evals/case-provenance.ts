// Operator-only provenance of a stored eval case: the change it was taken from and its ticket.
// It names the reference answer, so only operator screens may read it: never copy it into TASK.md,
// a worker prompt, a branch name, an environment variable or a blind capsule input.
import type { EvalDatasetCase } from '../contracts/eval-datasets.js';
import type { EvalMetadata, EvalPackageSource } from '../contracts/evals.js';
import { githubPullUrl, parseGitHubPullUrl, parseGitHubRef } from '../integrations/github-ref.js';
import { EXACT_JIRA_KEY } from '../runs/linked-tickets.js';

import { evalCaseBaseSha, evalCaseSplit, isFullCommit } from './suite-launch.js';

/** The canonical `metadata` keys of a case's provenance. Each holds text, or null when cleared. */
export const EVAL_CASE_PROVENANCE_KEYS = [
  'prUrl',
  'jiraKey',
  'jiraUrl',
  'baseSha',
  'mergeCommitSha',
  'mergedAt',
] as const;
export type EvalCaseProvenanceKey = (typeof EVAL_CASE_PROVENANCE_KEYS)[number];

/** What a case's reference package records of the original change. Read-only: never stored back. */
export interface EvalCaseReference {
  url?: string;
  baseSha?: string;
  mergeCommitSha?: string;
  headRef?: string;
  mergedAt?: string;
  diff?: { files: number; additions: number; deletions: number };
}

/** The address when it is a plain http(s) one; null for any other scheme or a disguised host. */
export function externalHttpUrl(value: unknown): string | null {
  const url = typeof value === 'string' ? value.trim() : '';
  return /^https?:\/\/[^\s/?#\\@]+(?:[/?#][^\s\\]*)?$/i.test(url) ? url : null;
}

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}/.test(value) && !isNaN(Date.parse(value));

const RULES: Record<EvalCaseProvenanceKey, { valid: (value: string) => boolean; needs: string }> = {
  prUrl: { valid: (value) => externalHttpUrl(value) !== null, needs: 'an http or https address' },
  jiraKey: { valid: (value) => EXACT_JIRA_KEY.test(value), needs: 'a key such as TEAM-123' },
  jiraUrl: { valid: (value) => externalHttpUrl(value) !== null, needs: 'an http or https address' },
  baseSha: { valid: isFullCommit, needs: 'a full commit id' },
  mergeCommitSha: { valid: isFullCommit, needs: 'a full commit id' },
  mergedAt: { valid: isDate, needs: 'an ISO date' },
};

function validValue(key: EvalCaseProvenanceKey, value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  return RULES[key].valid(text) ? text : undefined;
}

/** Why this metadata cannot be stored; null when its provenance is well formed or absent. */
export function evalCaseProvenanceProblem(metadata: EvalMetadata | undefined): string | null {
  for (const key of EVAL_CASE_PROVENANCE_KEYS) {
    const value = metadata?.[key];
    if (value != null && validValue(key, value) === undefined)
      return `metadata.${key} needs ${RULES[key].needs}`;
  }
  return null;
}

/** The metadata with these provenance values; an empty one removes its key, the rest is kept. */
export function withEvalCaseProvenance(
  metadata: EvalMetadata | undefined,
  values: Partial<Record<string, string>>,
): EvalMetadata {
  const next = { ...metadata };
  for (const [key, value] of Object.entries(values)) {
    if (value?.trim()) next[key] = value.trim();
    else delete next[key];
  }
  return next;
}

/** Provenance a source and its ticket record, without the values that are missing or malformed. */
export function evalSourceProvenance(
  source: EvalPackageSource,
  ticket: { jiraKey?: string | null; jiraUrl?: string | null } = {},
): EvalMetadata {
  const merged = source.kind === 'merged-pr' ? source : undefined;
  const recorded: Partial<Record<EvalCaseProvenanceKey, unknown>> = {
    prUrl:
      merged &&
      (externalHttpUrl(merged.url) ??
        githubPullUrl({ repo: merged.repo, number: merged.prNumber })),
    ...ticket,
    baseSha: evalCaseBaseSha(source),
    mergeCommitSha: merged?.mergeCommitSha,
    mergedAt: merged?.mergedAt,
  };
  return Object.fromEntries(
    EVAL_CASE_PROVENANCE_KEYS.flatMap((key) => {
      const value = validValue(key, recorded[key]);
      return value ? [[key, value]] : [];
    }),
  );
}

export interface EvalCaseProvenanceLink {
  id: 'pr' | 'jira' | 'base' | 'merge';
  label: string;
  value: string;
  /** The full value the short one stands for. */
  detail: string;
  /** Always http or https; null when nothing safe is known. */
  url: string | null;
}
export interface EvalCaseProvenanceBadge {
  id: 'domain' | 'split' | 'cohort' | 'merged' | 'branch' | 'diff';
  label: string;
  value: string;
}
export interface EvalCaseProvenanceView {
  links: EvalCaseProvenanceLink[];
  badges: EvalCaseProvenanceBadge[];
}

/** What an operator sees of a case's origin: its own metadata first, then source, then package. */
export function evalCaseProvenanceView(
  entry: Pick<EvalDatasetCase, 'metadata' | 'source'>,
  reference: EvalCaseReference = {},
): EvalCaseProvenanceView {
  const { metadata, source } = entry;
  const recorded = evalSourceProvenance(source);
  const own = (key: EvalCaseProvenanceKey) => validValue(key, metadata?.[key]);
  const value = (key: EvalCaseProvenanceKey, packaged?: string) =>
    own(key) ?? validValue(key, recorded[key]) ?? validValue(key, packaged);

  const sourceRepo =
    source.kind === 'merged-pr'
      ? source.repo
      : source.kind === 'git-ref'
        ? source.repository
        : undefined;
  const prUrl = value('prUrl', reference.url);
  const pull = parseGitHubPullUrl(prUrl);
  const repo = parseGitHubRef(`${sourceRepo}#1`)?.repo ?? pull?.repo;
  const commit = (id: 'base' | 'merge', label: string, sha?: string): EvalCaseProvenanceLink[] =>
    sha
      ? [
          {
            id,
            label,
            value: sha.slice(0, 8),
            detail: sha,
            url: repo ? `https://github.com/${repo}/commit/${sha}` : null,
          },
        ]
      : [];
  const jiraUrl = own('jiraUrl');
  const jiraKey = own('jiraKey');

  const text = (key: string) => String(metadata?.[key] ?? '').trim();
  const mergedAt = value('mergedAt', reference.mergedAt);
  const headRef = (source.kind === 'merged-pr' && source.headRef) || reference.headRef;
  const { diff } = reference;
  const badges: EvalCaseProvenanceBadge[] = [
    { id: 'domain', label: 'Domain', value: text('domain') },
    { id: 'split', label: 'Split', value: evalCaseSplit(entry) },
    { id: 'cohort', label: 'Cohort', value: text('cohort') },
    { id: 'merged', label: 'Merged', value: mergedAt?.slice(0, 10) ?? '' },
    { id: 'branch', label: 'Branch', value: headRef ?? '' },
    {
      id: 'diff',
      label: 'Diff',
      value: diff?.files
        ? `+${diff.additions} −${diff.deletions} in ${diff.files} file${diff.files === 1 ? '' : 's'}`
        : '',
    },
  ];
  return {
    links: [
      ...(prUrl
        ? [
            {
              id: 'pr' as const,
              label: 'PR',
              value: pull?.ref ?? 'Original PR',
              detail: prUrl,
              url: prUrl,
            },
          ]
        : []),
      ...(jiraKey || jiraUrl
        ? [
            {
              id: 'jira' as const,
              label: 'Jira',
              value: jiraKey ?? 'Ticket',
              detail: jiraUrl ?? jiraKey ?? '',
              url: jiraUrl ?? null,
            },
          ]
        : []),
      ...commit('base', 'Base', value('baseSha', reference.baseSha)),
      ...commit('merge', 'Merge', value('mergeCommitSha', reference.mergeCommitSha)),
    ],
    badges: badges.filter((badge) => badge.value),
  };
}
