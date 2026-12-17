import type { ReviewDiffSnapshot, Run } from '@farmslot/protocol';

import {
  getProjectField,
  loadSlotVars,
  type ProjectVars,
  SlotConfigError,
} from '../core/config.js';
import { captureCurrentReviewSnapshot, unavailableReviewSnapshot } from '../review/snapshots.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';

/**
 * The slot HEAD compared with its publication base. Evidence admission reads its proven merge
 * base as an unchanged baseline, so package preparation and a direct completion resolve it the
 * same way. Without a slot it is unavailable, which admits nothing.
 */
export async function localPublicationComparison(
  run: Pick<Run, 'slotId'>,
  baseBranch: string,
): Promise<{ snapshot: ReviewDiffSnapshot; diffText?: string }> {
  let snapshot = unavailableReviewSnapshot('missing-slot');
  let diffText: string | undefined;
  if (run.slotId) {
    let vars: Awaited<ReturnType<typeof loadSlotVars>> | null = null;
    try {
      vars = await loadSlotVars(run.slotId);
    } catch (error) {
      if (!(error instanceof SlotConfigError) || error.code !== 'SLOT_NOT_FOUND') throw error;
      // A removed slot must not make the package impossible to inspect.
      snapshot = unavailableReviewSnapshot('slot-load-error', (error as Error).message);
    }
    if (vars)
      ({ snapshot, diffText } = await captureCurrentReviewSnapshot(vars, { baseRef: baseBranch }));
  }
  // The target is captured even when Git cannot supply a diff. This does not
  // make the unavailable snapshot a passing review or bypass its explicit override.
  if (snapshot.source === 'unavailable')
    snapshot = { ...snapshot, baseRef: `origin/${baseBranch}` };
  return { snapshot, diffText };
}

/**
 * The comparison a completion admits evidence against: the package's frozen one, else the
 * slot's own, so a direct completion admits what package preparation would. A review run
 * publishes no evidence of its own.
 */
export async function completionPublicationComparison(
  run: Pick<Run, 'flowType' | 'slotId' | 'stack' | 'parentRunId'>,
  frozen: ReviewDiffSnapshot | undefined,
  projectVars: Pick<ProjectVars, 'projectJson'> | null,
): Promise<ReviewDiffSnapshot | undefined> {
  if (frozen || run.flowType === 'review-pr') return frozen;
  const defaultBranch = projectVars && getProjectField(projectVars.projectJson, 'default_branch');
  return (await localPublicationComparison(run, await publicationBaseForRun(run, defaultBranch)))
    .snapshot;
}
