import { existsSync } from 'node:fs';
import path from 'node:path';

import {
  type AgentContextTarget,
  agentDispatchWindow,
  Events,
  type FlowType,
  type HarnessProfile,
  isPiFarmslotHarnessProfileId,
  isTerminalRunStatus,
  primaryRoleForFlow,
} from '@farmslot/protocol';

import { selectAgentContext, takeOverWorker, upsertAgentContext } from '../../agents/contexts.js';
import {
  claimSlotStatusIf,
  execOnSlot,
  farmslotRoot,
  loadProjectVars,
  loadSlotVars,
  type RawProjectJson,
  readSlotField,
  readSlotRow,
  resolveProjectTaskDirName,
  SLOT_PHASE_RELEASING,
} from '../../core/index.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';
import { loadFleetStatus } from '../../fleet/state.js';
import { effectiveModelQuestionsForRun } from '../../runners/launch-command.js';
import {
  assertNativeSlotReplacementOwner,
  cancelNativeRunWorkers,
  retireNativeWorkersForSlot,
} from '../../runners/native/worker.js';
import {
  normalizeRunner,
  resolveHarnessProfile,
  resolveSafeSendTimeoutMs,
  runnerSupportsTmuxNudges,
  sendRunnerInstructionSafely,
  withRunnerPromptMutationBoundary,
} from '../../runners/registry.js';
import { dispatchStartedAtMs } from '../../runners/session-path-resolution.js';
import {
  resolveRetainedRunnerPane,
  resolveRunRetainedSessionBinding,
  retainedSessionSendOption,
  terminateRunnerDescendantsInTmuxSession,
} from '../../runners/session-process.js';
import { runnerSessionContextPatch } from '../../runners/session-record.js';
import { resolveWorkerNudgePrompt } from '../../runners/worker-prompt.js';
import { clearWorkerSignalsForDispatch } from '../../tasks/checklist-target.js';
import { verifyHostedTaskOnSlot } from '../../tasks/hosted-task-init.js';
import { unwatchContext, unwatchSlot, watchContext, watchSlot } from '../../tasks/watcher.js';

import { enforceDispatchPressureGate } from './execute.js';
import { verifyBranchAffinityNudgeStillEligible } from './preview.js';
import {
  activeRunIds,
  SLOT_CLAIM_REFUSED_CODE,
  slotClaimBlockedByRelease,
} from './slot-scoring.js';
import { recordRetainedPrBaseline } from './worktree-baseline.js';

type EventEmitter = (event: string, payload: unknown) => void;

// ─── Nudge Dispatch — reuse a busy worker on the matching PR branch ───
//
// Companion to dispatchExecute for the branch-affinity nudge path (ADR-024 §7 addendum).
// Skips PREPARE entirely and skips dispatchExecute's pane-teardown / runner-relaunch — the
// worker is already running on the PR's branch with loaded context. We copy the new
// TASK.md into the slot's task tree, then send the standard read+execute prompt to the
// existing tmux session via `sendRunnerInstructionSafely(..., { forceBusyPoll: true })`.
//
// Per ADR-027 the slot's `current_run_id` is reassigned to this run; we log the prior
// owner so the identity stomp is auditable. The prior Run is NOT modified — its monitor
// handles its own end-of-life. The new Run is the system of record.

export class NudgeTimeoutError extends Error {
  constructor(
    message: string,
    public readonly paneTail: string,
  ) {
    super(message);
    this.name = 'NudgeTimeoutError';
  }
}

/**
 * Tear down a slot's prior owning Run when ownership is being stomped (nudge or fresh-reuse).
 *
 * Performs three steps when the slot is held by a different run than the new owner:
 *   1. cancelRunEngine — aborts the prior run's MONITOR / PREPARE controller so its abort
 *      handler short-circuits.
 *   2. routeTerminalRunTransition(kind='supersede') — terminalizes the prior Run record. Without
 *      this, MONITOR's abort returns exitReason='cancelled' but executeStep still marks the
 *      step done and pipeline transitions continue; subsequent steps would let the prior run
 *      mutate the same slot after the new run was assigned.
 *   3. unwatchContext for each agent context — drops the file watch keyed to the prior
 *      run's task path; otherwise its push-handler keeps short-circuiting on the runId
 *      mismatch and the new run never receives push-based completion signals (kept by the
 *      next watchContext call).
 *
 * Idempotent: skips when there's no prior run, when prior is already terminal, or when the
 * prior run was bound to a different slot.
 */
