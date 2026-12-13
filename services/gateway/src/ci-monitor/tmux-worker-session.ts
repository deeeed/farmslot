import { primaryRoleForFlow } from '@farmslot/protocol';

import {
  markAgentContextStatus,
  resolveAgentTarget,
  upsertAgentContext,
} from '../agents/contexts.js';
import { loadProjectVars, loadSlotVars, resolveProjectRuntimeDir } from '../core/config.js';
import { withMachineEnv } from '../core/project-env.js';
import {
  resolveExactTmuxWindowPane,
  respawnTmuxWindowWithCommand,
  TMUX_WINDOW_RESPAWN_SETTLE_MS,
} from '../core/tmux.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { ensureTmuxTargetReadyForRelaunch } from '../review/worker-lifecycle.js';
import {
  buildLaunchCommand,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
  wrapWorkerShellCommand,
} from '../runners/launch-command.js';
import { getRunnerDefinition, normalizeRunner } from '../runners/registry.js';
import { scriptedRelaunchOptions } from '../runners/scripted-config.js';
import {
  captureAndRecordRunnerSession,
  clearedRunnerSessionContextPatch,
  recordRunnerSessionForRole,
} from '../runners/session-record.js';
import { getRun } from '../runs/store.js';

export async function relaunchTmuxWorkerSession(
  slotId: string,
  runId: string,
  resolveSlotTaskDir: (runId: string, project: string) => Promise<string | null>,
  isWorkerAlive: (slotId: string, runner: string, runId: string) => Promise<boolean>,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  const vars = await loadSlotVars(slotId);
  const projectVars = await loadProjectVars(run.project);
  const workerShell = (command: string) =>
    wrapWorkerShellCommand(command, {
      vars,
      projectVars,
      projectJson: projectVars.projectJson,
      runDomain: run.domain,
      runId,
    });
  const runner = normalizeRunner(run.metrics.runner);
  const model = run.metrics.model ?? 'unknown';
  const primaryTarget = await resolveAgentTarget(slotId, { runId, role: 'primary' });
  const roleWindowName =
    run.agentContexts?.find((ctx) => ctx.role === primaryRoleForFlow(run.flowType))?.target
      ?.window ?? null;
  const runtimeDir = await resolveProjectRuntimeDir(run.project);
  const nodeSupport = await ensureNodeSupportBundle(vars, runtimeDir);
  const { admitWorkerLaunch } = await import('../run-engine/worker-launch-preflight.js');
  const assertPreflightCurrent = await admitWorkerLaunch({
    runId,
    vars,
    projectVars,
    supportDir: nodeSupport?.supportDir,
    wrapCommand: (command) => workerShell(withMachineEnv(command, vars)),
  });
  const workerTarget = await ensureTmuxTargetReadyForRelaunch(
    vars,
    primaryTarget.session,
    primaryTarget.target,
    roleWindowName,
    run.flowType,
  );

  const prompt = 'Continue working on the current TASK.md and CI follow-up fixes.';
  // Inherit parent run's safety tier (ADR-023) so CI-watch relaunch keeps the posture.
  const taskDir = await resolveSlotTaskDir(runId, run.project);
  let launchCmd = buildLaunchCommand(vars, runner, model, prompt, {
    effort: run.effort,
    safetyTier: run.safetyTier,
    runtimeDir,
    taskDir: taskDir ?? undefined,
    ...(await scriptedRelaunchOptions(runner, run)),
    supportDir: nodeSupport?.supportDir,
    modelQuestions: modelQuestionsForRun(run),
    harnessProfileId: explicitPiHarnessProfileForRun(run, runner),
  });
  launchCmd = workerShell(launchCmd);

  await respawnTmuxWindowWithCommand(vars, workerTarget, launchCmd, {
    preserveWindowAfterExit: true,
    beforeRespawn: assertPreflightCurrent,
  });
  await new Promise((resolve) =>
    setTimeout(
      resolve,
      getRunnerDefinition(runner).roleWindowStartupSettleMs ?? TMUX_WINDOW_RESPAWN_SETTLE_MS,
    ),
  );

  const workerRole = primaryTarget.role ?? primaryRoleForFlow(run.flowType);
  const windowSeparator = workerTarget.indexOf(':');
  const window =
    windowSeparator === -1
      ? null
      : workerTarget.slice(windowSeparator + 1).split('.', 1)[0] || null;
  await upsertAgentContext(runId, workerRole, {
    status: 'working',
    runner,
    model,
    ...clearedRunnerSessionContextPatch(),
    target: {
      session: primaryTarget.session,
      window,
      pane: null,
      target: workerTarget,
    },
  });

  // Verify only that the runner process exists. Exact prompt acceptance is
  // proved by deliverPromptToLiveRunner after this fresh binding is cleared;
  // rendered TUI text is never launch or delivery evidence.
  const verifyDeadline =
    Date.now() +
    (getRunnerDefinition(runner, run?.scripted).feedbackTiming?.inactivityMs ??
      RUNNER_LAUNCH_READY_TIMEOUT_MS);
  while (Date.now() < verifyDeadline) {
    await new Promise((r) =>
      setTimeout(r, getRunnerDefinition(runner, run?.scripted).feedbackTiming?.pollMs ?? 2000),
    );
    if (await isWorkerAlive(slotId, runner, runId)) return true;
  }
  console.warn(
    `[ci-monitor] run ${runId.slice(0, 8)} — relaunch left no live ${runner} session in ${workerTarget}; treating relaunch as failed`,
  );
  await markAgentContextStatus(runId, workerRole, 'failed');
  return false;
}

/**
 * Bind the accepted CI-fix delivery and its primary worker to the same exact pane. `replaced` is
 * the binding of a runner the delivery respawned: it is cleared and never captured again.
 */
export async function recordCiFixRunnerSession(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  runner: string,
  workerTarget: string,
  { replaced }: { replaced?: { runnerSessionId: string; runnerSessionPath: string } } = {},
): Promise<void> {
  const relaunchWorkerRole = primaryRoleForFlow(getRun(runId)?.flowType);
  if (replaced && getRun(runId)?.agentContexts?.some((ctx) => ctx.role === relaunchWorkerRole))
    await upsertAgentContext(runId, relaunchWorkerRole, clearedRunnerSessionContextPatch());
  const deliveryPane = await resolveExactTmuxWindowPane(vars, workerTarget);
  const relaunched = await captureAndRecordRunnerSession({
    vars,
    runner,
    runId,
    role: 'ci-fix',
    captureLabel: 'ci fix relaunch',
    capture: {
      paneId: deliveryPane?.paneId ?? null,
      slotId: vars.slotId,
      excludedSessionId: replaced?.runnerSessionId,
      excludedSessionPath: replaced?.runnerSessionPath,
    },
  });
  const relaunchedRun = getRun(runId);
  // Never fabricate a worker context the dispatch did not create.
  if (relaunchedRun?.agentContexts?.some((ctx) => ctx.role === relaunchWorkerRole)) {
    await recordRunnerSessionForRole({
      runId,
      role: relaunchWorkerRole,
      session: relaunched,
      paneId: deliveryPane?.paneId,
      captureLabel: 'ci fix relaunch',
    });
  }
}
