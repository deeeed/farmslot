import type { Run } from '@farmslot/protocol';

import { resolveAgentTarget, selectAgentContext } from '../agents/contexts.js';
import type { loadSlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { normalizeRunner, sendRunnerInstructionSafely } from '../runners/registry.js';
import {
  resolveRunRetainedSessionBinding,
  retainedSessionSendOption,
} from '../runners/session-process.js';

export interface OffBranchInfo {
  runBranchExists: boolean;
  head: string | null;
}

export interface PublishNudgeTargetState {
  offBranch?: OffBranchInfo;
  describeOffBranch: (branch: string, off: OffBranchInfo) => string;
  offBranchRepair: (branch: string, off: OffBranchInfo) => string;
}

export async function deliverPublishNudge(
  run: Run,
  slotId: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  branch: string,
  mode: 'push' | 'commit',
  state: PublishNudgeTargetState,
): Promise<boolean> {
  const instruction = state.offBranch
    ? `Your completion signal was received but ${state.describeOffBranch(branch, state.offBranch)}. ` +
      `Farmslot verifies and publishes the run branch ${branch}. In ${vars.remoteRepo}: ` +
      `${state.offBranchRepair(branch, state.offBranch)}, then ` +
      `${mode === 'push' ? `publish it with: git push -u origin ${shellQuote(branch)}` : 'commit your task changes on it'}. ` +
      `Do not rename the run branch: a marker such as DO NOT MERGE belongs in the PR title or description. ` +
      `Verify with git status before finishing.`
    : mode === 'push'
      ? `Your completion signal was received but the branch is not published. In ${vars.remoteRepo}: ` +
        `stage and commit the changes that belong to your task (leave any unrelated files alone) ` +
        `with a Conventional Commit message describing the fix, then publish the branch with: git push. ` +
        `Verify with git status before finishing.`
      : `Your completion signal was received but ${vars.remoteRepo} still has uncommitted tracked changes. ` +
        `Work left uncommitted lives only in this slot and is destroyed when the slot is reclaimed. ` +
        `Stage and commit the tracked changes that belong to your task (leave unrelated untracked leftovers alone) ` +
        `with a Conventional Commit message. Pushing is not required here. ` +
        `Verify with git status before finishing.`;
  if (run.transport === 'native') {
    const { sendNativeWorkerInstruction } = await import('../runners/native/worker-control.js');
    const outcome = await sendNativeWorkerInstruction({
      runId: run.id,
      slotId,
      role: 'primary',
      key: `push-verification:${mode}:${branch}`,
      text: instruction,
    });
    return outcome === 'confirmed';
  }
  const target = await resolveAgentTarget(slotId, { runId: run.id, role: 'primary' });
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  const retainedSession = resolveRunRetainedSessionBinding(run, primaryContext);
  return sendRunnerInstructionSafely(
    vars,
    target.target,
    normalizeRunner(run.metrics.runner),
    instruction,
    'push-verification',
    undefined,
    {
      forceBusyPoll: true,
      recovery: { runId: run.id },
      ...retainedSessionSendOption(retainedSession),
    },
  );
}