export interface PriorRunTermination {
  priorRunId: string | null;
  terminated: boolean;
  /**
   * The run this call superseded as an operator completion. Its episode
   * (ADR-039 Amendment 4) is the caller's to capture once the slot teardown or
   * ownership transfer that follows is done.
   */
  episodeRunId: string | null;
}

export async function terminalizePriorRunOnSlot(
  slotId: string,
  currentRunId: string,
  label: string,
): Promise<PriorRunTermination> {
  const priorRunId = (await readSlotField(slotId, 'current_run_id')) as string | null;
  if (!priorRunId || priorRunId === currentRunId)
    return { priorRunId: null, terminated: false, episodeRunId: null };
  console.log(
    `[${label}] slot=${slotId} reassigning current_run_id ${priorRunId} -> ${currentRunId} (operator-approved)`,
  );
  // Dynamic import to avoid a static cycle: run-engine imports from this file already.
  const { getRun: getRunForCleanup } = await import('../../runs/store.js');
  const priorRun = getRunForCleanup(priorRunId);
  if (priorRun?.slotId === slotId && priorRun.transport === 'native') {
    assertNativeSlotReplacementOwner(slotId, currentRunId);
    if (label !== 'fresh-reuse')
      throw new Error('Native task handoff must transfer its lease before retiring the source run');
    if (isTerminalRunStatus(priorRun.status)) {
      await cancelNativeRunWorkers(priorRunId);
      for (const context of priorRun.agentContexts ?? [])
        await unwatchContext(slotId, context.id, { expectedRunId: priorRunId });
      return { priorRunId, terminated: false, episodeRunId: null };
    }
    const { runCancel } = await import('../run/lifecycle-control.js');
    const result = await runCancel({
      runId: priorRunId,
      reason: `Replaced by fresh run ${currentRunId}`,
    });
    if (result.effects?.some((effect) => effect.status === 'failed'))
      throw new Error(
        'Native worker cancellation did not finish; slot preparation remains blocked',
      );
    // The cancel transition captured the episode after its own slot release.
    return { priorRunId, terminated: true, episodeRunId: null };
  }
  const { cancelRunEngine } = await import('../../run-engine/orchestrator.js');
  let terminated = false;
  if (priorRun?.slotId === slotId) {
    const isAlreadyTerminal =
      priorRun.status === 'done' ||
      priorRun.status === 'failed' ||
      priorRun.status === 'cancelled' ||
      priorRun.status === 'blocked';
    if (!isAlreadyTerminal) {
      console.log(
        `[${label}] terminalizing prior run ${priorRunId} as cancelled (superseded by ${currentRunId})`,
      );
      const { operatorCompletionCollaborators, routeTerminalRunTransition } =
        await import('../../run-lifecycle/terminal-transition.js');
      const result = await routeTerminalRunTransition({
        kind: 'supersede',
        runId: priorRunId,
        actor: 'operator',
        before: [
          { name: 'engine-cancel', severity: 'required', apply: () => cancelRunEngine(priorRunId) },
        ],
        patch: { status: 'cancelled', completedAt: new Date().toISOString() },
        collaborators: operatorCompletionCollaborators(async (run) => {
          const { broadcastEvent } = await import('../../server.js');
          broadcastEvent(Events.RUN_UPDATED, { run });
        }),
      });
      terminated = result !== null;
    } else {
      cancelRunEngine(priorRunId);
    }
    for (const ctx of priorRun.agentContexts ?? []) {
      await unwatchContext(slotId, ctx.id);
    }
  }
  return { priorRunId, terminated, episodeRunId: terminated ? priorRunId : null };
}

/** A superseded run's episode, once the caller's teardown or ownership claim is done. */
export async function captureSupersededRunEpisode(prior: PriorRunTermination): Promise<void> {
  if (!prior.episodeRunId) return;
  const { captureEpisodeAfterRelease } =
    await import('../../run-lifecycle/episode-capture-effect.js');
  await captureEpisodeAfterRelease(prior.episodeRunId);
}

