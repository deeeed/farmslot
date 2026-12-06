import path from 'node:path';

import type { MachineParkRecord, MachineParkWorkspace, Run } from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { shellQuote } from '../core/tmux.js';

import {
  type ColdContinuationArtifacts,
  collectColdContinuationArtifacts,
} from './cold-continuation.js';
import type { ParkWorkspaceInspection, SlotCommandExecutor } from './types.js';
import {
  captureParkedWipSnapshot,
  inspectDirtyWorkspaceBudget,
  restoreParkedWipSnapshot,
} from './wip-snapshot.js';

export interface DefaultWorkspaceOps {
  inspectParkWorkspace(run: Run): Promise<ParkWorkspaceInspection>;
  detachParkedWorkspace(
    run: Run,
    expected: MachineParkWorkspace,
  ): Promise<Partial<Pick<MachineParkWorkspace, 'wipRef' | 'wipSha' | 'baseSha'>> | void>;
  reattachParkedWorkspace(run: Run, workspace: MachineParkWorkspace): Promise<void>;
  preservedBranchTip(run: Run, workspace: MachineParkWorkspace): Promise<string | null>;
  readColdContinuationArtifacts(
    run: Run,
    record: MachineParkRecord,
  ): Promise<ColdContinuationArtifacts>;
}

/**
 * Slot git workspace operations parameterized on the host executor so only the
 * composition root holds the restricted `core/exec` import.
 */
export function createDefaultWorkspaceOps(execSlot: SlotCommandExecutor): DefaultWorkspaceOps {
  /**
   * Read the slot working tree's branch identity. Read-only: no checkout, no
   * reset, no index write. A detached HEAD reports `branch: null` — there is no
   * branch ref at risk, so nothing needs preserving.
   */
  const inspectParkWorkspace = async (run: Run): Promise<ParkWorkspaceInspection> => {
    if (!run.slotId) throw new Error('run has no slot');
    const vars = await loadSlotVars(run.slotId);
    const repo = shellQuote(vars.remoteRepo);
    const exec = (command: string, options?: { timeout?: number }) =>
      execSlot(vars, command, options);
    const [headRef, headSha, budget] = await Promise.all([
      execSlot(vars, `cd ${repo} && git rev-parse --abbrev-ref HEAD`, { timeout: 15_000 }),
      execSlot(vars, `cd ${repo} && git rev-parse HEAD`, { timeout: 15_000 }),
      inspectDirtyWorkspaceBudget(exec, vars.remoteRepo),
    ]);
    if (headRef.exitCode !== 0 || headSha.exitCode !== 0) {
      throw new Error(
        `git identity unreadable in ${vars.remoteRepo}: ${
          (headRef.stderr || headSha.stderr).slice(-200) || 'no detail'
        }`,
      );
    }
    const ref = headRef.stdout.trim();
    return {
      branch: ref && ref !== 'HEAD' ? ref : null,
      headSha: headSha.stdout.trim() || null,
      dirtyPaths: budget.dirtyPaths,
      dirtyBytes: budget.dirtyBytes,
      ...(budget.refusalReason ? { wipRefusalReason: budget.refusalReason } : {}),
    };
  };

  /**
   * Detach the working tree from the parked branch after re-proving nothing moved
   * since the preview. When the tree has uncommitted changes, captures a
   * non-destructive WIP snapshot under `refs/farmslot/parked-wip/<runId>` before
   * cleaning and detaching so the slot is immediately dispatchable by another run.
   */
  const detachParkedWorkspace = async (
    run: Run,
    expected: MachineParkWorkspace,
  ): Promise<Partial<Pick<MachineParkWorkspace, 'wipRef' | 'wipSha' | 'baseSha'>> | void> => {
    const current = await inspectParkWorkspace(run);
    if (current.branch === null) {
      if (current.headSha !== expected.headSha) {
        throw new Error(
          `working tree is already detached at ${current.headSha ?? 'unknown'}, not the reviewed ${expected.headSha}`,
        );
      }
      if (current.dirtyPaths.length > 0) {
        throw new Error(
          `working tree is detached and dirty; refusing to discard changes: ${current.dirtyPaths.slice(0, 10).join(', ')}`,
        );
      }
      return;
    }
    if (current.branch !== expected.branch || current.headSha !== expected.headSha) {
      throw new Error(
        `working tree moved to ${current.branch}@${current.headSha ?? 'unknown'} since the preview reviewed ${expected.branch}@${expected.headSha}`,
      );
    }
    const vars = await loadSlotVars(run.slotId!);
    if (current.dirtyPaths.length > 0) {
      if (current.wipRefusalReason) {
        throw new Error(current.wipRefusalReason);
      }
      return captureParkedWipSnapshot(
        (command, options) => execSlot(vars, command, options),
        vars.remoteRepo,
        {
          runId: run.id,
          branch: expected.branch,
          baseSha: expected.headSha,
        },
      );
    }
    const detached = await execSlot(
      vars,
      withFarmGitConfig(
        `cd ${shellQuote(vars.remoteRepo)} && git checkout --detach ${shellQuote(expected.headSha)}`,
      ),
      { timeout: 60_000 },
    );
    if (detached.exitCode !== 0) {
      throw new Error(
        `git checkout --detach failed in ${vars.remoteRepo}: ${detached.stderr.slice(-200) || detached.stdout.slice(-200)}`,
      );
    }
  };

  /**
   * Put the parked branch back in the working tree at the exact tip the park
   * detached from, restoring any captured WIP snapshot cleanly without creating a
   * stray commit on the user's branch. Fails closed if the branch tip diverged.
   */
  const reattachParkedWorkspace = async (
    run: Run,
    workspace: MachineParkWorkspace,
  ): Promise<void> => {
    if (!run.slotId) throw new Error('run has no slot');
    const vars = await loadSlotVars(run.slotId);
    await restoreParkedWipSnapshot(
      (command, options) => execSlot(vars, command, options),
      vars.remoteRepo,
      workspace,
    );
  };

  /**
   * Where the preserved branch ref points right now. Read-only: no checkout, no
   * ref write. `null` means the ref is gone, which restore treats exactly like a
   * moved tip — the recorded commit is no longer reachable by that name.
   */
  const preservedBranchTip = async (
    run: Run,
    workspace: MachineParkWorkspace,
  ): Promise<string | null> => {
    if (!run.slotId) throw new Error('run has no slot');
    const vars = await loadSlotVars(run.slotId);
    const tip = await execSlot(
      vars,
      `cd ${shellQuote(vars.remoteRepo)} && git rev-parse ${shellQuote(workspace.branch)}`,
      { timeout: 15_000 },
    );
    return tip.exitCode === 0 ? tip.stdout.trim() || null : null;
  };

  const readColdContinuationArtifacts = async (
    run: Run,
    record: MachineParkRecord,
  ): Promise<ColdContinuationArtifacts> => {
    if (!run.slotId) return {};
    const vars = await loadSlotVars(run.slotId);
    const taskDir =
      record.recoveryHandle?.version === 1
        ? record.recoveryHandle.taskDir
        : run.taskFile
          ? path.posix.dirname(run.taskFile)
          : undefined;
    return collectColdContinuationArtifacts(
      (command, options) => execSlot(vars, command, options),
      vars.remoteRepo,
      taskDir,
      run,
    );
  };

  return {
    inspectParkWorkspace,
    detachParkedWorkspace,
    reattachParkedWorkspace,
    preservedBranchTip,
    readColdContinuationArtifacts,
  };
}
