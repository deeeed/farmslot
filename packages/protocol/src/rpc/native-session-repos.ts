// Shared GitHub PR URL parsing, multi-repo derivation, and badge formatters for native sessions.
import { githubPullUrl } from '../integrations/github-ref.js';

import type {
  NativeSessionCwdGit,
  NativeSessionLinkSource,
  NativeSessionPrLinkInput,
  NativeSessionPrRole,
  NativeSessionWorkLinks,
} from './native-session-links.js';

const GITHUB_PR_PATH_RE =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})(?:\/(?:files|commits|checks)?)?$/;

/** Max secondary repositories serialized on list rows; full list is fetched on demand via detail. */
export const NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP = 10;

export interface NativeSessionPrLink {
  host: string;
  repo: string;
  number: number;
  url: string;
  branch?: string;
  /** Merged or closed, as its monitor last saw it. Set on reads, never stored. */
  finished?: true;
  role?: NativeSessionPrRole;
  source: NativeSessionLinkSource;
  attachedAt: string;
}

type SortablePrLink = Pick<NativeSessionPrLink, 'number' | 'finished' | 'role' | 'attachedAt'>;

function comparePrLinks(a: SortablePrLink, b: SortablePrLink): number {
  const finished = Number(a.finished ?? false) - Number(b.finished ?? false);
  const created = Number(b.role === 'created') - Number(a.role === 'created');
  const newest = a.attachedAt < b.attachedAt ? 1 : a.attachedAt > b.attachedAt ? -1 : 0;
  return finished || created || newest || b.number - a.number;
}

/**
 * The order PR pills show in: open PRs before finished ones, then the PRs the session opened, then
 * the newest link. Stored links keep the order they were attached in.
 */
export function sortNativeSessionPrs<T extends SortablePrLink>(prs: readonly T[]): T[] {
  return [...prs].sort(comparePrLinks);
}

/** Proof that the session opened a PR outranks an earlier automatic link that only named it. */
export function markCreated(prs: unknown[], at: number, proof: unknown): void {
  const existing = prs[at] as NativeSessionPrLink;
  const weaker = existing.source === 'auto' && (existing.role ?? 'linked') === 'linked';
  if (weaker && (proof as NativeSessionPrLink).role === 'created')
    prs[at] = { ...existing, role: 'created' };
}

/** The configured project a session works on, resolved by the gateway and never stored. */
export interface NativeSessionProject {
  id: string;
  /** The project's name for people: its id without the pack suffix. */
  label: string;
  /** `owner/repo` the project declares. */
  repo?: string;
  /** The pool slot whose folder is the session's. Absent for a worktree outside the pool. */
  slotId?: string;
}

export interface NativeSessionRepoResolution {
  /** Primary repo: `explicit repo -> cwd git repo -> sole linked PR repo -> project`. */
  primaryRepo?: string;
  /** Distinct linked PR repos other than `primaryRepo`, in first-seen order (bounded on list rows). */
  secondaryRepos: string[];
  /** Exact secondary repo count when `secondaryRepos` is truncated; omitted when equal to length. */
  secondaryRepoCount?: number;
}

/** Bounds a secondary-repo list for compact list-row projections while retaining the exact total. */
export function boundSecondaryRepos(secondaryRepos: readonly string[]): {
  secondaryRepos: string[];
  secondaryRepoCount?: number;
} {
  if (secondaryRepos.length <= NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP) {
    return { secondaryRepos: [...secondaryRepos] };
  }
  return {
    secondaryRepos: secondaryRepos.slice(0, NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP),
    secondaryRepoCount: secondaryRepos.length,
  };
}

export function nativeSessionGitHubPrLink(ref: {
  repo: string;
  number: number;
}): NativeSessionPrLinkInput {
  return {
    host: 'github.com',
    repo: ref.repo,
    number: ref.number,
    url: githubPullUrl(ref),
    role: 'linked',
  };
}

/**
 * Parses a strict `https://github.com/<owner>/<repo>/pull/<N>` URL into a PR work-link input.
 * Rejects non-HTTPS, non-GitHub hosts, credentials, ports, traversal segments, and non-PR paths.
 */
export function parseGitHubPrWorkLinkFromUrl(
  raw: string | null | undefined,
): NativeSessionPrLinkInput | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    (host !== 'github.com' && host !== 'www.github.com') ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return undefined;
  }
  const match = GITHUB_PR_PATH_RE.exec(parsed.pathname);
  if (!match) return undefined;
  const [, owner, name, rawNumber] = match;
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') {
    return undefined;
  }
  return nativeSessionGitHubPrLink({
    repo: `${owner}/${name}`,
    number: Number(rawNumber),
  });
}