/**
 * Combined teardown for fresh-reuse: terminalize prior Run + hard-kill worker on slot.
 * Engine call sites (decision-card 'fresh' branch, FIND_SLOT freshReuse wizard-shortcut)
 * must call this BEFORE the ordinary 'preparing' claim / before PREPARE runs, so that PREPARE
 * doesn't race the prior worker mutating the same git worktree.
 */
export async function prepareSlotForFreshReuse(
  slotId: string,
  newRunId: string,
  deps = {
    terminalize: terminalizePriorRunOnSlot,
    teardown: teardownWorkerOnSlot,
    captureEpisode: captureSupersededRunEpisode,
  },
): Promise<void> {
  assertNativeSlotReplacementOwner(slotId, newRunId);
  const prior = await deps.terminalize(slotId, newRunId, 'fresh-reuse');
  await deps.teardown(slotId, newRunId);
  // After the old worker is stopped, so writing history never delays the teardown.
  await deps.captureEpisode(prior);
}

/** Stop every retained runner and role window before a slot is made reusable. */
export async function teardownWorkerOnSlot(slotId: string, incomingRunId?: string): Promise<void> {
  await retireNativeWorkersForSlot(slotId, incomingRunId);
  const vars = await loadSlotVars(slotId);
  const session = await resolveTmuxSession(vars.slotId, vars, { strict: true });
  const recordedRunner = (await readSlotField(slotId, 'runner')) as string | null;
  await terminateRunnerDescendantsInTmuxSession(vars, session, {
    additionalRunnerIds: recordedRunner ? [recordedRunner] : [],
  });
  const slotMod = await import('../slot.js');
  await slotMod.killAllAgentWindows(vars, session);
}

export interface NudgeDispatchParams {
  slotId: string;
  taskFile: string;
  runId: string;
  ticketOrPr: string;
  /** PR-bound flow type. Engine has this on the run record; passing it explicitly avoids a
   * redundant TASK.md parse and lets the type-checker enforce the supported set. */
  flowType: 'pr-complete' | 'review-pr';
  /** PR head branch the wizard / decision card authorized for this nudge. The runtime
   * eligibility re-check compares this against `liveSlot.branch` to detect drift between
   * authorization and execution. Without it the re-check uses the slot's own branch as
   * target, which is tautological and only catches lifecycle/agent/runner regressions. */
  targetBranch?: string | null;
}

