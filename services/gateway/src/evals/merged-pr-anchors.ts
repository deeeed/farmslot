import { parseUnifiedDiff } from '@farmslot/protocol/unified-diff';

import { fetchCommitFirstParent, fetchPRDiffFiles } from '../external/github.js';
import { github } from '../integrations/github-client.js';

import { FULL_COMMIT } from './blind-inputs.js';

/** A changed file and its line counts, from the PR file list or the landed diff. */
export interface ChangedFileStat {
  path: string;
  additions: number;
  deletions: number;
}

export interface MergedPrAnchors {
  baseSha: string;
  headSha: string;
  prBaseSha: string;
  prHeadSha: string;
}

/**
 * Pin a merged PR to the commit it landed on (`mergeCommitSha^1`). GitHub's
 * `base.sha` is only the base branch tip when the PR was last synced, so on a
 * squash merge it can sit hundreds of files behind the real landing point.
 * The landed change must be the PR's own change, file by file and line count by
 * line count: a multi-commit rebase merge lands several commits, and its first
 * parent would already hold all but the last.
 */
export function pinMergedPrAnchors(input: {
  mergeCommitSha: string;
  firstParentSha: string;
  prBaseSha: string;
  prHeadSha: string;
  landedFiles: readonly ChangedFileStat[];
  prFiles: readonly ChangedFileStat[];
}): MergedPrAnchors {
  if (!FULL_COMMIT.test(input.firstParentSha) || input.firstParentSha === input.mergeCommitSha)
    throw new Error('A merged PR eval source requires a distinct first-parent base commit.');
  const stat = (file: ChangedFileStat) => `+${file.additions}/-${file.deletions}`;
  const landed = new Map(input.landedFiles.map((file) => [file.path, stat(file)]));
  if (
    landed.size === 0 ||
    landed.size !== input.landedFiles.length ||
    landed.size !== input.prFiles.length ||
    input.prFiles.some((file) => landed.get(file.path) !== stat(file))
  )
    throw new Error(
      'The merge commit does not land exactly the PR change on its first parent (multi-commit rebase merge?). Use a git-ref source with an explicit base and head.',
    );
  return {
    baseSha: input.firstParentSha,
    headSha: input.mergeCommitSha,
    prBaseSha: input.prBaseSha,
    prHeadSha: input.prHeadSha,
  };
}

/**
 * Resolve the landed range of a merged PR: its merge commit's first parent and
 * the merge commit itself, with that range's native diff and per-file counts.
 * Counts come from the diff itself, so the compare API's 300-file list cap
 * never truncates them.
 */
export async function resolveLandedPrRange(
  repo: string,
  pr: {
    number: number;
    mergeCommitSha?: string | null;
    baseSha: string;
    headSha: string;
  },
): Promise<{ anchors: MergedPrAnchors; files: ChangedFileStat[]; diffText: string }> {
  if (!pr.mergeCommitSha || !FULL_COMMIT.test(pr.mergeCommitSha))
    throw new Error('A merged PR eval source requires its full merge commit SHA.');
  const mergeCommitSha = pr.mergeCommitSha;
  const firstParentSha = await fetchCommitFirstParent(repo, mergeCommitSha);
  const [diffText, prFiles] = await Promise.all([
    github.rest<string>('GET', `repos/${repo}/compare/${firstParentSha}...${mergeCommitSha}`, {
      headers: { Accept: 'application/vnd.github.diff' },
      raw: true,
    }),
    fetchPRDiffFiles(repo, pr.number),
  ]);
  const files = parseUnifiedDiff(diffText ?? '').map(({ path, additions, deletions }) => ({
    path,
    additions,
    deletions,
  }));
  const anchors = pinMergedPrAnchors({
    mergeCommitSha,
    firstParentSha,
    prBaseSha: pr.baseSha,
    prHeadSha: pr.headSha,
    landedFiles: files,
    prFiles: prFiles.map(({ filename, additions, deletions }) => ({
      path: filename,
      additions,
      deletions,
    })),
  });
  return { anchors, files, diffText: diffText ?? '' };
}
