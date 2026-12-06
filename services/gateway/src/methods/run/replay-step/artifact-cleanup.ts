import {
  DEFAULT_TASK_DIR,
  type Run,
  START_REFUSED_WORKER_SIGNAL_STATUS,
  taskDirRelPath,
  WORKER_TERMINAL_CONTRACT_INPUT,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';
import {
  clearStartRefusedSignals,
  removeSlotFiles,
} from '../../../host-services/replay-slot-ops.js';
import { captureSessionBeforeReplay } from '../../../run-traces/session-capture.js';
import { getRun } from '../../../runs/store.js';
import { readFrozenWorkerTerminalContractForRun } from '../../../tasks/worker-terminal-contract.js';
import { writeTextFileOnSlot } from '../../dispatch/slot-file-write.js';

import { blockedReviewFixTaskFile, hasActiveReviewFix } from './state-helpers.js';
import {
  assertReplayOwnsRun,
  isReplayOwnershipError,
  type ReplayPlan,
  type RunReplayStepHooks,
} from './types.js';

/**
 * Load project vars when a project config exists; missing/unreadable configs
 * safely fall back to `null` so callers resolve `DEFAULT_TASK_DIR` and the
 * default orchestrator task root.
 */
async function loadProjectVarsOrNull(project: string) {
  const { loadProjectVars } = await import('../../../core/config.js');
  return loadProjectVars(project).catch((error: unknown) => {
    console.warn(
      `[run] replay could not load project vars for ${project} (falling back to default task root): ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
}

/**
 * Restore the dispatch contract before resuming a retained worker and clean
 * nested review/ci-fix task artifacts when replaying the review step.
 */
export async function restoreContractAndCleanNestedArtifacts(input: {
  runId: string;
  existing: Run;
  plan: ReplayPlan;
  effectiveSlotId: string | null;
  ownedGeneration: number;
  assertNativeReplayCurrent: () => void;
}): Promise<string | undefined> {
  const { runId, existing, plan, effectiveSlotId, ownedGeneration, assertNativeReplayCurrent } =
    input;
  let blockedFixTaskFile: string | undefined;
  if (
    !effectiveSlotId ||
    !existing.taskFile ||
    plan.targetIdx < 0 ||
    plan.monitorIdx < 0 ||
    plan.targetIdx < plan.monitorIdx
  ) {
    return blockedFixTaskFile;
  }

  assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
  assertNativeReplayCurrent();
  const frozenWorkerContract = await readFrozenWorkerTerminalContractForRun(existing);
  let contractRestored = !frozenWorkerContract;
  try {
    const { loadSlotVars, getOrchestratorTaskRoot, resolveProjectTaskDirName, resolveTaskRelDir } =
      await import('../../../core/config.js');
    const vars = await loadSlotVars(effectiveSlotId);
    const pv = await loadProjectVarsOrNull(existing.project);
    const taskRelDir = resolveTaskRelDir(
      existing.taskFile,
      getOrchestratorTaskRoot(existing.project, pv?.projectJson ?? null),
    );
    if (frozenWorkerContract && taskRelDir === null) {
      throw new Error('The retained worker task is outside this project task root.');
    }
    if (taskRelDir !== null) {
      const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
      const taskDirRel = `${taskDirName}/${taskRelDir}`;
      const workerTaskDir = `${vars.remoteRepo}/${taskDirRel}`;
      if (frozenWorkerContract) {
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        await writeTextFileOnSlot(
          vars,
          taskDirRelPath(taskDirRel, WORKER_TERMINAL_CONTRACT_INPUT),
          frozenWorkerContract,
        );
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
      }
      contractRestored = true;
      // Only restarting review invalidates its role artifacts. Later gate
      // and publication replays still need completed fix signals and CI receipts.
      if (plan.reviewIdx >= 0 && plan.targetIdx === plan.reviewIdx) {
        const runForReviewFix = getRun(runId) ?? existing;
        // A replayed review adopts a fix pass its worker blocked and later finished.
        blockedFixTaskFile =
          blockedReviewFixTaskFile(runForReviewFix) ?? plan.recoveredFix?.taskFile ?? undefined;
        const preserveReviewFix =
          hasActiveReviewFix(runForReviewFix) || blockedFixTaskFile !== undefined;
        const {
          CHECKLIST_TARGET_BY_AGENT_ROLE,
          restoreWorkerChecklistTargetFromSlot,
          syncChecklistTargetForRole,
        } = await import('../../../tasks/checklist-target.js');
        const reviewTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review'];
        const reviewFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review-fix'];
        const ciFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['ci-fix'];
        const nestedFiles = [
          `${workerTaskDir}/${reviewTarget.checklist}`,
          `${workerTaskDir}/${reviewTarget.signal}`,
          ...(preserveReviewFix
            ? []
            : [
                `${workerTaskDir}/${reviewFixTarget.checklist}`,
                `${workerTaskDir}/${reviewFixTarget.signal}`,
              ]),
          `${workerTaskDir}/${ciFixTarget.checklist}`,
          `${workerTaskDir}/${ciFixTarget.signal}`,
        ];
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        await removeSlotFiles(vars, nestedFiles);
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        if (preserveReviewFix) {
          await syncChecklistTargetForRole(vars, taskDirRel, 'review-fix', {
            ciBaseRef: selectAgentContext(runForReviewFix, { role: 'review-fix' })
              ?.deliveryBaselineRef,
          });
        } else {
          await restoreWorkerChecklistTargetFromSlot(vars, taskDirRel, {
            flowType: existing.flowType,
            mode: existing.mode ?? undefined,
          });
        }
        console.log(
          `[run] replay from ${plan.replayStepName} — cleared nested-loop task artifacts in ${workerTaskDir}${preserveReviewFix ? ' (preserved active review-fix)' : ''}`,
        );
      }
    }
  } catch (err) {
    if (!contractRestored || isReplayOwnershipError(err)) throw err;
    console.warn(`[run] nested-loop cleanup failed (${(err as Error).message})`);
  }
  return blockedFixTaskFile;
}

/**
 * Archive the replaced worker session (ADR-039 Amendment 10) and clear
 * finished worker signals before any replay that ends in a worker launch.
 */
export async function archiveSessionAndClearWorkerSignals(input: {
  runId: string;
  existing: Run;
  plan: ReplayPlan;
  effectiveSlotId: string | null;
  ownedGeneration: number;
  hooks: RunReplayStepHooks;
  assertNativeReplayCurrent: () => void;
}): Promise<void> {
  const {
    runId,
    existing,
    plan,
    effectiveSlotId,
    ownedGeneration,
    hooks,
    assertNativeReplayCurrent,
  } = input;
  const relaunchesWorker =
    plan.targetIdx >= 0 && plan.dispatchIdx >= 0 && plan.targetIdx <= plan.dispatchIdx;
  const clearing =
    relaunchesWorker &&
    existing.taskFile !== null &&
    existing.taskFile !== undefined &&
    effectiveSlotId !== null &&
    (existing.transport === 'native' ? plan.nativeFreshRestart : true)
      ? { slotId: effectiveSlotId, taskFile: existing.taskFile }
      : null;

  // ADR-039 Amendment 10: archive the worker session this replay replaces, synchronously and
  // bounded, before the relaunch clears its binding.
  if (relaunchesWorker && effectiveSlotId !== null) {
    const { loadSlotVars } = await import('../../../core/config.js');
    const vars = await loadSlotVars(effectiveSlotId).catch((error: unknown) => {
      console.warn(
        `[session-archive] pre-replay capture: slot ${effectiveSlotId} unavailable: ${(error as Error).message}`,
      );
      return undefined;
    });
    if (vars) await captureSessionBeforeReplay({ runId, vars });
  }
  if (!clearing) return;

  try {
    const { loadSlotVars, getOrchestratorTaskRoot, resolveProjectTaskDirName, resolveTaskRelDir } =
      await import('../../../core/config.js');
    const vars = await loadSlotVars(clearing.slotId);
    const pv = await loadProjectVarsOrNull(existing.project);
    const taskRelDir = resolveTaskRelDir(
      clearing.taskFile,
      getOrchestratorTaskRoot(existing.project, pv?.projectJson ?? null),
    );
    if (taskRelDir !== null) {
      const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
      const workerTaskDir = `${vars.remoteRepo}/${taskDirName}/${taskRelDir}`;
      const { CHECKLIST_TARGET_BY_AGENT_ROLE, WORKER_SIGNAL_FILE } =
        await import('../../../tasks/checklist-target.js');
      const reviewTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review'];
      const reviewFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review-fix'];
      const ciFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['ci-fix'];
      const signalFiles = [
        WORKER_SIGNAL_FILE,
        reviewTarget.signal,
        reviewFixTarget.signal,
        ciFixTarget.signal,
      ];
      assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
      assertNativeReplayCurrent();
      if (existing.transport === 'native') {
        // A native fresh restart has already established that no worker of
        // the previous attempt survives, so every listed signal goes.
        await removeSlotFiles(
          vars,
          signalFiles.map((file) => `${workerTaskDir}/${file}`),
        );
        console.log(
          `[run] replay from ${plan.replayStepName} — cleared worker signals in ${workerTaskDir}`,
        );
      } else {
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        if (hooks.beforeWorkerSignalDelete) await hooks.beforeWorkerSignalDelete();
        const { removed, lost } = await clearStartRefusedSignals(
          vars,
          workerTaskDir,
          signalFiles,
          START_REFUSED_WORKER_SIGNAL_STATUS,
        );
        if (removed.length > 0)
          console.log(
            `[run] replay from ${plan.replayStepName} — cleared finished worker signals in ${workerTaskDir} (${removed.join(', ')})`,
          );
        if (lost.length > 0)
          console.warn(
            `[run] replay from ${plan.replayStepName} — ${lost.join(', ')} is missing from ${workerTaskDir}; a worker may have lost its signal`,
          );
      }
    }
  } catch (err) {
    if (isReplayOwnershipError(err)) throw err;
    console.warn(`[run] worker signal cleanup failed (${(err as Error).message})`);
  }
}