export async function nudgeDispatch(
  params: NudgeDispatchParams,
  emit: EventEmitter,
): Promise<{
  nudged: boolean;
  workerTarget: string;
  runner: string;
  model: string | null;
  harnessProfile: HarnessProfile;
}> {
  const vars = await loadSlotVars(params.slotId);
  if (vars.slotMode === 'disabled') throw new Error(`Slot ${params.slotId} is disabled`);

  const step = (name: string, detail: string) => emit('dispatch.step', { name, detail });

  // Pre-flight re-eligibility check. Operators can take seconds to click in the wizard, and a
  // gateway restart can rehydrate `engineState.flags.nudgeReuse` against a slot that has since
  // been recycled to a different branch. Re-running the same gate `collectBranchAffinityNudgeCandidates`
  // uses ensures we throw with a human-readable reason before any state mutation, instead of
  // sending keys into a stale or wrong worker.
  //
  // The expected identity (project / familyId / lane / variant) comes from the *new run* —
  // not from the slot. Using liveSlot's own fields would be tautological and miss the case
  // where the slot was reassigned to a different owner that's coincidentally still on the
  // same branch (e.g. another fix-bug run on the same family that hasn't terminated yet).
  const fleet = await loadFleetStatus();
  const liveSlot = fleet.slots.find((s) => s.slot === params.slotId);
  const { getAllRuns, getRun: getRunForVerify } = await import('../../runs/store.js');
  const requestingRun = getRunForVerify(params.runId);
  if (!requestingRun) throw new Error(`Run ${params.runId} not found in store`);
  const priorOwner = liveSlot?.currentRunId ? getRunForVerify(liveSlot.currentRunId) : null;
  const { assertRetainedSourceInputs } = await import('../../sources/runtime.js');
  assertRetainedSourceInputs(priorOwner, requestingRun);
  if (requestingRun.transport === 'native' || priorOwner?.transport === 'native')
    throw new Error(
      'Native task reuse requires the native dispatch path; terminal adoption is unsupported',
    );
  // Explicit prepare only — profile-fit must not change nudge resource eligibility.
  const requiredPrepareProfile = requestingRun.prepareProfile || null;
  const eligibilityFail = await verifyBranchAffinityNudgeStillEligible(
    liveSlot,
    requestingRun.project,
    params.ticketOrPr,
    {
      familyId: requestingRun.familyId ?? null,
      lane: requestingRun.lane ?? null,
      variant: requestingRun.variant ?? null,
      // PR head branch the wizard / decision card authorized for this nudge. Comparing
      // params.targetBranch (authorized) against liveSlot.branch (current) is the only way
      // to catch a slot that drifted off the PR's branch between authorization and DISPATCH.
      // Falls back to the run's stored branch, then liveSlot.branch as a final backstop —
      // the last fallback is tautological but preserves behavior for legacy call sites that
      // didn't thread params.targetBranch through.
      targetBranch: params.targetBranch ?? requestingRun.branch ?? liveSlot?.branch ?? null,
      requiredPrepareProfile,
      activeRunIds: activeRunIds(getAllRuns(), params.runId),
    },
  );
  if (eligibilityFail) throw new Error(`Branch-affinity nudge no longer valid: ${eligibilityFail}`);
  // A live worker keeps its launch's question tool, which a nudge cannot change.
  const priorWorker =
    priorOwner &&
    selectAgentContext(priorOwner, {
      role: primaryRoleForFlow(priorOwner.flowType),
    });
  if (priorWorker?.modelQuestions !== effectiveModelQuestionsForRun(requestingRun))
    throw new Error(
      'Branch-affinity nudge no longer valid: the run mode changes the question tool',
    );

  let projectJson: RawProjectJson = {};
  try {
    projectJson = (await loadProjectVars(vars.projectName)).projectJson;
  } catch (err) {
    // Same recovery posture as dispatchExecute: missing/unreadable project.json falls back
    // to defaults so the nudge can still target the right slot. Per-field reads null-check.
    console.warn(
      `[dispatch] nudge project vars load failed for ${vars.projectName}: ${(err as Error).message}`,
    );
  }

  let taskFilePath = params.taskFile;
  if (!path.isAbsolute(taskFilePath)) taskFilePath = path.join(farmslotRoot(), taskFilePath);
  if (!existsSync(taskFilePath)) throw new Error(`Task file not found: ${taskFilePath}`);

  const taskDir = path.dirname(taskFilePath);
  const taskFolderId = path.basename(taskDir);
  const flowSubdir = path.basename(path.dirname(taskDir));
  const flowType = params.flowType;

  const slotRunnerRaw = (await readSlotField(params.slotId, 'runner')) as string | null;
  const slotModelRaw = (await readSlotField(params.slotId, 'model')) as string | null;
  const runner = normalizeRunner(slotRunnerRaw ?? 'claude');
  if (!runnerSupportsTmuxNudges(runner)) {
    throw new Error(`Runner '${runner}' on slot ${params.slotId} does not support tmux nudges`);
  }
  // A live worker keeps the extensions and launch env it started with:
  // 1. Refuse an explicit harnessProfile mismatch (even across different runners, e.g. pi-farmslot-v1
  //    must never adopt a live Claude or pi-stock worker).
  // 2. Refuse in-place tmux nudges on live pi-farmslot-v1 workers because @farmslot/pi-extension
  //    binds to the launch-time FARMSLOT_TASK_FILE and would anchor/mark the previous task.
  const priorHarnessProfile =
    priorOwner?.harnessProfile && priorOwner.harnessProfile.runner === runner
      ? priorOwner.harnessProfile
      : resolveHarnessProfile(runner);
  if (
    requestingRun.requestedHarnessProfile &&
    requestingRun.requestedHarnessProfile !== priorHarnessProfile.id
  ) {
    throw new Error(
      `Branch-affinity nudge no longer valid: live worker runs harnessProfile '${priorHarnessProfile.id}', but run requires '${requestingRun.requestedHarnessProfile}'`,
    );
  }
  if (isPiFarmslotHarnessProfileId(priorHarnessProfile.id)) {
    throw new Error(
      `Branch-affinity nudge no longer valid: live '${priorHarnessProfile.id}' worker binds FARMSLOT_TASK_FILE at launch and cannot switch tasks in-place; relaunch instead`,
    );
  }

  const taskDirName = resolveProjectTaskDirName(projectJson);
  const workerTaskDir = `${taskDirName}/${flowSubdir}/${taskFolderId}`;
  const workerTaskAbs = `${vars.remoteRepo}/${workerTaskDir}`;

  await verifyHostedTaskOnSlot(vars, workerTaskAbs);
  step('copy', 'Node-owned task verified; task documents and evidence preserved');

  // STEP A: resolve the existing worker's role + tmux target. This must NOT mutate any state
  // — if the nudge fails downstream, the prior run is still alive and we don't want to have
  // overwritten anything. Determine the target role from the slot's CURRENT flow type, not
  // the new run's flow: when the operator dispatches review-pr against a slot whose worker
  // is doing fix-bug, the worker is sitting in the fix-bug role's window. Targeting
  // primaryRoleForFlow(newFlowType) would land us in an empty / wrong pane.
  step('clean', 'Resolving role target (no pane teardown — nudge reuses existing worker)');
  const session = await resolveTmuxSession(vars.slotId, vars, { strict: true });
  const priorFlowTypeRaw = (await readSlotField(params.slotId, 'current_flow_type')) as
    | string
    | null;
  const priorRole = priorFlowTypeRaw ? primaryRoleForFlow(priorFlowTypeRaw as FlowType) : null;
  const newRole = primaryRoleForFlow(flowType);
  const workerRole = priorRole ?? newRole;
  const preferredWindow = agentDispatchWindow(workerRole);
  const acceptingPane = await resolveRetainedRunnerPane(
    vars,
    session,
    runner,
    preferredWindow ? `${session}:${preferredWindow}` : null,
  );
  if (!acceptingPane) {
    throw new Error(
      `No ${runner} runner pane accepts a nudge in ${session}; inspected existing panes only`,
    );
  }
  const workerTarget = acceptingPane.target;
  const primaryTarget: AgentContextTarget = {
    session,
    window: acceptingPane.window,
    pane: acceptingPane.pane,
    target: workerTarget,
  };

  // STEP B: send the nudge FIRST, BEFORE any ownership state mutation. Critical correctness
  // property: if the prompt fails to land (runner stayed busy past the hook/pane timeout, ssh hiccup,
  // etc.), the prior run is still active with its monitor + watchers + slot ownership intact.
  // Stomping prior ownership before delivery would leave the old worker executing without an
  // active monitor while the new run fails — silent split-brain.
  step('nudge', `Sending TASK.md prompt to existing worker at ${workerTarget}`);
  // Absolute path so the prompt resolves correctly regardless of the worker's current cwd —
  // Claude tool-use loops can chdir mid-task and a relative path would target the wrong place.
  const absoluteTaskMd = `${workerTaskAbs}/TASK.md`;
  const prompt = await resolveWorkerNudgePrompt(vars.projectName, {
    taskFile: absoluteTaskMd,
    taskDir: workerTaskAbs,
  });
  const nudgeTimeoutMs = resolveSafeSendTimeoutMs(runner);
  const { getRun, updateRun } = await import('../../runs/store.js');
  const deliveryOwnerRunId = (await readSlotField(params.slotId, 'current_run_id')) as
    | string
    | null;
  const deliveryOwnerRun =
    deliveryOwnerRunId && deliveryOwnerRunId !== params.runId ? getRun(deliveryOwnerRunId) : null;
  const deliveryOwnerContext = deliveryOwnerRun
    ? selectAgentContext(deliveryOwnerRun, { role: 'primary' })
    : null;
  const retainedSession = deliveryOwnerRun
    ? resolveRunRetainedSessionBinding(deliveryOwnerRun, deliveryOwnerContext)
    : { binding: null, reason: null };

  // Delivery-boundary pressure gate (MANUAL-000109): a nudge delivers a new
  // task without dispatchExecute, so run the gate after all target resolution
  // and immediately before the irreversible send. Re-read the run so an
  // earlier gate's durable consumption stamp is visible to this boundary.
  await recordRetainedPrBaseline(params.runId, vars);
  const latestRequestingRun = getRun(params.runId) ?? requestingRun;
  await enforceDispatchPressureGate({
    machine: vars.machine,
    runId: params.runId,
    run: latestRequestingRun,
    attemptKey: `${params.runId}:${dispatchStartedAtMs(latestRequestingRun) ?? 'no-attempt'}`,
    onInfo: (detail) => step('info', detail),
    deps: {
      persistRun: async (runId, patch) => {
        const { updateRun, persistRunNow } = await import('../../runs/store.js');
        await persistRunNow(updateRun(runId, patch), 'pressure-override-consumption');
      },
    },
  });
  const sent = await withRunnerPromptMutationBoundary(
    () => clearWorkerSignalsForDispatch(vars, workerTaskAbs),
    () =>
      sendRunnerInstructionSafely(
        vars,
        workerTarget,
        runner,
        prompt,
        '[nudge]',
        nudgeTimeoutMs,
        // ADR-032 Phase 3A: persist a hook-only degraded hold through the ADR-031 audit.
        {
          forceBusyPoll: true,
          recovery: { runId: params.runId, emit },
          ...retainedSessionSendOption(retainedSession),
        },
      ),
  );
  if (!sent) {
    // Capture the pane tail so the failure is debuggable rather than a context-free timeout.
    const paneRes = await execOnSlot(
      vars,
      tmuxShellSnippet(`capture-pane -p -t ${shellQuote(workerTarget)} 2>/dev/null | tail -15`),
    );
    // No rollback needed — we deferred ownership mutation past this point. Prior run is still
    // the slot's owner and its monitor/watchers are intact. The new run fails cleanly.
    const timeoutRun = getRun(params.runId);
    if (timeoutRun) {
      updateRun(params.runId, {
        metrics: {
          ...timeoutRun.metrics,
          nudgeTimeoutCount: (timeoutRun.metrics.nudgeTimeoutCount ?? 0) + 1,
        },
      });
    }
    throw new NudgeTimeoutError(
      `Nudge to ${workerTarget} timed out — runner stayed busy past ${Math.round(nudgeTimeoutMs / 1000)}s. Pane tail:\n${paneRes.stdout}`,
      paneRes.stdout,
    );
  }

  // STEP C: nudge accepted. NOW stomp ownership atomically. The prior run's `Run` record
  // retains its old `slotId` field by design — `runForSlot` resolves through the slot's
  // `currentRunId` pointer first (see run-store.ts `selectSingleActiveRunForSlot`), so the
  // new run is correctly returned even though both records still reference this slot.
  // Preserving the prior Run's slotId keeps run-detail / observability views stable for the
  // operator. terminalizePriorRunOnSlot handles the cancel + terminalize + unwatch — see its
  // docstring for why each step is required.
  //
  // Inherit the prior owning run's nudgeCount BEFORE terminalize so the new run's primary
  // context starts at `priorOwnerNudgeCount + 1`, not `0 + 1`. Without this read here the
  // wizard's `×N` chip resets to 1 after every nudge regardless of how many we've sent into
  // the same worker, which also defeats the `high-nudge-count` risk-flag threshold.
  const priorOwnerContext =
    deliveryOwnerRun?.agentContexts?.find((c) => c.role === workerRole) ??
    deliveryOwnerRun?.agentContexts?.[0];
  const takenOver = takeOverWorker(deliveryOwnerRun, priorOwnerContext);

  const prior = await terminalizePriorRunOnSlot(params.slotId, params.runId, 'nudge');
  // Atomic claim: write every current_* field the contamination check (line
  // 1420-1462) reads. Skipping family/lane/variant here was the source of
  // half-cleared slot state — a later same-family dispatch would see
  // current_run_id=<new-id> + family=null and trip evaluateSlotIdentityPolicy
  // as "different identity, block".
  const nudgeClaim = await claimSlotStatusIf(
    params.slotId,
    // The final handoff claim must be the reservation holder — both nudge
    // entry paths (decision-card and wizard) reserve at FIND_SLOT, so an
    // absent reservation means it was cleared by a failure path or rival.
    (slot) => slotClaimBlockedByRelease(slot) === null && slot.handoff_run_id === params.runId,
    {
      // Working state is part of the SAME claim write: a separate follow-up
      // markSlotBusy would overwrite a release marker that landed in between
      // without bumping the epoch, letting that release kill the new owner.
      lifecycle: 'busy',
      phase: 'working',
      agent: 'working',
      handoff_run_id: null,
      current_run_id: params.runId,
      current_ticket_or_pr: params.ticketOrPr,
      current_flow_type: flowType,
      current_family_id: requestingRun.familyId ?? null,
      current_lane: requestingRun.lane ?? null,
      current_variant: requestingRun.variant ?? null,
      task_id: taskFolderId,
      task_file: `${workerTaskDir}/TASK.md`,
      dispatched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
  );
  if (!nudgeClaim.claimed) {
    throw Object.assign(new Error(`Slot ${params.slotId} is mid-release; nudge cannot claim it`), {
      code: SLOT_CLAIM_REFUSED_CODE,
    });
  }
  // The superseded run's episode, now that the new run owns the slot.
  await captureSupersededRunEpisode(prior);

  // STEP D: register the new run's agent context under the actual targeted role + bump nudge
  // count. We register under `workerRole` (the existing worker's role) rather than the new
  // run's flow-derived role because the agent context tracks WHERE the worker physically is —
  // the AgentContextTarget points at the prior role's tmux window which is where send-keys
  // landed. Monitor consults agentContexts to find the pane to probe; using the wrong role
  // here would have it look at an empty window.
  const workingContext = await upsertAgentContext(params.runId, workerRole, {
    status: 'working',
    modelQuestions: effectiveModelQuestionsForRun(requestingRun),
    taskFile: `${workerTaskDir}/TASK.md`,
    signalFile: `${workerTaskDir}/SIGNAL.json`,
    runner,
    target: primaryTarget,
    ...takenOver,
    // The nudged worker keeps the session it was already running, so the new
    // run inherits that identity. Without this the run reads back as
    // `session-not-captured` and the operator cannot reopen a live worker.
    ...(runnerSessionContextPatch(
      {
        runnerSessionId: retainedSession.binding?.runnerSessionId ?? null,
        runnerSessionPath: retainedSession.binding?.runnerSessionPath ?? null,
      },
      'branch-affinity nudge retained session',
    ) ?? {}),
  });
  step(
    'nudge',
    `Worker nudged on ${workerTarget} (role=${workerRole}, nudgeCount=${takenOver.nudgeCount})`,
  );

  // STEP E: wire signal-file watching for the new task path. Without this, monitorRun falls
  // back to slow polling at best, and the prior watch (still keyed on the old task path under
  // the prior runId) keeps short-circuiting any push-handler signals as a runId mismatch —
  // the new run never receives push-based completion events. Match dispatchExecute's tail.
  if (workingContext) {
    await watchContext(params.slotId, workingContext);
  } else {
    await watchSlot(params.slotId);
  }

  // A release that lands after the final claim has already torn the slot down
  // (or is mid-teardown behind its releasing marker) and removed its watchers
  // — a watcher wired after that would leak against a slot the registry says
  // is free, and dispatch.done would report a successful nudge onto a dead
  // worker. Re-verify from ONE row snapshot (owner may be retained while the
  // releasing marker is up, so checking current_run_id alone misses an
  // in-flight teardown) and undo only THIS run's wiring on loss — context
  // keys are role-based and reused, so an unscoped unwatch could strip a
  // successor's watch.
  const rowAfterWatch = await readSlotRow(params.slotId);
  const stillOwned =
    rowAfterWatch != null &&
    rowAfterWatch.current_run_id === params.runId &&
    rowAfterWatch.phase !== SLOT_PHASE_RELEASING;
  if (!stillOwned) {
    if (workingContext) {
      await unwatchContext(params.slotId, workingContext.id, { expectedRunId: params.runId });
    } else {
      await unwatchSlot(params.slotId, { expectedRunId: params.runId });
    }
    throw new Error(
      `Slot ${params.slotId} was released while the nudge was completing; run ${params.runId} no longer owns it`,
    );
  }

  emit('dispatch.done', { slotId: params.slotId, taskId: taskFolderId, runner });
  return {
    nudged: true,
    workerTarget,
    runner,
    model: slotModelRaw,
    harnessProfile: priorHarnessProfile,
  };
}