/**
 * Resolves a session's primary repository and secondary linked-PR repositories:
 * `explicit repo -> cwd git repo -> sole linked PR repo -> project`.
 * Never mutates `workLinks`; `secondaryRepos` lists every unique linked PR repo that differs
 * from `primaryRepo` (case-insensitively), preserving first-seen casing and order.
 */
export function resolveNativeSessionRepos(
  links: Partial<Pick<NativeSessionWorkLinks, 'repo' | 'project'>> & {
    prs?: readonly Pick<NativeSessionPrLink, 'repo'>[];
  } = {},
  detected?: NativeSessionCwdGit,
  extraPrs?: readonly Pick<NativeSessionPrLink, 'repo'>[],
): NativeSessionRepoResolution {
  const uniquePrRepos: string[] = [];
  const seenPrRepos = new Set<string>();
  for (const pr of [...(links.prs ?? []), ...(extraPrs ?? [])]) {
    const repo = pr.repo.trim();
    if (!repo) continue;
    const key = repo.toLowerCase();
    if (seenPrRepos.has(key)) continue;
    seenPrRepos.add(key);
    uniquePrRepos.push(repo);
  }
  const explicitRepo = links.repo?.trim() || undefined;
  const cwdRepo = detected?.repo?.trim() || undefined;
  const solePrRepo = uniquePrRepos.length === 1 ? uniquePrRepos[0] : undefined;
  const project = links.project?.trim() || undefined;
  const primaryRepo = explicitRepo ?? cwdRepo ?? solePrRepo ?? project;
  const primaryKey = primaryRepo?.toLowerCase();
  const secondaryRepos = primaryKey
    ? uniquePrRepos.filter((repo) => repo.toLowerCase() !== primaryKey)
    : uniquePrRepos;
  return {
    ...(primaryRepo ? { primaryRepo } : {}),
    secondaryRepos,
  };
}

/** Whether `queryRepo` matches the resolved primary repo, any linked PR repo, or projected secondary repos. */
export function matchesNativeSessionRepo(
  queryRepo: string,
  primaryRepo: string | undefined,
  prs: readonly Pick<NativeSessionPrLink, 'repo'>[],
  project?: string,
  secondaryRepos?: readonly string[],
): boolean {
  const needle = queryRepo.toLowerCase();
  const effectivePrimary = (primaryRepo ?? project)?.toLowerCase();
  if (effectivePrimary === needle) return true;
  if (prs.some((pr) => pr.repo.toLowerCase() === needle)) return true;
  return (secondaryRepos ?? []).some((repo) => repo.toLowerCase() === needle);
}

/** Compact multi-repo pill label: `+1 repo`, `+2 repos`. */
export function formatSecondaryReposBadge(count: number): string {
  return count === 1 ? '+1 repo' : `+${count} repos`;
}

/** Full-list tooltip for multi-repo pills (primary repo first when present, then secondary repos). */
export function formatSecondaryReposTooltip(
  primaryRepo: string | undefined,
  secondaryRepos: readonly string[],
  totalSecondaryCount = secondaryRepos.length,
): string {
  const all = [...(primaryRepo ? [primaryRepo] : []), ...secondaryRepos];
  const hidden = Math.max(0, totalSecondaryCount - secondaryRepos.length);
  const suffix = hidden > 0 ? `, +${hidden} more` : '';
  return `Repos: ${all.join(', ')}${suffix}`;
}

/** Accessible label for Companion's multi-repo badge. */
export function formatSecondaryReposAccessibleLabel(
  primaryRepo: string | undefined,
  secondaryRepos: readonly string[],
  totalSecondaryCount = secondaryRepos.length,
): string {
  const count = Math.max(totalSecondaryCount, secondaryRepos.length);
  const all = [...(primaryRepo ? [primaryRepo] : []), ...secondaryRepos];
  const hidden = Math.max(0, count - secondaryRepos.length);
  const suffix = hidden > 0 ? `, +${hidden} more` : '';
  return `${formatSecondaryReposBadge(count)}: ${all.join(', ')}${suffix}`;
}

/** Compact PR stack count indicator in `PR / Work` view: `+1 PR`, `+2 PRs`. */
export function formatPrStackBadge(prCount: number): string {
  const extra = prCount - 1;
  return extra === 1 ? '+1 PR' : `+${extra} PRs`;
}

/** Full-list tooltip / accessible description for stacked PRs. */
export function formatPrStackTooltip(
  prs: readonly { repo: string; number: number }[],
  prCount: number,
): string {
  const listed = prs.map((pr) => `${pr.repo}#${pr.number}`);
  const hidden = prCount - listed.length;
  const suffix = hidden > 0 ? `, +${hidden} more` : '';
  return listed.length > 0
    ? `PRs (${prCount}): ${listed.join(', ')}${suffix}`
    : `${prCount} linked PRs`;
}
