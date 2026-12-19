import { fetchCommitFirstParent, fetchPRDiffFiles, type PRDiffFile } from '../external/github.js';

import { FULL_COMMIT } from './blind-inputs.js';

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
 * The landed change must touch the PR's own files: a multi-commit rebase merge
 * lands several commits, and its first parent would hide all but the last.
 */
export function pinMergedPrAnchors(input: {
  mergeCommitSha: string;
  firstParentSha: string;
  prBaseSha: string;
  prHeadSha: string;
  landedFiles: readonly string[];
  prFiles: readonly string[];
}): MergedPrAnchors {
  if (!FULL_COMMIT.test(input.firstParentSha) || input.firstParentSha === input.mergeCommitSha)
    throw new Error('A merged PR eval source requires a distinct first-parent base commit.');
  const landed = new Set(input.landedFiles);
  const pr = new Set(input.prFiles);
  if (landed.size === 0 || landed.size !== pr.size || [...pr].some((file) => !landed.has(file)))
    throw new Error(
      'The merge commit does not land exactly the PR files on its first parent (multi-commit rebase merge?). Use a git-ref source with an explicit base and head.',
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
 * the merge commit itself, with the files that range changes.
 */
export async function resolveLandedPrRange(
  repo: string,
  pr: {
    number: number;
    mergeCommitSha?: string | null;
    baseSha: string;
    headSha: string;
  },
): Promise<{ anchors: MergedPrAnchors; files: PRDiffFile[] }> {
  if (!pr.mergeCommitSha || !FULL_COMMIT.test(pr.mergeCommitSha))
    throw new Error('A merged PR eval source requires its full merge commit SHA.');
  const mergeCommitSha = pr.mergeCommitSha;
  const firstParentSha = await fetchCommitFirstParent(repo, mergeCommitSha);
  const [files, prFiles] = await Promise.all([
    fetchPRDiffFiles(repo, pr.number, { baseSha: firstParentSha, headSha: mergeCommitSha }),
    fetchPRDiffFiles(repo, pr.number),
  ]);
  const anchors = pinMergedPrAnchors({
    mergeCommitSha,
    firstParentSha,
    prBaseSha: pr.baseSha,
    prHeadSha: pr.headSha,
    landedFiles: files.map((file) => file.filename),
    prFiles: prFiles.map((file) => file.filename),
  });
  return { anchors, files };
}
