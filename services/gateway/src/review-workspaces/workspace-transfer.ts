import type { ReviewWorkspaceBinding, Run } from '@farmslot/protocol';

import { claimReviewWorkspaceTransfer } from '../runs/store.js';
import { workspaceTerminalOperation } from '../runtime/workspace-terminal.js';

/** Carry abandoned native worker cleanup metadata across workspace transfers. */
export function inheritedAbandonedNativeStates(
  originalBinding: ReviewWorkspaceBinding | undefined,
  prior: Run | undefined,
): Pick<ReviewWorkspaceBinding, 'abandonedNativeStates'> {
  if (originalBinding?.abandonedNativeStates?.length)
    return { abandonedNativeStates: originalBinding.abandonedNativeStates };
  if (prior?.reviewWorkspace?.abandonedNativeStates?.length)
    return { abandonedNativeStates: structuredClone(prior.reviewWorkspace.abandonedNativeStates) };
  return {};
}

/** Claim durable transfer ownership, stop any prior review shell, and clean prior skill links. */
export async function finishWorkspaceTransfer(input: {
  prior: Run;
  baseline: Run;
  history: readonly Run[];
  runId: string;
  initialGeneration: number;
  reviewId: string;
  assertAllocationCurrent: () => Run;
  assertCurrent: () => void | Promise<void>;
  removeSkills: (prior: Run) => Promise<void>;
}): Promise<void> {
  const { resolveWorkspaceContinuationSource } = await import('./continuity.js');
  await claimReviewWorkspaceTransfer(
    input.prior.id,
    input.prior.reviewWorkspace!,
    { runId: input.runId, generation: input.initialGeneration },
    (candidate) => {
      if (
        resolveWorkspaceContinuationSource(
          input.assertAllocationCurrent(),
          candidate.id === input.baseline.id ? candidate : input.baseline,
          (id) =>
            id === candidate.id ? candidate : input.history.find((previous) => previous.id === id),
          input.reviewId,
        ).id !== candidate.id
      )
        throw new Error('Review workspace ownership changed before transfer');
    },
  );
  await input.assertCurrent();
  await workspaceTerminalOperation(input.prior, 'stop');
  await input.assertCurrent();
  await input.removeSkills(input.prior);
  await input.assertCurrent();
}
