// external/github.ts — GitHub API via typed service

import type { RunTicketData } from '@farmslot/protocol';

import { type GhRequestOpts, github } from '../integrations/github-client.js';

import { sectionItems } from './section-items.js';
import { acceptanceCriteriaFromMarkdown, extractSection } from './ticket-markdown.js';

interface GitHubIssue {
  title: string;
  body: string;
  state: string;
  labels: Array<{ name: string }>;
}

interface GitHubPR {
  title: string;
  body: string;
  state: string;
  html_url: string;
  merged: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  number: number;
}

export async function fetchGitHubIssue(issueRef: string): Promise<Partial<RunTicketData>> {
  // issueRef format: "owner/repo#123" or just "#123" (needs repo context)
  const match = issueRef.match(/^(?:([^#]+)#)?(\d+)$/);
  if (!match) throw new Error(`Invalid GitHub issue ref: ${issueRef}`);

  const repo = match[1] || '';
  const number = match[2];
  if (!repo) throw new Error(`GitHub issue ref needs repo: owner/repo#number`);

  const issue = await github.rest<GitHubIssue>('GET', `repos/${repo}/issues/${number}`);
  const body = issue.body || '';
  const ac = acceptanceCriteriaFromMarkdown(body);
  const area = extractSection(body, ['affected area', 'component']);
  const steps = extractSection(body, ['steps to reproduce', 'repro steps']);

  // Extract image URLs from markdown
  const imagePattern = /!\[.*?\]\((https?:\/\/[^\s)]+)\)/g;
  const screenshots: string[] = [];
  let m;
  while ((m = imagePattern.exec(body)) !== null) {
    screenshots.push(m[1]);
  }

  return {
    source: 'github',
    title: issue.title,
    description: body,
    acceptanceCriteria: ac,
    affectedArea: area || '',
    stepsToReproduce: sectionItems(steps),
    screenshots,
    labels: issue.labels.map((l) => l.name),
    githubIssue: `${repo}#${number}`,
  };
}

export async function fetchGitHubPR(
  prRef: string,
  opts?: GhRequestOpts,
): Promise<{
  branch: string;
  title: string;
  body: string;
  url?: string;
  merged?: boolean;
  mergedAt?: string | null;
  mergeCommitSha?: string | null;
  baseRef: string;
  baseSha: string;
  headSha: string;
  number: number;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
}> {
  const match = prRef.match(/^(?:([^#]+)#)?(\d+)$/);
  if (!match) {
    const shown = prRef.length > 80 ? prRef.slice(0, 77) + '...' : prRef;
    throw new Error(
      `Cannot parse "${shown}" as a GitHub PR reference. ` +
        `Expected formats: owner/repo#number, just a PR number, or a GitHub PR URL.`,
    );
  }

  const repo = match[1] || '';
  const number = match[2];

  const pr = await github.rest<GitHubPR>('GET', `repos/${repo}/pulls/${number}`, opts);
  let mergeable: string | null = null;
  let mergeStateStatus: string | null = null;
  try {
    const view = await github.prView(repo, Number(number), ['mergeable', 'mergeStateStatus'], opts);
    mergeable = (view.mergeable as string | null | undefined) ?? null;
    mergeStateStatus = (view.mergeStateStatus as string | null | undefined) ?? null;
  } catch (err) {
    console.warn(
      `[github] merge state fetch for ${repo}#${number} failed (non-fatal): ${(err as Error).message}`,
    );
  }
  return {
    branch: pr.head.ref,
    title: pr.title,
    body: pr.body || '',
    url: pr.html_url,
    merged: pr.merged,
    mergedAt: pr.merged_at,
    mergeCommitSha: pr.merge_commit_sha,
    baseRef: pr.base.ref,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    number: pr.number,
    mergeable,
    mergeStateStatus,
  };
}

/** First parent of `sha`: the mainline commit a squash, merge or rebase landed on. */
export async function fetchCommitFirstParent(
  repo: string,
  sha: string,
  opts?: GhRequestOpts,
): Promise<string> {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repo format: ${repo}. Expected owner/repo.`);
  }
  if (!/^[0-9a-f]{40}$/i.test(sha))
    throw new Error('First-parent lookup requires a full commit SHA.');
  const commit = await github.rest<{ sha?: string; parents?: Array<{ sha?: string }> }>(
    'GET',
    `repos/${repo}/git/commits/${sha}`,
    opts,
  );
  const parent = commit.parents?.[0]?.sha;
  if (commit.sha !== sha || typeof parent !== 'string' || !/^[0-9a-f]{40}$/i.test(parent))
    throw new Error(`Commit ${sha} in ${repo} has no verifiable first parent.`);
  return parent;
}

// ─── PR Diff Files ───

export interface PRDiffFile {
  filename: string;
  status: string; // 'added' | 'removed' | 'modified' | 'renamed'
  additions: number;
  deletions: number;
  patch?: string;
}

export interface GitHubPrDiffOptions extends GhRequestOpts {
  baseSha?: string;
  headSha?: string;
}

export async function fetchPRDiffFiles(
  repo: string,
  prNumber: number,
  opts?: GitHubPrDiffOptions,
): Promise<PRDiffFile[]> {
  if (opts?.baseSha !== undefined || opts?.headSha !== undefined) {
    if (!opts.baseSha || !opts.headSha)
      throw new Error('Captured PR diff requires both base and head commit SHAs');
    return fetchGitHubCompareFiles(repo, opts.baseSha, opts.headSha, opts);
  }
  // Sanitize repo to prevent command injection (only allow owner/repo format)
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repo format: ${repo}. Expected owner/repo.`);
  }
  const files = await github.rest<
    Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }>
  >('GET', `repos/${repo}/pulls/${prNumber}/files`, { ...opts, paginate: true });

  return files.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch,
  }));
}

/** True when `ancestorSha` is reachable from `headSha`; false after a rebase or force-push. */
export async function isGitHubAncestor(
  repo: string,
  ancestorSha: string,
  headSha: string,
  opts?: GhRequestOpts,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repo format: ${repo}. Expected owner/repo.`);
  }
  if (!/^[0-9a-f]{7,40}$/i.test(ancestorSha) || !/^[0-9a-f]{7,40}$/i.test(headSha)) {
    throw new Error('GitHub ancestry check requires concrete commit SHAs.');
  }
  const result = await github.rest<{ status?: string }>(
    'GET',
    `repos/${repo}/compare/${ancestorSha}...${headSha}`,
    opts,
  );
  const status = result.status ?? '';
  return status === 'ahead' || status === 'identical';
}

export async function fetchGitHubCompareFiles(
  repo: string,
  baseSha: string,
  headSha: string,
  opts?: GhRequestOpts,
): Promise<PRDiffFile[]> {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repo format: ${repo}. Expected owner/repo.`);
  }
  if (!/^[0-9a-f]{7,40}$/i.test(baseSha) || !/^[0-9a-f]{7,40}$/i.test(headSha)) {
    throw new Error('GitHub compare requires concrete base and head commit SHAs.');
  }
  const comparison = await github.rest<{
    files?: Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }>;
  }>('GET', `repos/${repo}/compare/${baseSha}...${headSha}`, opts);
  return (comparison.files ?? []).map((file) => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch,
  }));
}
