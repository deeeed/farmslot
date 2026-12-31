import type { ReviewMode, Run } from '@farmslot/protocol';

import { stackPrBase } from '../run-engine/stack-base.js';

export interface ReviewBaseOverride {
  /** Compare with this commit or branch instead of the run's own review base. */
  baseRef?: string;
  /** Review exactly these commits, whatever the checkout has moved to since. */
  commits?: { baseSha: string; headSha: string };
}

/** What the snapshot compares, for a review of the checkout or of named commits. */
export function reviewRange(input: ReviewBaseOverride & { mode: ReviewMode }) {
  return {
    mode: input.mode,
    ...(input.commits
      ? { committedBaseSha: input.commits.baseSha, committedHeadSha: input.commits.headSha }
      : {}),
  };
}

export async function reviewBaseRef(run: Run, override?: string): Promise<string | undefined> {
  return override ?? (await stackPrBase(run)) ?? run.repeatReviewContext?.baseRef;
}
