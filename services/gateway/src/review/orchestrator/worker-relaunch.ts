import path from 'node:path';

import {
  type AgentContext,
  isTerminalWorkerSignalStatus,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import {
  markAgentContextStatus,
  resolveAgentTarget,
  upsertAgentContext,
} from '../../agents/contexts.js';
import { loadProjectVars, resolveProjectRuntimeDir } from '../../core/config.js';
import { withMachineEnv } from '../../core/project-env.js';
import {
  resolveTmuxPaneId,
  respawnTmuxWindowWithCommand,
  shellQuote,
  TMUX_WINDOW_RESPAWN_SETTLE_MS,
} from '../../core/tmux.js';
import { blindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { trialLibraryBindings } from '../../evals/trial-recipe-libraries.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { prepareRetainedRunCapabilities } from '../../run-engine/declared-capabilities.js';
import {
  blindLaunchEnvironment,
  buildLaunchCommand,
  type BuildLaunchOptions,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
  wrapWorkerShellCommand,
} from '../../runners/launch-command.js';
import { resumeNativeWorker } from '../../runners/native/worker-recovery.js';
import { readLaunchAckSignalSnapshot } from '../../runners/prompt-delivery-evidence.js';
import { getRunnerDefinition, runnerNeedsPostLaunchPrompt } from '../../runners/registry.js';
import { scriptedRelaunchOptions } from '../../runners/scripted-config.js';
import { clearedRunnerSessionContextPatch } from '../../runners/session-record.js';
import { resolveWorkerDispatchPrompt } from '../../runners/worker-prompt.js';
import { getRun } from '../../runs/store.js';
import { watchContext } from '../../tasks/watcher.js';
import { assertNativeReviewOperationCurrent } from '../native-review-operation.js';
import { debugReviewLog } from '../snapshots.js';
import { resolveWorkerTaskDir } from '../templates.js';
import { ensureTmuxTargetReadyForRelaunch, isWorkerAlive } from '../worker-lifecycle.js';

import { recordReviewFixDeliveryBoundary } from './fix-session.js';
import {
  resolveWorkerModel,
  reviewFixPrompt,
  type SlotVars,
  windowNameFromTmuxTarget,
} from './types.js';

/** The replacement worker's launch. In a capsule trial it stays inside the trial's boundary. */
export function fixWorkerLaunch(
  vars: SlotVars,
  run: Run | undefined,
  runner: string,
  model: string | null | undefined,
  prompt: string,
  options: BuildLaunchOptions,
) {
  const blindTrialBoundary = blindTrialWorkerBoundary(run);
  return {
    command: buildLaunchCommand(vars, runner, model, prompt, { ...options, blindTrialBoundary }),
    blindEnvironment: blindTrialBoundary ? blindLaunchEnvironment(vars, runner, model) : undefined,
  };
}

async function resolveRelaunchPromptAndBoundary(
  vars: SlotVars,
  parentRun: Run | undefined,
  runner: string,
  fixContext: AgentContext | undefined,
): Promise<{
  replacesAttempt: boolean;
  launchDeliveryStartedAt: string | undefined;
  prompt: string;
  clearReplacedSignal: string;
}> {
  // A finished attempt has nothing to replace: the next send starts its own, and reads its signal.
  const priorSignal = fixContext?.signalFile
    ? await readLaunchAckSignalSnapshot(vars, fixContext.signalFile)
    : null;
  const replacesAttempt = Boolean(
    fixContext?.attemptStartedAt &&
    fixContext.status !== 'complete' &&
    !isTerminalWorkerSignalStatus(priorSignal?.status),
  );
  // A launch carrying the prompt hands it over as a new send. Any other holds none, whatever its
  // predecessor had.
  const launchDeliveryStartedAt =
    replacesAttempt && !runnerNeedsPostLaunchPrompt(runner) ? new Date().toISOString() : undefined;
  const prompt =
    parentRun?.project && fixContext?.taskFile && fixContext.attemptStartedAt
      ? reviewFixPrompt(
          await resolveWorkerDispatchPrompt(parentRun.project, {
            taskFile: fixContext.taskFile,
            taskDir: path.posix.dirname(fixContext.taskFile),
          }),
          path.posix.dirname(fixContext.taskFile),
          fixContext.taskFile,
          launchDeliveryStartedAt ?? fixContext.attemptStartedAt,
        )
      : 'Continue working on the current TASK.md and review fix feedback.';
  // In the respawned command, so the replaced worker is gone: its signal cannot confirm this one,
  // however late it wrote it and whatever its clock says.
  const clearReplacedSignal =
    replacesAttempt && fixContext?.signalFile
      ? `rm -f ${shellQuote(fixContext.signalFile)} && `
      : '';
  return { replacesAttempt, launchDeliveryStartedAt, prompt, clearReplacedSignal };
}

async function readVerifiedTmuxPaneId(
  vars: SlotVars,
  workerTarget: string,
): Promise<string | undefined> {
  // The respawned pane's id is what later reads that worker after it exits (COMPLETE's
  // progress check, restart recovery); a window name alone cannot tell it went away.
  // list-panes resolves named and numeric (`slot:1`) targets alike.
  // Best effort: the worker already runs, so a failed read is retried once it is proven live.
  try {
    const listed = await resolveTmuxPaneId(vars, workerTarget);
    return listed && /^%\d+$/.test(listed) ? listed : undefined;
  } catch (err) {
    debugReviewLog(
      `[review] best-effort tmux pane-id read failed for ${workerTarget}: ${(err as Error).message}`,
    );
    return undefined;
  }
}

async function persistRelaunchedWorkerContexts(opts: {
  vars: SlotVars;
  runId: string;
  runner: string;
  effectiveModel: string;
  session: string;
  workerRole: AgentContext['role'];
  workerTarget: string;
  replacesFixContext: boolean;
}): Promise<{ paneId: string | undefined; relaunchedTarget: NonNullable<AgentContext['target']> }> {
  const {
    vars,
    runId,
    runner,
    effectiveModel,
    session,
    workerRole,
    workerTarget,
    replacesFixContext,
  } = opts;
  const paneId = await readVerifiedTmuxPaneId(vars, workerTarget);
  const relaunchedTarget = {
    session,
    window: windowNameFromTmuxTarget(workerTarget),
    pane: null,
    target: workerTarget,
    ...(paneId ? { paneId } : {}),
  };
  await upsertAgentContext(runId, workerRole, {
    status: 'working',
    runner,
    model: effectiveModel,
    ...clearedRunnerSessionContextPatch(),
    target: relaunchedTarget,
  });
  // A finished pass stays settled: reopening it would let restart recovery credit its old
  // signal to the next round before that round's findings are sent.
  if (replacesFixContext) {
    const updatedFixContext = await upsertAgentContext(runId, 'review-fix', {
      status: 'working',
      runner,
      model: effectiveModel,
      target: relaunchedTarget,
    });
    if (updatedFixContext) await watchContext(vars.slotId, updatedFixContext);
  }
  return { paneId, relaunchedTarget };
}

async function waitForRelaunchedWorkerReady(opts: {
  vars: SlotVars;
  runner: string;
  runId: string;
  workerRole: AgentContext['role'];
  workerTarget: string;
  relaunchGeneration: number;
  relaunchedTarget: NonNullable<AgentContext['target']>;
  paneId: string | undefined;
  replacesFixContext: boolean;
}): Promise<boolean> {
  const {
    vars,
    runner,
    runId,
    workerRole,
    workerTarget,
    relaunchGeneration,
    relaunchedTarget,
    paneId,
    replacesFixContext,
  } = opts;
  // A shell prompt can resemble a runner UI. Only the runner process proves launch.
  const verifyDeadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
  while (Date.now() < verifyDeadline) {
    if (await isWorkerAlive(vars, runner, runId)) {
      debugReviewLog(`[review] worker re-launched (${runner})`);
      const latePaneId = paneId ? undefined : await readVerifiedTmuxPaneId(vars, workerTarget);
      if (latePaneId) {
        const target = { ...relaunchedTarget, paneId: latePaneId };
        // Checked inside the context queue: a replay since this relaunch owns the contexts now.
        const resolvePatch = (current: AgentContext | undefined) =>
          current &&
          (getRun(runId)?.engineState?.generation ?? 0) === relaunchGeneration &&
          current.target?.target === workerTarget &&
          !current.target.paneId
            ? { target }
            : null;
        await upsertAgentContext(runId, workerRole, {}, { resolvePatch });
        if (replacesFixContext) await upsertAgentContext(runId, 'review-fix', {}, { resolvePatch });
      }
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.warn(
    `[review] run ${runId.slice(0, 8)} — relaunch left no live ${runner} session in ${workerTarget}`,
  );
  await markAgentContextStatus(runId, workerRole, 'failed');
  if (replacesFixContext) await markAgentContextStatus(runId, 'review-fix', 'failed');
  return false;
}

export async function relaunchWorkerForFix(
  vars: SlotVars,
  runner: string,
  model: string,
  runId: string,
): Promise<boolean> {
  assertNativeReviewOperationCurrent();
  await prepareRetainedRunCapabilities(runId);
  assertNativeReviewOperationCurrent();
  if (getRun(runId)?.transport === 'native') {
    await resumeNativeWorker(runId, {
      purpose: 'review-fix',
      assertCurrent: assertNativeReviewOperationCurrent,
    });
    return isWorkerAlive(vars, runner, runId);
  }
  const resolved = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
  const parentRun = getRun(runId);
  const relaunchGeneration = parentRun?.engineState?.generation ?? 0;
  const projectVars = await loadProjectVars(parentRun?.project ?? vars.projectName);
  const workerShell = (command: string) =>
    wrapWorkerShellCommand(command, {
      vars,
      projectVars,
      projectJson: projectVars.projectJson,
      runDomain: parentRun?.domain,
      runId,
      ...trialLibraryBindings(parentRun, vars),
    });
  const effectiveModel = resolveWorkerModel(parentRun, runner, model);
  const roleWindowName =
    parentRun?.agentContexts?.find((ctx) => ctx.role === primaryRoleForFlow(parentRun?.flowType))
      ?.target?.window ?? null;
  const runtimeDir = await resolveProjectRuntimeDir(parentRun?.project);
  const nodeSupport = await ensureNodeSupportBundle(vars, runtimeDir);
  const { admitWorkerLaunch } = await import('../../run-engine/worker-launch-preflight.js');
  const assertPreflightCurrent = await admitWorkerLaunch({
    runId,
    vars,
    projectVars,
    supportDir: nodeSupport?.supportDir,
    wrapCommand: (command) => workerShell(withMachineEnv(command, vars)),
  });
  const workerTarget = await ensureTmuxTargetReadyForRelaunch(
    vars,
    resolved.session,
    resolved.target,
    roleWindowName,
    parentRun?.flowType,
  );
  const fixContext = parentRun?.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.taskFile,
  );
  const { replacesAttempt, launchDeliveryStartedAt, prompt, clearReplacedSignal } =
    await resolveRelaunchPromptAndBoundary(vars, parentRun, runner, fixContext);
  // Inherit parent run's safety tier (ADR-023) so the relaunch stays on the same posture.
  const taskDir = parentRun
    ? await resolveWorkerTaskDir(vars, parentRun.project, parentRun.taskFile)
    : null;
  const launch = fixWorkerLaunch(vars, parentRun, runner, effectiveModel, prompt, {
    effort: parentRun?.effort,
    safetyTier: parentRun?.safetyTier,
    runtimeDir,
    taskDir: taskDir ?? undefined,
    taskFile: fixContext?.taskFile ?? parentRun?.activeTaskFile ?? parentRun?.taskFile ?? undefined,
    ...(await scriptedRelaunchOptions(runner, parentRun)),
    supportDir: nodeSupport?.supportDir,
    modelQuestions: modelQuestionsForRun(parentRun),
    harnessProfileId: explicitPiHarnessProfileForRun(parentRun, runner),
  });
  const launchCmd = workerShell(`${clearReplacedSignal}${launch.command}`);
  // Restart recovery reads this to tell what the worker holds: a send reaches disk before the
  // respawn, and the old worker's stays until the respawn has replaced it. The old worker's mark
  // start can have moved the attempt since the snapshot above.
  const recordLaunchBoundary = async () => {
    const current = getRun(runId)?.agentContexts?.find((context) => context.id === fixContext?.id);
    if (replacesAttempt && current)
      await recordReviewFixDeliveryBoundary(
        runId,
        current,
        launchDeliveryStartedAt,
        relaunchGeneration,
      );
  };
  await respawnTmuxWindowWithCommand(vars, workerTarget, launchCmd, {
    preserveWindowAfterExit: true,
    blindEnvironment: launch.blindEnvironment,
    beforeRespawn: async () => {
      await assertPreflightCurrent();
      if (launchDeliveryStartedAt) await recordLaunchBoundary();
    },
  });
  if (!launchDeliveryStartedAt) await recordLaunchBoundary();
  const settleMs =
    getRunnerDefinition(runner).roleWindowStartupSettleMs ?? TMUX_WINDOW_RESPAWN_SETTLE_MS;
  if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
  const workerRole = resolved.role ?? primaryRoleForFlow(getRun(runId)?.flowType);
  const replacesFixContext = Boolean(fixContext && replacesAttempt);
  const { paneId, relaunchedTarget } = await persistRelaunchedWorkerContexts({
    vars,
    runId,
    runner,
    effectiveModel,
    session: resolved.session,
    workerRole,
    workerTarget,
    replacesFixContext,
  });
  return waitForRelaunchedWorkerReady({
    vars,
    runner,
    runId,
    workerRole,
    workerTarget,
    relaunchGeneration,
    relaunchedTarget,
    paneId,
    replacesFixContext,
  });
}
