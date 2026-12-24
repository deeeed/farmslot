import { randomUUID } from 'node:crypto';

import type { ExecResult, SlotPrepareParams } from '@farmslot/protocol';

import { execOnSlot, type RawProjectJson, type SlotVars } from '../../core/index.js';
import { slotGitMutations } from '../../run-lifecycle/validation-run-commits.js';

import type { createPrepareGitTimer } from './prepare-git-timing.js';
import type { RetainNestedCheckouts } from './prepare-nested-checkouts.js';
import type { SlotPrepareInternalOptions } from './shared.js';

interface PrepareGitMutationInput {
  vars: SlotVars;
  projectJson: RawProjectJson;
  params: Pick<SlotPrepareParams, 'runId' | 'requestId' | 'branch'>;
  opts?: SlotPrepareInternalOptions;
  defaultBranch: string;
  /** Commits prepare can move to besides its base, as resolved when each command runs. */
  targetShas: () => Array<string | undefined>;
  timeGit: ReturnType<typeof createPrepareGitTimer>;
  retainNested: RetainNestedCheckouts;
  checkAborted: () => void;
}

/**
 * One capture for the prepare's guarded commands: the first parks the threatened work, covering
 * the trees the prepare can move to; later ones only check nothing else wrote in between.
 */
export function createPrepareGitMutations(input: PrepareGitMutationInput) {
  const { vars, params, opts, defaultBranch, timeGit, retainNested } = input;
  const operationKey = params.runId ?? params.requestId ?? randomUUID();
  const guardedGit = slotGitMutations(
    vars,
    input.projectJson,
    () => ({
      defaultBranch,
      runId: params.runId,
      operationKey,
      blindBaseSha: opts?.blindBaseSha,
      blindRepoKey: opts?.blindRepoKey,
      targetBranches: [defaultBranch, ...(params.branch ? [params.branch] : [])],
      verifyWork: async () => input.checkAborted(),
    }),
    () => [
      ...new Set(
        [opts?.blindBaseSha ?? `origin/${defaultBranch}`, ...input.targetShas()].filter(
          (tree): tree is string => Boolean(tree),
        ),
      ),
    ],
    execOnSlot,
  );
  return (op: string, cmd: string, trees: string[] = []): Promise<ExecResult> =>
    timeGit(op, () => retainNested(op, () => guardedGit(cmd, trees)), 'guarded-mutation');
}
