import type { Run } from '@farmslot/protocol';

import { stackPrBase } from '../run-engine/stack-base.js';

export interface ReviewBaseOverride {
  /** Compare with this commit or branch instead of the run's own review base. */
  baseRef?: string;
}

export async function reviewBaseRef(run: Run, override?: string): Promise<string | undefined> {
  return override ?? (await stackPrBase(run)) ?? run.repeatReviewContext?.baseRef;
}
