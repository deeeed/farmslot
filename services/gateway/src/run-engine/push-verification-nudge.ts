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

export type PublishNudgeResult = 'confirmed' | 'uncertain' | 'not-attempted';

export function buildPublishNudgeInstruction(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  branch: string,
  mode: 'push' | 'commit',
  state: PublishNudgeTargetState,
): string {
  if (state.offBranch) {
    return (
      `Your completion signal was received but ${state.describeOffBranch(branch, state.offBranch)}. ` +
      `Farmslot verifies and publishes the run branch ${branch}. In ${vars.remoteRepo}: ` +
      `${state.offBranchRepair(branch, state.offBranch)}, then ` +
      `${mode === 'push' ? `publish it with: git push -u origin ${shellQuote(branch)}` : 'commit your task changes on it'}. ` +
      `Do not rename the run branch: a marker such as DO NOT MERGE belongs in the PR title or description. ` +
      `Verify with git status before finishing.`
    );
  }
  if (mode === 'push') {
    return (
      `Your completion signal was received but the branch is not published. In ${vars.remoteRepo}: ` +
      `stage and commit the changes that belong to your task (leave any unrelated files alone) ` +
      `with a Conventional Commit message describing the fix, then publish the branch with: git push. ` +
      `Verify with git status before finishing.`
    );
  }
  return (
    `Your completion signal was received but ${vars.remoteRepo} still has uncommitted tracked changes. ` +
    `Work left uncommitted lives only in this slot and is destroyed when the slot is reclaimed. ` +
    `Stage and commit the tracked changes that belong to your task (leave unrelated untracked leftovers alone) ` +
    `with a Conventional Commit message. Pushing is not required here. ` +
    `Verify with git status before finishing.`
  );
}

export async function deliverPublishNudge(
  run: Run,
  slotId: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  branch: string,
  mode: 'push' | 'commit',
  state: PublishNudgeTargetState,
  options?: { instruction?: string; signal?: AbortSignal },
): Promise<PublishNudgeResult> {
  if (options?.signal?.aborted) return 'not-attempted';
  const instruction =
    options?.instruction ?? buildPublishNudgeInstruction(vars, branch, mode, state);
  if (run.transport === 'native') {
    const { sendNativeWorkerInstruction } = await import('../runners/native/worker-control.js');
    const outcome = await sendNativeWorkerInstruction({
      runId: run.id,
      slotId,
      role: 'primary',
      key: `push-verification:${mode}:${branch}`,
      text: instruction,
      assertCurrent: () => {
        if (options?.signal?.aborted) throw new Error('Publish nudge aborted');
      },
    });
    if (outcome === 'confirmed') return 'confirmed';
    if (outcome === 'not-attempted') return 'not-attempted';
    return 'uncertain';
  }
  const target = await resolveAgentTarget(slotId, { runId: run.id, role: 'primary' });
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  const retainedSession = resolveRunRetainedSessionBinding(run, primaryContext);
  const sent = await sendRunnerInstructionSafely(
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
  return sent ? 'confirmed' : 'not-attempted';
}

export async function tryDeliverPublishNudge(
  run: Run,
  slotId: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  branch: string,
  mode: 'push' | 'commit',
  state: PublishNudgeTargetState,
  label: string,
  options?: { instruction?: string; signal?: AbortSignal },
): Promise<PublishNudgeResult> {
  if (options?.signal?.aborted) return 'not-attempted';
  try {
    const outcome = await deliverPublishNudge(run, slotId, vars, branch, mode, state, options);
    console.log(
      `[push-verification] run ${run.id.slice(0, 8)} — ${label} ${outcome === 'confirmed' ? 'delivered' : `NOT delivered (${outcome})`}`,
    );
    return outcome;
  } catch (err) {
    // Target resolution can fail when the worker session is gone (relaunch
    // left a bare shell); the bounded wait still gives a mid-push worker time
    // to land, then verification surfaces unverified loudly.
    console.warn(
      `[push-verification] run ${run.id.slice(0, 8)} — ${label} failed: ${(err as Error).message}`,
    );
    return options?.signal?.aborted ? 'not-attempted' : 'uncertain';
  }
}

export interface PublishNudgeController {
  isNudged: () => boolean;
  sendInitial: (state: PublishNudgeTargetState) => Promise<void>;
  retryIfNative: (state: PublishNudgeTargetState) => Promise<void>;
}

export function createPublishNudgeController(
  run: Run,
  slotId: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  branch: string,
  mode: 'push' | 'commit',
  signal?: AbortSignal,
): PublishNudgeController {
  let nudged = false;
  let frozenInstruction: string | undefined;
  return {
    isNudged: () => nudged,
    sendInitial: async (state) => {
      const instruction = buildPublishNudgeInstruction(vars, branch, mode, state);
      const outcome = await tryDeliverPublishNudge(
        run,
        slotId,
        vars,
        branch,
        mode,
        state,
        'publish nudge',
        { instruction, signal },
      );
      nudged = outcome === 'confirmed';
      if (outcome === 'uncertain') frozenInstruction = instruction;
    },
    retryIfNative: async (state) => {
      if (run.transport !== 'native' || nudged) return;
      const instruction =
        frozenInstruction ?? buildPublishNudgeInstruction(vars, branch, mode, state);
      const outcome = await tryDeliverPublishNudge(
        run,
        slotId,
        vars,
        branch,
        mode,
        state,
        'native publish nudge retry',
        { instruction, signal },
      );
      nudged = outcome === 'confirmed';
      if (outcome === 'uncertain') frozenInstruction = instruction;
    },
  };
}
