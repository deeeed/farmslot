// A committed base..head range read from GitHub, shared by the profiles that supply one to a worker.
import { isRecord } from '@farmslot/protocol';

import type { GitHubService } from '../integrations/github-client.js';

import { FULL_COMMIT } from './blind-inputs.js';

export interface CommittedRange {
  baseSha: string;
  headSha: string;
  treeSha: string;
  /** The range's unified diff, byte for byte as GitHub serves it. */
  diffText: string;
}

/** What each profile says when a part of its range cannot be verified. */
export interface CommittedRangeRefusals {
  commit: string;
  base: string;
  ancestor: string;
}

const fullCommit = (value: unknown): value is string =>
  typeof value === 'string' && FULL_COMMIT.test(value);

/** Verifies that both commits exist and that the base is the head's ancestor. */
export async function fetchCommittedRange(
  anchors: { repository: string; headSha: string; baseSha?: string },
  request: GitHubService,
  refusals: CommittedRangeRefusals,
): Promise<CommittedRange> {
  const { repository, headSha } = anchors;
  const commit: unknown = await request.rest<unknown>(
    'GET',
    `repos/${repository}/git/commits/${headSha}`,
  );
  if (
    !isRecord(commit) ||
    commit.sha !== headSha ||
    !isRecord(commit.tree) ||
    !fullCommit(commit.tree.sha)
  )
    throw new Error(refusals.commit);
  const parent: unknown = Array.isArray(commit.parents) ? commit.parents[0] : undefined;
  const baseSha = anchors.baseSha ?? (isRecord(parent) ? parent.sha : undefined);
  if (!fullCommit(baseSha) || baseSha === headSha) throw new Error(refusals.base);
  const compare = `repos/${repository}/compare/${baseSha}...${headSha}`;
  const metadata: unknown = await request.rest<unknown>('GET', compare);
  if (
    !isRecord(metadata) ||
    !isRecord(metadata.merge_base_commit) ||
    metadata.merge_base_commit.sha !== baseSha
  )
    throw new Error(refusals.ancestor);
  const diffText = await request.rest<string>('GET', compare, {
    headers: { Accept: 'application/vnd.github.diff' },
    raw: true,
  });
  return { baseSha, headSha, treeSha: commit.tree.sha, diffText };
}
