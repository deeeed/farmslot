import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type AgentContext,
  type AgentContextTarget,
  agentDispatchWindow,
  type AgentRole,
  DEFAULT_CLAUDE_MODEL,
  type DispatchExecuteParams,
  FLOW_STEPS,
  nativeWorkerBindingIsHeld,
  normalizeFlowType,
  PipelineSteps,
  pipelineStepsForRun,
  type PressureAdmissionDecision,
  type PressureAdmissionReference,
  type PressureAdmissionRejected,
  type PressureOverrideAudit,
  primaryRoleForFlow,
  type ReviewSessionTrace,
  type Run,
  type SubStepRecord,
} from '@farmslot/protocol';
import { resolveReviewMode, runnerDefersOmittedEffort } from '@farmslot/review-dispatch';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import {
  markAgentContextStatus,
  selectAgentContext,
  upsertAgentContext,
} from '../../agents/contexts.js';
import { assertPRReviewWorktreeHead } from '../../backlog/pr-admission.js';
import {
  claimSlotStatusIf,
  execLocal,
  execOnSlot,
  farmslotRoot,
  getProjectField,
  isLocal,
  loadProjectVars,
  loadSlotVars,
  markSlotBusy,
  type ProjectVars,
  type RawProjectJson,
  readSlotField,
  resetSlot,
  resolveProjectTaskDirName,
  updateSlotStatus,
} from '../../core/index.js';
import { slotFileExists } from '../../core/slot-io.js';
import { SSH_CONNECT_SHELL_OPTIONS } from '../../core/ssh-options.js';
import {
  exactTmuxWindowTarget,
  firstWindowTarget,
  resolveTmuxPaneId,
  resolveTmuxSession,
  shellQuote,
  tmuxFieldFormat,
  tmuxShellSnippet,
} from '../../core/tmux.js';
import {
  resolveRemoteLaunchCommand,
  writeTmuxLaunchScript,
} from '../../core/tmux-launch-script.js';
import { auditBlindTrialTask, verifyBlindTrialForDispatch } from '../../evals/blind-trial.js';
import { usesNodeLink } from '../../fleet/node-link-policy.js';
import { ensureRunRuntimeReady } from '../../fleet/runtime-ready.js';
import {
  invalidateArtifactTextCache,
  invalidateLiveRecipeContextMemo,
} from '../../live-recipe/context.js';
import { assertDispatchProviderAuth } from '../../llm/auth-preflight.js';
import { pipelineReviewSelection } from '../../review/orchestrator.js';
import { usesPreviousReviewDelta } from '../../review/session-mode.js';
import {
  dispatchAppFromTask,
  prepareDispatchRunCapabilities,
  prepareRetainedRunCapabilities,
} from '../../run-engine/declared-capabilities.js';
import {
  attemptRepeatReviewResume,
  resolveRepeatReviewResumePlan,
} from '../../run-engine/review-session-chain.js';
import {
  assertRunnerLaunchPrerequisites,
  blindLaunchEnvironment,
  buildLaunchCommand,
  effectiveModelQuestionsForRun,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
  resolvePiModel,
  resolveRunnerEffort,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
  wrapWorkerShellCommand,
} from '../../runners/launch-command.js';
import { nodeModelCatalogs } from '../../runners/model-catalog.js';
import {
  assertNativeSlotReplacementOwner,
  dispatchNativeWorker,
  retireNativeWorkersForSlot,
} from '../../runners/native/worker.js';
import { NativeWorkerOperationUncertainError } from '../../runners/native/worker-error.js';
import { readSlotClockMs } from '../../runners/observability-clock.js';
import { waitForRunnerLaunchAck } from '../../runners/prompt-delivery-evidence.js';
import {
  assertSupportedRunnerSpelling,
  captureRunnerPromptAcceptanceBaseline,
  detectRunnerLaunchBlocker,
  execRunnerKeys,
  getRunnerDefinition,
  normalizeRunner,
  PromptDeliveryUncertainError,
  runnerAppliesOwnSandbox,
  runnerDefaultModel,
  runnerDefaultSafetyTier,
  runnerLaunchBlockerAutoActionKey,
  runnerNeedsPostLaunchPrompt,
  runnerPaneHasDeferredLaunchBlocker,
  runnerRequiresAccountResolvedModel,
  runnerResolvesPreTaskLaunchBlockers,
  runnerSupportsEffort,
  sendRunnerPostLaunchPrompt,
  withRunnerPromptMutationBoundary,
  workerDispatchPrompt,
} from '../../runners/registry.js';
import { assertRunnerAuthBeforeLaunch } from '../../runners/runner-auth.js';
import { buildRunnerObservabilityInstallCommand } from '../../runners/runner-observability.js';
import {
  assertScriptedRunnerConfig,
  scriptedCommandForRunner,
} from '../../runners/scripted-config.js';
import { dispatchStartedAtMs } from '../../runners/session-path-resolution.js';
import {
  captureRunnerSessionMetadata,
  isRunnerAliveUnderPane,
  listRunnerSessionFiles,
  recaptureRunnerSessionMetadataIfMissing,
} from '../../runners/session-process.js';
import {
  clearedRunnerSessionContextPatch,
  runnerSessionContextPatch,
} from '../../runners/session-record.js';
import { resolveRunnerAccountForDispatch } from '../../runners/status-provider.js';
import { createProviderUsageLimitError } from '../../runners/usage-limit-error.js';
import { resolveStrictAccountDispatchModel } from '../../runners/visible-models.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { clearWorkerSignalsForDispatch } from '../../tasks/checklist-target.js';
import { initializeAuthoredTaskOnSlot } from '../../tasks/existing-runtime.js';
import { verifyHostedTaskOnSlot } from '../../tasks/hosted-task-init.js';
import { pinnedTaskLibraries } from '../../tasks/pinned-libraries.js';
import { copyPreparedTaskRootSidecars, copyTaskDirSubdirectories } from '../../tasks/sidecars.js';
import { watchContext, watchSlot } from '../../tasks/watcher.js';
import { killAgentInSession, slotPrepare } from '../slot.js';

import { recreationOwnershipViolation, runLaunchPreludeAndSend } from './launch-clear.js';
import {
  capturePressureAdmissionDecisionsLightweight,
  PressureAdmissionRejectedError,
} from './pressure-admission.js';
import { buildDispatchRoleShellCommand, parseCapturedAgentPaneTarget } from './role-target.js';
import { resolveDispatchSafetyTier } from './safety-tier.js';
import {
  buildSlotClaimStatus,
  evaluateSlotIdentityPolicy,
  SLOT_CLAIM_REFUSED_CODE,
  slotClaimBlockedByHandoff,
  slotClaimBlockedByRelease,
} from './slot-scoring.js';
import { flowTypeToKey } from './task-flow-key.js';

export {
  branchContainsJiraKey,
  buildSlotClaimStatus,
  evaluateSlotIdentityPolicy,
  isCdpLive,
  isFreeSlot,
  resolveJiraTargetBranchFromFleet,
  slotScore,
  validateSlot,
} from './slot-scoring.js';
export {
  assertTicketRefMatchesProjectRepo,
  normalizeTicketRef,
  resolvePrRef,
  validateTicketRef,
} from './ticket-ref.js';
import { blindLaunchScript, blindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { usesEvalTrialCapsule } from '../../evals/trial-policy.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { assertPinnedRunDispatchable } from '../../run-engine/pinned-prepare.js';
import { admitWorkerLaunch } from '../../run-engine/worker-launch-preflight.js';

/**
 * Wait between the pre-clear (C-c C-u) and post-clear in the launch prelude
 * (long enough for delayed DA1/DA2 escape responses to arrive on stdin and
 * be swept by the second clear). Empirically chosen for anaconda's `(base)`
 * activation on darwin/zsh — bump if you see DA-leak failures on slower
 * remote shells (look for `1;2c0;276;0c…` chatter in the worker pane).
 */
const LAUNCH_PRELUDE_DA_WAIT_MS = 250;

/**
 * Settle window after the post-clear so the second `C-u` takes effect before
 * `send-keys -l` appends the literal launch line. Short — the post-clear
 * already cleared the buffer; this just guards against the rare case where
 * tmux hasn't yet flushed the keystroke to the receiving shell.
 */
const LAUNCH_PRELUDE_SETTLE_MS = 50;

/**
 * Fresh role windows start a login shell before dispatch sends the runner
 * launch line. On macOS/zsh, an immediate C-c during shell startup can exit the
 * pane; with dispatch's pane-died hook that removes the whole role window.
 */
const ROLE_WINDOW_STARTUP_SETTLE_MS = 500;
const ROLE_LAUNCH_FAILURE_DIAGNOSTIC_HOLD_SECONDS = 45;

type EventEmitter = (event: string, payload: unknown) => void;

async function captureAgentPaneTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  target = session,
): Promise<AgentContextTarget> {
  const raw = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(
        `display-message -p -t ${shellQuote(target)} '${tmuxFieldFormat(
          '#{session_name}:#{window_index}.#{pane_index}',
          '#{window_name}',
          '#{pane_id}',
        )}' 2>/dev/null`,
      ),
    )
  ).stdout.trim();
  return parseCapturedAgentPaneTarget(session, raw);
}

function isAutoNamedTmuxWindow(name: string, session: string, runner: string): boolean {
  return (
    name === session ||
    name === '0' ||
    name === runner ||
    ['zsh', 'bash', 'sh', 'fish', 'node', 'pwsh', 'tcsh'].includes(name)
  );
}

async function renameDefaultWorkerWindow(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  runner: string,
  workerWindowName: string,
): Promise<void> {
  const target = await firstWindowTarget(vars, session);
  const currentName = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(`display-message -p -t ${shellQuote(target)} '#{window_name}' 2>/dev/null`),
    )
  ).stdout.trim();
  if (
    currentName &&
    currentName !== workerWindowName &&
    !isAutoNamedTmuxWindow(currentName, session, runner)
  ) {
    console.log(
      `[dispatch] preserving user-set tmux window name session=${session} window=${currentName} desired=${workerWindowName}`,
    );
    return;
  }
  const renamed = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `rename-window -t ${shellQuote(target)} ${shellQuote(workerWindowName)} 2>/dev/null`,
    ),
  );
  if (renamed.exitCode !== 0) {
    throw new Error(
      `Failed to rename tmux window ${target} to ${workerWindowName}: ${renamed.stderr || renamed.stdout || `exit ${renamed.exitCode}`}`,
    );
  }
  await applyRoleWindowOptions(vars, exactTmuxWindowTarget(session, workerWindowName));
}

async function tmuxWindowExists(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  windowName: string,
): Promise<boolean> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -t ${shellQuote(exactTmuxWindowTarget(session, windowName))} -F '#{pane_index}' 2>/dev/null | head -1`,
    ),
  );
  return result.exitCode === 0 && result.stdout.trim().length > 0;
}

// Role windows must be live or gone, never parked as "Pane is dead". Runner
// postmortems belong in run artifacts/logs; leaving a dead tmux pane blocks the
// next dispatch from having an interactive target and makes the operator UI look
// broken. Set per-window because tmux doesn't apply remain-on-exit to existing
// windows via -g.
async function applyRoleWindowOptions(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<void> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`set-window-option -t ${shellQuote(target)} remain-on-exit off`),
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to disable remain-on-exit on ${target}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }

  // Defensive cleanup for panes created by older gateway builds that still had
  // remain-on-exit enabled. With remain-on-exit off this hook is normally inert,
  // but if tmux fires it for a retained dead pane we remove the pane instead of
  // letting it block input.
  const hookResult = await execOnSlot(
    vars,
    tmuxShellSnippet(`set-hook -w -t ${shellQuote(target)} pane-died 'kill-pane'`),
  );
  if (hookResult.exitCode !== 0) {
    throw new Error(
      `Failed to set pane-died hook on ${target}: ${hookResult.stderr || hookResult.stdout || `exit ${hookResult.exitCode}`}`,
    );
  }
}

// True when the role window's pane is in tmux's "dead" state (process exited while
// remain-on-exit was on). Such panes accept no input — `respawn-window -k` revives them.
// Inspecting pane[0] alone is sufficient: dispatch only ever creates single-pane role
// windows, and respawn-window -k replaces every pane in the target window regardless.
//
// Caller (`ensureWorkerRoleTarget`) gates this behind `tmuxWindowExists`, so a non-zero
// exit here means tmux actually failed (auth, missing socket) rather than "window gone."
// Surface that as an error instead of silently treating it as "alive" — pretending alive
// would then send the dispatch into a window we can't talk to.
async function isRoleWindowDead(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<boolean> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(target)} -F '#{pane_dead}' | head -1`),
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to inspect tmux role window ${target}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout.trim() === '1';
}

async function cleanupDeadPanesInSession(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<void> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `
list-windows -t ${shellQuote(session)} -F '#I' 2>/dev/null | while IFS= read -r win; do
  [ -n "$win" ] || continue
  # Both fields are integers and \`read\` splits on whitespace, so a space cannot
  # ambiguate them; this format stays as it is rather than moving to the shared
  # separator, which would mean reworking the loop into awk for no defect.
  "$TMUX_BIN" list-panes -t ${shellQuote(session)}:"$win" -F '#{pane_index} #{pane_dead}' 2>/dev/null | while read -r pane dead; do
    if [ "$dead" = "1" ]; then
      "$TMUX_BIN" kill-pane -t ${shellQuote(session)}:"$win"."$pane" 2>/dev/null || true
    fi
  done
done
`,
    ),
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to clean dead panes in tmux session ${session}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
}

/**
 * True when the runner process is alive under ANY pane of the target window.
 * A tmux window can hold more than one pane (a leftover split from a prior
 * session, a sandbox layout, etc.), and the runner may launch into any of
 * them — so probing only the first pane (`list-panes … | head -1`) misreads a
 * live worker in a sibling pane as "no runner process".
 */
export async function isRunnerAliveInAnyPane(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
): Promise<boolean> {
  const panePids = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(`list-panes -t ${shellQuote(target)} -F '#{pane_pid}' 2>/dev/null`),
    )
  ).stdout
    .split('\n')
    .map((pid) => pid.trim())
    .filter(Boolean);
  for (const panePid of panePids) {
    if (await isRunnerAliveUnderPane(vars, panePid, runner)) return true;
  }
  return false;
}

export async function waitForRunnerProcessExit(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isRunnerAliveInAnyPane(vars, target, runner))) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${runner} process to exit from ${target}`);
}

interface DispatchFailureCleanupDeps {
  killAgentInSession?: typeof killAgentInSession;
  waitForRunnerProcessExit?: typeof waitForRunnerProcessExit;
}

export async function cleanupLaunchedWorkerAfterDispatchFailure(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  role: AgentRole,
  deps: DispatchFailureCleanupDeps = {},
): Promise<void> {
  const killRunner = deps.killAgentInSession ?? killAgentInSession;
  const waitForExit = deps.waitForRunnerProcessExit ?? waitForRunnerProcessExit;

  // Prompt delivery can fail with the task still buffered in the composer.
  // A graceful `/exit` would append to that draft and submit both as one turn.
  // This runner was launched by the failed dispatch and has no accepted work to
  // preserve, so terminate it without typing into the TUI.
  await killRunner(vars, runner, role, { graceful: false });
  await waitForExit(vars, target, runner, 5_000);
}

/**
 * Confirm the launch send-keys actually started the runner. If the runner
 * process never appears in the pane's descendant tree within {@link timeoutMs},
 * the shell ate the launch line — usually because some terminal init left
 * bytes in stdin that mangled it. Throw an explicit dispatch failure rather
 * than letting run-monitor downstream misread "no agent process" as "worker
 * done" (the false-success path that left review-pr runs blocked at human-gate
 * waiting for an artifact that was never going to be written).
 *
 * Default timeout is 30s — generous enough for a cold-start codex over SSH to
 * a remote Linux node (sustained ~1s per remote exec, with 250ms polls that
 * leaves ~12 effective probes for the runner to appear). Bump if you see
 * legitimate dispatches timing out on slower remotes; keep it well under the
 * monitor's poll interval so a real launch failure surfaces before the human
 * gate ever opens.
 *
 * Captures the pane content on failure so the operator gets the actual zsh
 * "command not found" trail back instead of a context-free timeout.
 */
async function assertRunnerProcessStarted(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isRunnerAliveInAnyPane(vars, target, runner)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const pane = await execOnSlot(
    vars,
    tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} -S -50 2>/dev/null`),
  );
  const tail = pane.stdout.trim().split('\n').slice(-15).join('\n');
  throw new Error(
    `${runner} did not start in ${target} within ${Math.round(timeoutMs / 1000)}s — launch line never produced a runner process. ` +
      `Last pane content:\n${tail}`,
  );
}

export type RunnerLaunchBlockerResolverDeps = {
  exec?: typeof execOnSlot;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Bound provider account label (for typed usage-limit errors). */
  providerAccountLabel?: string | null;
  runtimeDir?: string;
};

export async function resolveRunnerLaunchBlockers(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  timeoutMs = 60_000,
  deps: RunnerLaunchBlockerResolverDeps = {},
): Promise<void> {
  const exec = deps.exec ?? execOnSlot;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  const autoActionAttempts = new Map<string, number>();
  const loggedExhaustedAutoActions = new Set<string>();
  let lastBlockerSummary = '';
  while (now() < deadline) {
    const paneResult = await exec(
      vars,
      tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null`),
    );
    if (paneResult.exitCode !== 0) {
      throw new Error(
        `Failed to inspect ${runner} launch blocker state in ${target}: ${paneResult.stderr || paneResult.stdout || `exit ${paneResult.exitCode}`}`,
      );
    }
    const pane = paneResult.stdout;
    const blocker = detectRunnerLaunchBlocker(pane, runner);
    if (!blocker) return;
    lastBlockerSummary = blocker.summary;

    const key = runnerLaunchBlockerAutoActionKey(blocker.autoAction, pane);
    if (key) {
      const attempts = autoActionAttempts.get(blocker.kind) ?? 0;
      if (attempts < 2) {
        if (blocker.autoAction === 'codex-refresh-hooks-and-trust') {
          const refreshed = await exec(
            vars,
            buildRunnerObservabilityInstallCommand(vars, runner, vars.remoteRepo, deps.runtimeDir, {
              accountLabel: deps.providerAccountLabel,
            }),
          );
          if (refreshed.exitCode !== 0) {
            throw new Error(
              `Failed to refresh trusted Codex hooks for ${target}: ${refreshed.stderr || refreshed.stdout || `exit ${refreshed.exitCode}`}`,
            );
          }
        }
        const keySequence =
          blocker.autoAction === 'codex-refresh-hooks-and-trust' ||
          blocker.autoAction === 'codex-skip-update'
            ? `${shellQuote(key)} ${shellQuote('Enter')}`
            : shellQuote(key);
        const result = await execRunnerKeys(vars, target, runner, keySequence, exec);
        if (result.exitCode !== 0) {
          throw new Error(
            `Failed to resolve ${runner} launch blocker ${blocker.kind} in ${target}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
          );
        }
        autoActionAttempts.set(blocker.kind, attempts + 1);
      } else if (!loggedExhaustedAutoActions.has(blocker.kind)) {
        console.log(
          `[dispatch] launch blocker ${blocker.kind} in ${target} still visible after repeated ${key} auto-action attempts; waiting for it to clear`,
        );
        loggedExhaustedAutoActions.add(blocker.kind);
      }
    } else if (blocker.kind === 'usage-limit') {
      const accountLabel = deps.providerAccountLabel?.trim() || 'ambient';
      throw createProviderUsageLimitError({
        accountLabel,
        provider: normalizeRunner(runner) === 'codex' ? 'codex' : normalizeRunner(runner),
        summary: `${blocker.summary} Provider account '${accountLabel}' hit a usage limit.`,
      });
    } else if (!runnerPaneHasDeferredLaunchBlocker(pane, runner, blocker)) {
      throw new Error(
        `${blocker.summary} Launch blocker has no safe automatic action; dispatch cannot continue.`,
      );
    }
    await sleep(1500);
  }
  const attemptedKinds = [...autoActionAttempts].map(
    ([kind, attempts]) => `${kind}${attempts > 1 ? ` (${attempts} attempts)` : ''}`,
  );
  throw new Error(
    `${runner} launch blocker did not clear in ${target} within ${Math.round(timeoutMs / 1000)}s. ${lastBlockerSummary}${
      attemptedKinds.length ? ` Auto-action was sent for: ${attemptedKinds.join(', ')}.` : ''
    }`,
  );
}

export async function ensureWorkerRoleTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  runner: string,
  role: AgentRole,
): Promise<string> {
  const windowName = agentDispatchWindow(role);
  // Self-heal: if the tmux session doesn't exist, recreate it. Otherwise downstream calls
  // (firstWindowTarget, tmuxWindowExists) throw "has no windows — cannot resolve a worker
  // target" because list-windows on a missing session returns empty stdout. The session can
  // legitimately disappear mid-dispatch when `killAllAgentWindows` hits the last-window case
  // — tmux's `kill-window` of the only window in a session also kills the session itself
  // (slot.ts:1625-1627 explicitly uses `kill-session` when windows.length === 1, but the
  // semantics are the same either way). Recreate with a role-named window in one step.
  const sessionExists =
    (await execOnSlot(vars, tmuxShellSnippet(`has-session -t ${shellQuote(session)} 2>/dev/null`)))
      .exitCode === 0;
  if (!sessionExists) {
    const initialWindow = windowName ?? 'worker';
    const created = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `new-session -d -s ${shellQuote(session)} -n ${shellQuote(initialWindow)} -c ${shellQuote(vars.remoteRepo)} ` +
          `${shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo))} 2>/dev/null`,
      ),
    );
    if (created.exitCode !== 0) {
      throw new Error(
        `Failed to recreate tmux session ${session}: ${created.stderr || created.stdout || `exit ${created.exitCode}`}`,
      );
    }
    if (!windowName) return await firstWindowTarget(vars, session);
    const target = `${session}:${windowName}`;
    await applyRoleWindowOptions(vars, target);
    return target;
  }

  const windowList = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(`list-windows -t ${shellQuote(session)} -F '#I' 2>/dev/null | head -1`),
    )
  ).stdout.trim();
  if (!windowList) {
    const initialWindow = windowName ?? 'worker';
    const recreated = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `kill-session -t ${shellQuote(session)} 2>/dev/null; ` +
          `new-session -d -s ${shellQuote(session)} -n ${shellQuote(initialWindow)} -c ${shellQuote(vars.remoteRepo)} ` +
          `${shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo))} 2>/dev/null`,
      ),
    );
    if (recreated.exitCode !== 0) {
      throw new Error(
        `Failed to recreate empty tmux session ${session}: ${recreated.stderr || recreated.stdout || `exit ${recreated.exitCode}`}`,
      );
    }
    if (!windowName) return await firstWindowTarget(vars, session);
    const target = `${session}:${windowName}`;
    await applyRoleWindowOptions(vars, target);
    return target;
  }

  // Only secondary roles that explicitly share their owner's pane have no
  // dispatch window. Resolve the actual first target for that legacy fallback;
  // primary orchestration dispatches use the canonical `worker` anchor above.
  if (!windowName) return await firstWindowTarget(vars, session);

  const roleTarget = `${session}:${windowName}`;
  if (await tmuxWindowExists(vars, session, windowName)) {
    if (await isRoleWindowDead(vars, roleTarget)) {
      // Pane sat on its postmortem (remain-on-exit) view — revive with a fresh shell so the
      // upcoming dispatch can send-keys the runner launch line into a live process. No stderr
      // suppression: when respawn-window fails we want the actual tmux message in the thrown
      // error, not "exit 1" with no context.
      const respawned = await execOnSlot(
        vars,
        tmuxShellSnippet(
          `respawn-window -k -t ${shellQuote(roleTarget)} -c ${shellQuote(vars.remoteRepo)} ` +
            shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo)),
        ),
      );
      if (respawned.exitCode !== 0) {
        throw new Error(
          `Failed to respawn dead tmux role window ${roleTarget}: ${respawned.stderr || respawned.stdout || `exit ${respawned.exitCode}`}`,
        );
      }
      await applyRoleWindowOptions(vars, roleTarget);
    }
    return roleTarget;
  }

  const firstTarget = await firstWindowTarget(vars, session);
  const currentName = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(
        `display-message -p -t ${shellQuote(firstTarget)} '#{window_name}' 2>/dev/null`,
      ),
    )
  ).stdout.trim();
  if (!currentName || isAutoNamedTmuxWindow(currentName, session, runner)) {
    await renameDefaultWorkerWindow(vars, session, runner, windowName);
    return roleTarget;
  }

  const created = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `new-window -t ${shellQuote(session)} -n ${shellQuote(windowName)} -c ${shellQuote(vars.remoteRepo)} -d ` +
        `${shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo))} 2>/dev/null`,
    ),
  );
  if (created.exitCode !== 0) {
    throw new Error(
      `Failed to create tmux role window ${roleTarget}: ${created.stderr || created.stdout || `exit ${created.exitCode}`}`,
    );
  }
  await applyRoleWindowOptions(vars, roleTarget);
  return roleTarget;
}

async function respawnRoleWindowForDispatch(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<void> {
  const respawned = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `respawn-window -k -t ${shellQuote(target)} -c ${shellQuote(vars.remoteRepo)} ` +
        shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo)),
    ),
  );
  if (respawned.exitCode !== 0) {
    throw new Error(
      `Failed to reset tmux role window ${target}: ${respawned.stderr || respawned.stdout || `exit ${respawned.exitCode}`}`,
    );
  }
  const collapse = await execOnSlot(
    vars,
    tmuxShellSnippet(`kill-pane -a -t ${shellQuote(target)} 2>/dev/null || true`),
  );
  if (collapse.exitCode !== 0) {
    throw new Error(
      `Failed to collapse tmux role window ${target} to a single pane: ${collapse.stderr || collapse.stdout || `exit ${collapse.exitCode}`}`,
    );
  }
  await applyRoleWindowOptions(vars, target);
}

async function respawnRoleWindowWithCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  command: string,
  beforeRespawn: () => Promise<void>,
  blindEnvironment?: readonly string[],
): Promise<void> {
  const resolvedCommand = await resolveRemoteLaunchCommand(vars, command);
  const launchCommand = await writeTmuxLaunchScript(
    vars,
    target,
    buildRoleLaunchCommandWithDiagnosticHold(
      resolvedCommand,
      vars.remoteRepo,
      Boolean(blindEnvironment),
    ),
    blindEnvironment,
    { resolved: true },
  );
  await beforeRespawn();
  const respawned = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `respawn-window -k -t ${shellQuote(target)} -c ${shellQuote(vars.remoteRepo)} ` +
        shellQuote(launchCommand),
    ),
  );
  if (respawned.exitCode !== 0) {
    throw new Error(
      `Failed to launch command in tmux role window ${target}: ${respawned.stderr || respawned.stdout || `exit ${respawned.exitCode}`}`,
    );
  }
  const collapse = await execOnSlot(
    vars,
    tmuxShellSnippet(`kill-pane -a -t ${shellQuote(target)} 2>/dev/null || true`),
  );
  if (collapse.exitCode !== 0) {
    throw new Error(
      `Failed to collapse tmux role window ${target} to a single pane after launch: ${collapse.stderr || collapse.stdout || `exit ${collapse.exitCode}`}`,
    );
  }
  await applyRoleWindowOptions(vars, target);
}

export function buildRoleLaunchCommandWithDiagnosticHold(
  command: string,
  remoteRepo: string,
  blind = false,
): string {
  // Keep the wrapper as the tmux pane process so launch failures can preserve
  // stderr briefly for diagnostics. If dispatch cleanup kills the child runner,
  // or a runner exits non-zero during launch/user quit, this outer shell can
  // remain until the diagnostic hold elapses, but the runner process itself is
  // already gone.
  const after = [
    '__farmslot_status=$?',
    'echo "[farmslot] runner launch command exited $__farmslot_status" >&2',
    'if [ "$__farmslot_status" -ne 0 ]; then',
    '  echo "[farmslot] preserving pane for launch diagnostics" >&2',
    `  sleep ${ROLE_LAUNCH_FAILURE_DIAGNOSTIC_HOLD_SECONDS}`,
    'fi',
    buildDispatchRoleShellCommand(remoteRepo),
  ];
  // A blind body runs in the launch script itself, never in a child's argv.
  if (blind) return blindLaunchScript(command, after);
  return `bash -c ${shellQuote([`bash -lc ${shellQuote(command)}`, ...after].join('\n'))}`;
}

async function tmuxSessionExists(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<boolean> {
  return (
    (await execOnSlot(vars, tmuxShellSnippet(`has-session -t ${shellQuote(session)} 2>/dev/null`)))
      .exitCode === 0
  );
}

async function tmuxTargetHasPane(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<boolean> {
  const pane = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(target)} -F '#{pane_pid}' 2>/dev/null | head -1`),
  );
  return pane.exitCode === 0 && pane.stdout.trim().length > 0;
}

async function optionalFirstWindowTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-windows -t ${shellQuote(session)} -F '#I' 2>/dev/null | head -1`),
  );
  const firstIdx = result.stdout.trim();
  return firstIdx ? `${session}:${firstIdx}` : null;
}

export interface ExecutePressureOutcome {
  /** Set when the dispatch must fail with this backend-owned decision. */
  rejection: PressureAdmissionRejected | null;
  /** Set when a valid current one-shot override admits exactly this dispatch. */
  acceptedOverride: PressureOverrideAudit | null;
}

/**
 * Pure execute-boundary composition of the freshly recomputed admission
 * decision with the run's stored override audit and preview identity:
 *  - a rejected decision fails the dispatch (an override bound to a different
 *    machine reports PRESSURE_OVERRIDE_MISMATCH);
 *  - an admitted non-override decision whose machine/generation no longer
 *    matches the client-forwarded preview identity fails with
 *    PRESSURE_PREVIEW_STALE, embedding the FRESH evidence to refresh against;
 *  - an accepted override (already validated against the current generation
 *    by the policy) is surfaced for audit persistence.
 */
export function resolveExecutePressureOutcome(input: {
  machine: string;
  decision: PressureAdmissionDecision | undefined;
  storedOverride?: PressureOverrideAudit;
  admissionRef?: PressureAdmissionReference;
  /**
   * Identity of the current DISPATCH engine attempt. A stored override that
   * was already consumed by a DIFFERENT attempt rejects with
   * PRESSURE_OVERRIDE_CONSUMED; the same attempt stays idempotent so a
   * provider retry inside one attempt does not double-spend the override.
   * Callers without an attempt context (engine pre-claim binds) omit it, so a
   * consumed override always rejects there.
   */
  attemptKey?: string;
}): ExecutePressureOutcome {
  const { machine, storedOverride, admissionRef } = input;
  let decision = input.decision;
  // Last guard before launch: a missing decision is never an admission. The
  // capture helper always returns an entry per requested machine, but this
  // pure boundary must fail closed on its own.
  if (!decision) {
    return {
      rejection: {
        outcome: 'rejected',
        machine,
        state: 'unavailable',
        code: 'PRESSURE_EVIDENCE_UNAVAILABLE',
        reason: `No pressure admission decision was produced for machine ${machine}; dispatch fails closed.`,
        causes: [],
        evidence: {
          machine,
          generation: null,
          evaluatedAt: new Date().toISOString(),
          samples: [],
          consecutiveCriticalSamples: 0,
          requiredConsecutiveCriticalSamples: 0,
          staleAfterMs: 0,
          latestSampleAt: null,
        },
        overridable: false,
      },
      acceptedOverride: null,
    };
  }
  if (
    decision?.outcome === 'rejected' &&
    decision.overridable &&
    storedOverride &&
    storedOverride.machine !== machine
  ) {
    decision = {
      ...decision,
      code: 'PRESSURE_OVERRIDE_MISMATCH',
      reason: `Override is bound to machine ${storedOverride.machine} but the dispatch targets ${machine}; submit a fresh override for this machine. ${decision.reason}`,
    };
  }
  if (decision?.outcome === 'rejected') {
    return { rejection: decision, acceptedOverride: null };
  }
  // Guard enabled: an override bound to a DIFFERENT machine rejects even when
  // the selected machine's own decision is green. A misdirected override is
  // operator intent that must not silently evaporate. The disabled kill
  // switch (the deliberate global bypass) ignores it.
  if (
    decision?.outcome === 'admitted' &&
    decision.state !== 'disabled' &&
    storedOverride &&
    storedOverride.machine !== machine
  ) {
    return {
      rejection: {
        outcome: 'rejected',
        machine,
        state: 'stale',
        code: 'PRESSURE_OVERRIDE_MISMATCH',
        reason: `Override is bound to machine ${storedOverride.machine} but the dispatch targets ${machine}; drop the override or submit one for this machine.`,
        causes: [],
        evidence: decision.evidence,
        overridable: false,
      },
      acceptedOverride: null,
    };
  }
  // One-shot consumption: while the pressure guard is enabled, an override
  // spent by another DISPATCH attempt can never admit again, even if pressure
  // has receded or the generation happens to still match. Keep this before the
  // decision-state branch so replay cannot become green and silently bypass
  // the authorization record. The global disabled state remains the explicit
  // bypass for every pressure-only rejection.
  if (
    decision?.outcome === 'admitted' &&
    decision.state !== 'disabled' &&
    storedOverride?.consumed &&
    storedOverride.consumed.attemptKey !== input.attemptKey
  ) {
    return {
      rejection: {
        outcome: 'rejected',
        machine,
        state: 'sustained-critical',
        code: 'PRESSURE_OVERRIDE_CONSUMED',
        reason: `Override for ${machine} was already consumed at ${storedOverride.consumed.consumedAt} by dispatch attempt ${storedOverride.consumed.attemptKey}; submit a fresh override for this dispatch.`,
        causes: [],
        evidence: decision.evidence,
        overridable: true,
      },
      acceptedOverride: null,
    };
  }
  if (
    decision?.outcome === 'admitted' &&
    decision.state !== 'override' &&
    // Kill switch off: no preview identity to enforce. A ref recorded while
    // admission was enabled must not turn into a stale rejection.
    decision.state !== 'disabled' &&
    admissionRef &&
    // FIND_SLOT validated and consumed the ref before claiming the slot; a
    // long PREPARE afterwards must not fail green-to-green here. Only an
    // UNconsumed ref (a path that skipped FIND_SLOT validation) is enforced
    // The fresh recompute above still rejects genuinely unsafe pressure.
    !admissionRef.consumedAt &&
    (admissionRef.machine !== machine ||
      admissionRef.pressureGeneration !== decision.evidence.generation)
  ) {
    return {
      rejection: {
        outcome: 'rejected',
        machine,
        state: 'stale',
        code: 'PRESSURE_PREVIEW_STALE',
        reason: `Dispatch was previewed against pressure generation ${admissionRef.pressureGeneration} on ${admissionRef.machine}, but ${machine} is now at ${decision.evidence.generation ?? 'none'}; refresh the preview and dispatch against the fresh decision.`,
        causes: [],
        evidence: decision.evidence,
        overridable: false,
      },
      acceptedOverride: null,
    };
  }
  if (decision?.outcome === 'admitted' && decision.state === 'override' && decision.override) {
    return { rejection: null, acceptedOverride: decision.override };
  }
  return { rejection: null, acceptedOverride: null };
}

/** Gateway-side consumption stamp for a validated preview identity. FIND_SLOT
 * applies this after its pre-claim admission passes; already-consumed refs
 * pass through unchanged so a retry cannot re-stamp a newer time. */
export function consumedPressureAdmissionRef(
  ref: PressureAdmissionReference,
): PressureAdmissionReference {
  return ref.consumedAt ? ref : { ...ref, consumedAt: new Date().toISOString() };
}

export interface DispatchPressureGateDeps {
  /** In-memory lightweight capture; injectable so integration tests can prove
   * the gate reads current evidence per call and never a settled cache. */
  capture?: typeof capturePressureAdmissionDecisionsLightweight;
  /** DURABLE run persistence for the override consumption stamp. Must resolve
   * only after the stamp is on disk. Background-scheduled persistence does
   * not satisfy intent-before-launch. */
  persistRun?: (runId: string, patch: { pressureOverride: PressureOverrideAudit }) => Promise<void>;
}

/**
 * The launch-boundary pressure gate shared by dispatchExecute and nudge
 * delivery. Reads current in-memory evidence (fresher than any snapshot
 * cache), composes it with the run's stored override/preview identity, and on
 * an accepted override persists the attempt-bound consumption BEFORE
 * returning. Intent lands durably before any launch effect.
 */
export async function enforceDispatchPressureGate(input: {
  machine: string;
  runId?: string;
  run: Pick<import('@farmslot/protocol').Run, 'pressureOverride' | 'pressureAdmissionRef'> | null;
  attemptKey: string;
  onInfo?: (detail: string) => void;
  deps?: DispatchPressureGateDeps;
}): Promise<void> {
  const capture = input.deps?.capture ?? capturePressureAdmissionDecisionsLightweight;
  const storedOverride = input.run?.pressureOverride;
  const decision = capture(
    [input.machine],
    storedOverride
      ? {
          override: {
            machine: storedOverride.machine,
            pressureGeneration: storedOverride.pressureGeneration,
            reason: storedOverride.reason,
          },
          principalId: storedOverride.principalId,
        }
      : {},
  ).get(input.machine);
  const outcome = resolveExecutePressureOutcome({
    machine: input.machine,
    decision,
    storedOverride,
    admissionRef: input.run?.pressureAdmissionRef,
    attemptKey: input.attemptKey,
  });
  if (outcome.rejection) throw new PressureAdmissionRejectedError(outcome.rejection);
  // A submitted one-shot authorization bound to this machine is consumed for
  // the current attempt whenever the dispatch proceeds, even when current
  // pressure no longer needs it (machine went green, or the global guard is
  // off). A spendable override must never survive the launch it authorized,
  // nor revive after the guard is re-enabled. Intent before effect: the
  // consumption stamp is DURABLE before the gate returns; same-attempt
  // re-entry is idempotent.
  const boundOverride =
    storedOverride && storedOverride.machine === input.machine ? storedOverride : undefined;
  if (boundOverride) {
    if (!boundOverride.consumed && input.runId && input.deps?.persistRun) {
      // Preserve the run-create audit exactly (requestedAt/principal/reason);
      // the policy rebuilds requestedAt per evaluation, so persisting a
      // freshly accepted copy would erase the original request time. Only the
      // consumption stamp is added here.
      await input.deps.persistRun(input.runId, {
        pressureOverride: {
          ...boundOverride,
          consumed: { attemptKey: input.attemptKey, consumedAt: new Date().toISOString() },
        },
      });
    }
    input.onInfo?.(
      `Pressure override for ${input.machine} by principal ${boundOverride.principalId} ${
        outcome.acceptedOverride
          ? `accepted against generation ${boundOverride.pressureGeneration}`
          : 'not required by current pressure'
      }; consumed for dispatch attempt ${input.attemptKey}.`,
    );
  }
}

/** A fresh conversation for a verified delta remains in the requested review lineage. */
export function primaryReviewIdForDispatch(run: Run | null | undefined): string | undefined {
  if (run?.flowType !== 'review-pr') return undefined;
  return usesPreviousReviewDelta(run) ? run.repeatReviewContext?.session?.reviewId : randomUUID();
}

export async function dispatchExecute(
  params: DispatchExecuteParams,
  emit: EventEmitter,
  options: {
    nativeRetainedFrom?: { runId: string; contextId: string };
    assertCurrent?: () => void;
    /** PREPARE ran in the engine; params.skipPrepare only avoids doing it twice. */
    preparationRan?: boolean;
    /** Slot activation keeps its run's existing evidence baseline after preparation. */
    preserveDispatchBaseline?: boolean;
    /** Synchronous notification before a launch can reach a worker. */
    onLaunchAttempt?: () => void;
  } = {},
): Promise<{ dispatched: boolean; launchCommand?: string }> {
  options.assertCurrent?.();
  const vars = await loadSlotVars(params.slotId);
  options.assertCurrent?.();

  // Check dispatchability
  if (vars.slotMode === 'disabled') throw new Error(`Slot ${params.slotId} is disabled`);
  if (vars.slotMode === 'custom' && !params.force)
    throw new Error(`Slot ${params.slotId} is in manual mode — use force`);

  let projectVars: ProjectVars | undefined;
  let projectJson: RawProjectJson = {};
  try {
    projectVars = await loadProjectVars(vars.projectName);
    projectJson = projectVars.projectJson;
  } catch (err) {
    // Missing project.json or unreadable resources: fall back to an empty record so the
    // dispatcher can still launch with defaults. Per-field reads below null-check the result.
    console.warn(
      `[dispatch] project vars load failed for ${vars.projectName}, using empty defaults: ${(err as Error).message}`,
    );
  }

  // Resolve task file path
  let taskFilePath = params.taskFile;
  if (!path.isAbsolute(taskFilePath)) {
    taskFilePath = path.join(farmslotRoot(), taskFilePath);
  }
  if (!existsSync(taskFilePath)) throw new Error(`Task file not found: ${taskFilePath}`);

  const step = (name: string, detail: string, outcome?: SubStepRecord['outcome']) =>
    emit('dispatch.step', { name, detail, ...(outcome ? { outcome } : {}) });

  // Parse task file for metadata
  const taskContent = await readFile(taskFilePath, 'utf-8');
  const taskDir = path.dirname(taskFilePath);
  const taskFolderId = path.basename(taskDir);
  const flowSubdir = path.basename(path.dirname(taskDir));
  const {
    getRun,
    getRunWithArchived,
    updateRun: updateRunStore,
  } = await import('../../runs/store.js');
  const currentRun = params.runId ? getRun(params.runId) : null;
  const nativeDispatchBoundary = currentRun?.steps.find(
    (entry) => entry.name === 'dispatch',
  )?.startedAt;
  const transport = currentRun?.transport ?? params.transport ?? 'tmux';
  if (params.transport && currentRun && params.transport !== (currentRun.transport ?? 'tmux'))
    throw new Error('Dispatch must preserve the run transport');
  if (transport === 'native') {
    if (!currentRun) throw new Error('Native dispatch requires a persisted run');
    assertNativeRunOwner(currentRun);
  }
  assertNativeSlotReplacementOwner(params.slotId, params.runId);
  if (options.nativeRetainedFrom && (transport !== 'native' || !params.skipPrepare))
    throw new Error('Native retained handoff requires native transport without preparation');

  // Sustained-pressure admission recompute (MANUAL-000109). Execution never
  // trusts a preview-time decision. The gate is run once early for a cheap
  // fail-fast and again immediately before each irreversible runner effect,
  // because pressure can change during task preparation and target setup.
  // Re-reading the run at each boundary also observes a durable one-shot
  // consumption stamp written by an earlier boundary.
  const pressureAttemptKey = `${params.runId ?? 'no-run'}:${
    currentRun ? (dispatchStartedAtMs(currentRun) ?? 'no-attempt') : 'no-attempt'
  }`;
  let assertPreflightCurrent: () => Promise<void> = async () => {};
  const runPressureGate = async (): Promise<void> => {
    options.assertCurrent?.();
    await assertPreflightCurrent();
    const latestRun = params.runId ? getRun(params.runId) : currentRun;
    if (
      currentRun?.transport === 'native' &&
      latestRun?.steps.find((entry) => entry.name === 'dispatch')?.startedAt !==
        nativeDispatchBoundary
    )
      throw new NativeWorkerOperationUncertainError(
        'handoff',
        'The native dispatch attempt was superseded.',
        undefined,
      );
    await enforceDispatchPressureGate({
      machine: vars.machine,
      runId: params.runId,
      run: latestRun ?? null,
      attemptKey: pressureAttemptKey,
      onInfo: (detail) => step('info', detail),
      deps: {
        // Durable intent-before-launch: update in memory, then await the
        // explicit on-disk persist. Background scheduling is not enough here.
        persistRun: async (runId, patch) => {
          const updated = updateRunStore(runId, patch);
          const { persistRunNow } = await import('../../runs/store.js');
          await persistRunNow(updated, 'pressure-override-consumption');
        },
      },
    });
    options.assertCurrent?.();
  };
  await runPressureGate();
  // Refresh stale prepared selections before admission observes the bundle.
  const nodeSupport =
    transport === 'native'
      ? null
      : await ensureNodeSupportBundle(vars, projectVars?.runtimeDir ?? '.agent', { projectVars });
  if (transport !== 'native')
    assertPreflightCurrent = await admitWorkerLaunch({
      runId: params.runId,
      vars,
      projectVars,
      supportDir: nodeSupport?.supportDir,
      assertCurrent: options.assertCurrent,
      record: step,
    });

  const branch =
    extractField(taskContent, /^\*\*Branch:\*\*\s*`?([^`\n]+)/m) ||
    extractField(taskContent, /^PR_BRANCH:\s*(\S+)/m) ||
    extractField(taskContent, /^BRANCH:\s*(\S+)/m) ||
    '';

  const parsedTaskId = taskFolderId.split('-').slice(0, 2).join('-').toUpperCase();
  const taskId = currentRun?.ticketOrPr ?? parsedTaskId;
  const taskProfileFlowType = extractField(taskContent, /^- Task profile:\s*(\S+)/m);
  const workerHeadingFlowType =
    extractField(taskContent, /^# Worker:\s*(.+)/m)
      ?.toLowerCase()
      .replace(/\s+/g, '-') || '';
  const flowType = currentRun?.flowType || taskProfileFlowType || workerHeadingFlowType;
  const runRecipeGate = () =>
    prepareDispatchRunCapabilities({
      run: currentRun ?? undefined,
      project: projectVars,
      slot: vars,
      flow: flowType,
      mode: params.mode ?? 'autonomous',
      app: selectedApp || undefined,
      assertCurrent: options.assertCurrent,
    });
  const defaultFlowKey =
    flowTypeToKey(taskProfileFlowType) ||
    flowTypeToKey(flowType) ||
    flowTypeToKey(workerHeadingFlowType);
  const selectedApp = dispatchAppFromTask(params.app, taskContent);
  const { runner, model, effort } = resolveDispatchRunnerModelEffort({
    paramsRunner: params.runner,
    paramsModel: params.model,
    paramsEffort: params.effort,
    taskContent,
    defaultFlowKey,
    projectJson,
    currentRunEffort: currentRun?.effort,
    hasNativeProfile: Boolean(currentRun?.nativeProfile),
    machine: vars.machine,
    transport,
  });
  const scripted = currentRun?.scripted ?? params.scripted;
  const scriptedCommand = scriptedCommandForRunner(runner, scripted, projectJson, vars.projectName);
  assertScriptedRunnerConfig({
    runner,
    scripted,
    projectName: vars.projectName,
    projectConfig:
      scripted?.mode === 'command' && scriptedCommand
        ? { scripted: { commands: { [scripted.commandRef]: scriptedCommand } } }
        : null,
  });
  assertRunnerLaunchPrerequisites(vars, runner);
  const flowSteps = currentRun
    ? pipelineStepsForRun(currentRun)
    : flowType
      ? (FLOW_STEPS[normalizeFlowType(flowType)] ?? [])
      : [];
  const flowRunsProjectReview =
    flowSteps.includes(PipelineSteps.REVIEW) &&
    currentRun?.engineState?.evalExperiment?.review !== false &&
    currentRun?.pipelineReview !== 'none';
  const selectedReview = currentRun ? pipelineReviewSelection(currentRun) : undefined;
  const trialReviewRunner = currentRun?.engineState?.evalExperiment?.reviewRunner;
  const trialReviewModel = currentRun?.engineState?.evalExperiment?.reviewModel;
  const effectiveReviewRunner =
    trialReviewRunner ?? selectedReview?.runner ?? projectJson.review?.runner;
  const effectiveReviewModel =
    trialReviewModel ?? selectedReview?.model ?? projectJson.review?.model;
  // Check gateway-side provider auth before dispatchExecute claims the slot or launches a worker.
  // (Runs alongside assertRunnerAuthBeforeLaunch because slot/host locality is resolved here.)
  assertDispatchProviderAuth(
    {
      runner,
      model,
      review:
        flowRunsProjectReview && (projectJson.review || selectedReview || trialReviewRunner)
          ? {
              project: vars.projectName,
              enabled:
                projectJson.review?.enabled === true ||
                Boolean(selectedReview) ||
                Boolean(trialReviewRunner),
              runner: effectiveReviewRunner,
              model: effectiveReviewModel,
            }
          : null,
      isLocalSlot: isLocal(vars.host, vars.machine),
      ...(params.providerAccountLabel ? { codexUsesLb: false } : {}),
    },
    (warning) => {
      step('warn', `Provider auth preflight: ${warning.hint}`);
      console.warn(
        `[dispatch] provider auth preflight warning (${warning.provider}): ${warning.hint}`,
      );
    },
  );
  await assertRunnerAuthBeforeLaunch(
    vars,
    runner,
    model,
    projectJson,
    projectVars,
    currentRun?.domain,
  );
  const taskDirName = resolveProjectTaskDirName(projectJson);
  const workerTaskDir = `${taskDirName}/${flowSubdir}/${taskFolderId}`;
  const priorReviewRun = currentRun?.repeatReviewContext?.priorRunId
    ? ((await getRunWithArchived(currentRun.repeatReviewContext.priorRunId)) ?? null)
    : null;
  const primaryReviewId = primaryReviewIdForDispatch(currentRun);
  const repeatReviewMode = resolveReviewMode({ run: currentRun });
  const existingNativeBinding =
    currentRun?.transport === 'native'
      ? selectAgentContext(currentRun, { role: primaryRoleForFlow(currentRun.flowType) })
          ?.nativeSession
      : undefined;
  const repeatReviewResumePlan =
    currentRun && !existingNativeBinding
      ? resolveRepeatReviewResumePlan(currentRun, priorReviewRun, runner, model, effort)
      : ({ kind: 'fresh' } as const);
  if (repeatReviewResumePlan.kind === 'refused')
    throw new Error(
      `WARM review unavailable: ${repeatReviewResumePlan.reason}. Wait or choose COLD.`,
    );
  let reviewSessionContinuity: ReviewSessionTrace['continuity'] | undefined;
  const recordReviewSession = (trace: ReviewSessionTrace): void => {
    if (!currentRun?.repeatReviewContext) return;
    const latest = getRun(currentRun.id);
    if (!latest?.repeatReviewContext) return;
    reviewSessionContinuity = trace.continuity;
    updateRunStore(currentRun.id, {
      repeatReviewContext: {
        ...latest.repeatReviewContext,
        session: {
          ...(latest.repeatReviewContext.session?.fallback
            ? latest.repeatReviewContext.session
            : {}),
          ...trace,
        },
      },
    });
  };

  if (repeatReviewResumePlan.kind === 'delta-cold')
    throw new Error(
      'Review continuation support changed after task freezing; regenerate the request before dispatch',
    );
  if (transport === 'native' && currentRun?.repeatReviewContext && !existingNativeBinding) {
    if (repeatReviewResumePlan.kind === 'native-resume') {
      if (!params.skipPrepare)
        throw new Error('Native review resume requires the prepared dispatch path');
      const source = repeatReviewResumePlan.binding;
      options = {
        ...options,
        nativeRetainedFrom: { runId: source.priorRunId, contextId: source.contextId },
      };
      recordReviewSession({
        mode: 'warm',
        continuity: 'resume-unconfirmed',
        priorRunId: source.priorRunId,
        priorSessionId: source.runnerSessionId,
      });
    } else {
      recordReviewSession({
        mode: repeatReviewMode,
        continuity: 'fresh',
        priorRunId: currentRun.repeatReviewContext.priorRunId,
      });
    }
  }
  const launchNative = async () => {
    if (!currentRun) throw new Error('Native dispatch requires a persisted run');
    if (usesEvalTrialCapsule(currentRun.engineState?.evalExperiment?.blind))
      throw new Error(
        'Blind eval trials run terminal workers, which start without GitHub credentials.',
      );
    const result = await dispatchNativeWorker({
      runId: currentRun.id,
      vars,
      retainedFrom: options.nativeRetainedFrom,
      role: primaryRoleForFlow(currentRun.flowType),
      taskId,
      taskFile: `${workerTaskDir}/TASK.md`,
      signalFile: `${workerTaskDir}/SIGNAL.json`,
      runner,
      model,
      effort,
      safetyTier:
        resolveDispatchSafetyTier({
          paramsTier: params.safetyTier,
          runTier: currentRun.safetyTier,
          projectDefaultRaw: projectJson.default_safety_tier,
        }) ?? runnerDefaultSafetyTier(runner),
      domain: resolveEffectiveDomain(currentRun.domain, vars.domain),
      project: projectJson,
      projectVars,
      accountLabel: params.providerAccountLabel,
      beforeInput: async () => {
        await runPressureGate();
        options.onLaunchAttempt?.();
      },
      beforeFreshLaunch: async () => {
        await ensureRunRuntimeReady(
          params.slotId,
          currentRun.id,
          runPressureGate,
          options.assertCurrent,
        );
        options.onLaunchAttempt?.();
      },
      assertCurrent: options.assertCurrent,
      emit,
    });
    if (primaryReviewId)
      await upsertAgentContext(currentRun.id, primaryRoleForFlow(currentRun.flowType), {
        reviewId: primaryReviewId,
      });
    const latest = getRun(currentRun.id)!;
    if (latest.repeatReviewContext) {
      const reviewer = selectAgentContext(latest, { role: primaryRoleForFlow(latest.flowType) });
      recordReviewSession({
        ...latest.repeatReviewContext.session,
        mode: resolveReviewMode({ run: latest }),
        continuity: reviewer?.nativeSession?.handoffCompletedAt ? 'resumed' : 'fresh',
        sessionId: reviewer?.runnerSessionId ?? undefined,
      });
      const { persistRunNow } = await import('../../runs/store.js');
      await persistRunNow(getRun(currentRun.id)!, 'native review session continuity');
    }
    return result;
  };
  if (
    currentRun?.transport === 'native' &&
    selectAgentContext(currentRun, {
      role: primaryRoleForFlow(currentRun.flowType),
    })?.nativeSession
  ) {
    // Reconcile the existing reservation before preparation, slot claims or task copies.
    // Re-copying TASK.md here would erase progress written while the gateway was away.
    await prepareRetainedRunCapabilities(currentRun.id);
    try {
      return await launchNative();
    } catch (error) {
      if (error instanceof NativeWorkerOperationUncertainError) throw error;
      throw new NativeWorkerOperationUncertainError(
        'delivery',
        'Native worker reconciliation requires attention; existing work is preserved.',
        error,
      );
    }
  }
  // Prepare refuses a build that does not match. This covers every path that
  // reaches a new launch without that prepare (skipPrepare, restart recovery),
  // before the slot is claimed; a native worker reconciled above keeps running.
  // A config that failed to load counts as pinned.
  if (currentRun) assertPinnedRunDispatchable(currentRun, projectVars?.projectJson);

  step(
    'info',
    `${flowSubdir}/${taskFolderId} → ${params.slotId} (${runner}/${model}${effort ? `/${effort}` : ''})`,
  );
  if (params.mode === 'validation') {
    step(
      'warn',
      'Validation mode is active — review/human gates may auto-resolve. Use only for explicit validation lanes.',
    );
    console.warn(
      `[dispatch] validation mode enabled for ${params.slotId}/${taskId} (${flowType || 'unknown-flow'})`,
    );
  }

  // 0. Guard against slot contamination from a different run/task.
  const existingRunId = (await readSlotField(params.slotId, 'current_run_id')) as string | null;
  const existingTicket = (await readSlotField(params.slotId, 'current_ticket_or_pr')) as
    | string
    | null;
  const existingFlow = (await readSlotField(params.slotId, 'current_flow_type')) as string | null;
  const existingRunner = (await readSlotField(params.slotId, 'runner')) as string | null;
  const existingFamily = (await readSlotField(params.slotId, 'current_family_id')) as string | null;
  const existingLane = (await readSlotField(params.slotId, 'current_lane')) as string | null;
  const existingVariant = (await readSlotField(params.slotId, 'current_variant')) as string | null;
  const retainedSource = options.nativeRetainedFrom
    ? getRun(options.nativeRetainedFrom.runId)
    : null;
  if (options.nativeRetainedFrom) {
    if (
      !currentRun ||
      !retainedSource ||
      retainedSource.transport !== 'native' ||
      retainedSource.nativeOwnerPrincipalId !== currentRun.nativeOwnerPrincipalId ||
      retainedSource.project !== currentRun.project ||
      retainedSource.slotId !== params.slotId ||
      (retainedSource.familyId !== currentRun.familyId &&
        !(
          repeatReviewResumePlan.kind === 'native-resume' &&
          repeatReviewResumePlan.binding.priorRunId === retainedSource.id &&
          repeatReviewResumePlan.binding.contextId === options.nativeRetainedFrom.contextId
        )) ||
      retainedSource.lane !== currentRun.lane ||
      retainedSource.variant !== currentRun.variant ||
      (existingRunId !== retainedSource.id && existingRunId !== currentRun.id) ||
      !retainedSource.agentContexts?.find(
        (context) => context.id === options.nativeRetainedFrom!.contextId,
      )?.nativeSession
    )
      throw new NativeWorkerOperationUncertainError(
        'handoff',
        'Retained source no longer owns the selected task family and slot.',
        undefined,
      );
    assertNativeRunOwner(retainedSource);
  }
  const identityPolicy = retainedSource
    ? { action: 'allow' as const }
    : evaluateSlotIdentityPolicy(
        {
          runId: existingRunId,
          ticket: existingTicket,
          flow: existingFlow,
          familyId: existingFamily,
          lane: existingLane,
          variant: existingVariant,
        },
        {
          runId: params.runId ?? null,
          ticket: taskId,
          flow: flowType || null,
          familyId: currentRun?.familyId ?? null,
          lane: currentRun?.lane ?? params.lane ?? null,
          variant: currentRun?.variant ?? params.variant ?? null,
          parentRunId: currentRun?.parentRunId ?? null,
        },
        params.mode,
      );
  if (identityPolicy.action !== 'allow') {
    if (identityPolicy.action === 'warn') {
      step(
        'warn',
        `Compatibility reuse on legacy slot identity (${existingRunId}/${existingFlow}/${existingTicket}/${existingFamily}/${existingLane}/${existingVariant})`,
      );
    } else if (identityPolicy.action === 'scrub') {
      if (options.nativeRetainedFrom)
        throw new NativeWorkerOperationUncertainError(
          'handoff',
          'Retained handoff cannot scrub conflicting slot identity.',
          undefined,
        );
      if (
        currentRun?.transport === 'native' &&
        currentRun.agentContexts?.some((context) =>
          nativeWorkerBindingIsHeld(context.nativeSession),
        )
      )
        throw new NativeWorkerOperationUncertainError(
          'handoff',
          'Reconcile the owned native worker before scrubbing slot identity.',
          undefined,
        );
      step(
        'clean',
        `Validation mode auto-scrub for stale slot identity (${existingRunId}/${existingFlow}/${existingTicket}/${existingFamily}/${existingLane}/${existingVariant})`,
      );
      const slotMod = await import('../slot.js');
      await retireNativeWorkersForSlot(params.slotId, params.runId);
      await slotMod.killAgentInSession(
        vars,
        existingRunner ?? undefined,
        primaryRoleForFlow(existingFlow),
      );
      await slotMod.killAllAgentWindows(vars);
      await resetSlot(params.slotId, true);
    } else {
      throw new Error(
        `Slot contamination detected on ${params.slotId}: current_run_id=${existingRunId}, flow=${existingFlow}, ticket=${existingTicket}, family=${existingFamily}, lane=${existingLane}, variant=${existingVariant}`,
      );
    }
  }

  // 1. Claim slot — CAS'd against a mid-flight release. Release marks the
  // slot busy/releasing before killing tmux and resets state unconditionally
  // at its end, so a claim accepted during that window would be killed and
  // then clobbered, leaving a zombie worker.
  options.assertCurrent?.();
  step('claim', 'Claiming slot...');
  const claim = await claimSlotStatusIf(
    params.slotId,
    (slot) => {
      options.assertCurrent?.();
      return (
        slotClaimBlockedByRelease(slot) === null &&
        slotClaimBlockedByHandoff(slot, params.runId ?? '') === null &&
        (transport !== 'native' ||
          slot.current_run_id === existingRunId ||
          slot.current_run_id === params.runId)
      );
    },
    buildSlotClaimStatus({
      runId: params.runId ?? null,
      taskId,
      flowSubdir,
      taskFolderId,
      flowType: flowType || null,
      mode: params.mode,
      runner,
      model,
      currentRun,
      fallbackLane: params.lane ?? null,
      fallbackVariant: params.variant ?? null,
    }),
  );
  if (!claim.claimed) {
    // Typed so failure handling knows this dispatch never owned the slot —
    // resetting it would clear the in-flight release's fence.
    throw Object.assign(
      new Error(
        `Slot ${params.slotId} is mid-release; claim refused — re-run slot selection for a fresh worker`,
      ),
      { code: SLOT_CLAIM_REFUSED_CODE },
    );
  }
  step('claim', 'Slot claimed, lifecycle=busy(dispatching)');

  // 2. Prepare slot. Each wait below is its own sub-step, so dispatch timing shows which one
  // a slow dispatch spent its time in instead of charging them all to `claim`.
  step('pressure', 'Waiting for host pressure admission...');
  await runPressureGate();
  step('retire', 'Retiring native workers left on the slot...');
  await retireNativeWorkersForSlot(params.slotId, params.runId, options.nativeRetainedFrom);
  if (!params.skipPrepare) {
    step('prepare', 'Preparing slot...');
    try {
      // pr-complete and update-branch leave integration to the worker. review-pr
      // checks out origin/<branch> unless mergeMain is explicitly requested on prepare.
      const mergeMain = false;
      await slotPrepare(
        {
          slotId: params.slotId,
          branch: branch || undefined,
          mergeMain,
          flowType: flowType || undefined,
          app: selectedApp || undefined,
          domain: currentRun?.domain,
          runId: params.runId,
        },
        emit,
      );
      step('prepare', 'Slot prepared');
    } catch (err) {
      // Rollback on prepare failure
      await updateSlotStatus(params.slotId, {
        lifecycle: 'ready',
        phase: null,
        task_id: null,
        task_file: null,
        dispatched_at: null,
      });
      throw new Error(`Prepare failed: ${(err as Error).message}`);
    }
  }
  if (params.runId) {
    step('baseline', 'Recording the dispatch baseline and checking inherited commit signatures...');
    const { captureWorktreeHeadSha } = await import('../../run-engine/diff-artifacts.js');
    const worktreeHeadAtDispatch = await captureWorktreeHeadSha(params.slotId);
    const dispatchRun = getRun(params.runId);
    assertPRReviewWorktreeHead(dispatchRun, worktreeHeadAtDispatch);
    // The engine prepares in a preceding step and skips only the duplicate here.
    // A retained checkout keeps its original before-evidence base.
    if (
      worktreeHeadAtDispatch &&
      (!options.preserveDispatchBaseline || !dispatchRun?.worktreeHeadAtDispatch) &&
      (!params.skipPrepare || options.preparationRan || !dispatchRun?.worktreeHeadAtDispatch)
    ) {
      const { assertInheritedPrCommitsSigned } =
        await import('../../run-completion/commit-signatures.js');
      await assertInheritedPrCommitsSigned(dispatchRun, vars, worktreeHeadAtDispatch);
      const { preWorkBaseSeed } = await import('../../run-completion/publication-artifacts.js');
      // Write-once, and only on a PROVEN first delivery: recorded before
      // evidence needs a base no later prepare can move out from under it, and
      // a run that already dispatched once cannot prove this head predates its
      // own work.
      const preWorkBaseSha = preWorkBaseSeed(dispatchRun, worktreeHeadAtDispatch);
      updateRunStore(params.runId, {
        worktreeHeadAtDispatch,
        ...(preWorkBaseSha ? { preWorkBaseSha } : {}),
      });
    }
  }
  if (selectedApp) {
    await updateSlotStatus(params.slotId, { app: selectedApp });
  }

  // Retained native reconciliation returned above. This boundary also covers
  // replay and skip-prepare fallbacks that launch a fresh worker. A scripted
  // command that manages its own runtime gets none booted for it.
  if (currentRun && !options.nativeRetainedFrom && scriptedCommand?.runtime !== 'self-managed') {
    step('runtime', 'Starting the run runtime...');
    await ensureRunRuntimeReady(
      params.slotId,
      currentRun.id,
      runPressureGate,
      options.assertCurrent,
    );
  }
  step('recipe-gate', 'Checking recipe readiness...');
  await runRecipeGate();

  // 3. Copy task to worker
  step('copy', 'Copying task files...');
  const workerTaskAbs = `${vars.remoteRepo}/${workerTaskDir}`;

  if (!currentRun && !existsSync(path.join(taskDir, 'artifacts/harness-provenance.json'))) {
    await initializeAuthoredTaskOnSlot(vars, {
      taskFile: taskFilePath,
      project: vars.projectName,
      flowType: normalizeFlowType(flowType),
      ticketOrPr: taskId,
      mode: params.mode,
    });
  }
  const retainedReceipt = `${workerTaskAbs}/artifacts/harness-provenance.json`;
  if (await slotFileExists(vars, retainedReceipt)) {
    await verifyHostedTaskOnSlot(vars, workerTaskAbs);
    step('copy', 'Retained task verified; task documents and evidence preserved');
  } else {
    if (
      existsSync(path.join(taskDir, 'artifacts/harness-provenance.json')) ||
      !currentRun?.metrics.runnerSessionId
    )
      throw new Error(
        'The node-owned retained task is missing or belongs to another allocation. Recover the original task or author a fresh task directory; never delete its receipt.',
      );
    if (usesNodeLink(vars.machine)) {
      const { createNodeLinkTaskStager } = await import('../../fleet/node-link-task-copy.js');
      const stager = await createNodeLinkTaskStager(
        { runId: currentRun.id, taskFile: taskFilePath },
        vars,
        taskDir,
        workerTaskAbs,
      );
      await stager.upload(taskFilePath, 'TASK.md', false);
    } else if (isLocal(vars.host, vars.machine)) {
      await mkdir(workerTaskAbs, { recursive: true });
      await copyFile(taskFilePath, path.join(workerTaskAbs, 'TASK.md'));
    } else {
      await execOnSlot(vars, `mkdir -p '${workerTaskAbs}'`);
      await execLocal(
        `scp -q ${SSH_CONNECT_SHELL_OPTIONS} '${taskFilePath}' '${vars.sshTarget}:${workerTaskAbs}/TASK.md'`,
      );
    }
    step('copy', `TASK.md copied to ${workerTaskDir}/TASK.md`);
    for (const sidecar of await copyPreparedTaskRootSidecars({
      taskDir,
      workerTaskAbs,
      slotId: vars.slotId,
      ...(currentRun ? { runId: currentRun.id } : {}),
      host: vars.host,
      machine: vars.machine,
      sshTarget: vars.sshTarget,
    })) {
      step('copy', `${sidecar} copied`);
    }

    // Copy assets/, inputs/, artifacts/ if they exist
    for (const subdir of await copyTaskDirSubdirectories({
      taskDir,
      workerTaskAbs,
      slotId: vars.slotId,
      ...(currentRun ? { runId: currentRun.id } : {}),
      host: vars.host,
      machine: vars.machine,
      sshTarget: vars.sshTarget,
    })) {
      step('copy', `${subdir}/ copied`);
    }
  }

  if (currentRun) {
    const tier =
      resolveDispatchSafetyTier({
        paramsTier: params.safetyTier,
        runTier: currentRun.safetyTier,
        projectDefaultRaw: projectJson.default_safety_tier,
      }) ?? runnerDefaultSafetyTier(runner);
    if (
      usesEvalTrialCapsule(currentRun.engineState?.evalExperiment?.blind) &&
      runnerAppliesOwnSandbox(runner, tier)
    )
      throw new Error(
        `Blind eval trials run the worker inside a macOS sandbox, and ${runner} applies its own sandbox in the ${tier} tier, which cannot nest. Choose a tier or runner without its own sandbox.`,
      );
    await auditBlindTrialTask(currentRun, workerTaskAbs, vars);
    await verifyBlindTrialForDispatch(
      currentRun,
      options.nativeRetainedFrom?.runId === currentRun.id,
    );
  }

  // We just wrote artifacts/recipe.json + artifacts/recipe-library/ into the
  // worker task dir. loadLiveRecipeContextForRun tries the worker-prefix path
  // first via shouldPreferLocalPortableArtifacts, so any UI panel that warmed
  // the cache before dispatch would serve the previous worker-side values for
  // 5s without this invalidation. Slot-scoped + per-run memo bust.
  invalidateArtifactTextCache(path.join(workerTaskAbs, 'artifacts'), vars.slotId);
  if (currentRun?.id) invalidateLiveRecipeContextMemo(currentRun.id);

  if (transport === 'native' && currentRun) {
    // Only a first launch retires residual terminal workers. A native retry keeps its input owner.
    if (
      !options.nativeRetainedFrom &&
      !currentRun.agentContexts?.some((context) => context.nativeSession)
    ) {
      const slotMod = await import('../slot.js');
      await runPressureGate();
      await slotMod.closeDevServerLogTailWindow(vars);
      await slotMod.killAgentInSession(
        vars,
        existingRunner ?? undefined,
        primaryRoleForFlow(existingFlow ?? currentRun.flowType),
      );
      await slotMod.killAllAgentWindows(vars);
    }
    const { restoreWorkerChecklistTargetFromSlot } =
      await import('../../tasks/checklist-target.js');
    await restoreWorkerChecklistTargetFromSlot(vars, workerTaskDir, {
      flowType: currentRun.flowType,
      mode: currentRun.mode,
    });
    return launchNative();
  }

  // 4. Clean pane (kill any existing agent). This is the first irreversible
  // effect of a fresh dispatch, so re-evaluate immediately before it. Later
  // path-specific gates still protect the actual resume/launch/prompt send.
  await runPressureGate();
  step('clean', 'Cleaning pane...');
  const slotMod = await import('../slot.js');
  const session = await resolveTmuxSession(vars.slotId, vars, { strict: true });
  const workerRole = primaryRoleForFlow(currentRun?.flowType ?? flowType);
  // workerTarget gets reassigned by ensureWorkerRoleTarget below; the
  // unbound-window placeholder here is only consulted by waitForRunnerProcessExit
  // when no role window exists, and we resolve it via firstWindowTarget so
  // base-index-1 hosts don't get pointed at a non-existent `${session}:0`.
  let workerTarget = '';
  let primaryTarget: AgentContextTarget = {
    session,
    window: null,
    pane: null,
    target: workerTarget,
  };
  let primaryWatchContext: AgentContext | null = null;
  const hasSession = await tmuxSessionExists(vars, session);
  if (hasSession) {
    await cleanupDeadPanesInSession(vars, session);
    // Starting a new dispatch must clear role windows left by the previous run,
    // including orchestration flows that do not map to a role-scoped worker.
    // Exclude this dispatch's own role so a sibling concurrent flow's window
    // (comparison lane, family follow-up) is not collateral damage when its
    // dispatch is racing this one through the same slot session.
    await slotMod.killAllAgentWindows(vars, session, { exclude: [workerRole] });
    const cleanupRunners = [
      ...new Set(
        [existingRunner, runner]
          .filter(
            (candidate): candidate is string =>
              typeof candidate === 'string' && candidate.trim().length > 0,
          )
          .map((candidate) => normalizeRunner(candidate)),
      ),
    ];
    for (const cleanupRunner of cleanupRunners) {
      await slotMod.killAgentInSession(vars, cleanupRunner, workerRole);
    }
    const stillHasSession = await tmuxSessionExists(vars, session);
    if (stillHasSession) {
      const existingRoleWindow = agentDispatchWindow(workerRole);
      const exitTarget = existingRoleWindow
        ? `${session}:${existingRoleWindow}`
        : await optionalFirstWindowTarget(vars, session);
      if (exitTarget && (await tmuxTargetHasPane(vars, exitTarget))) {
        await waitForRunnerProcessExit(vars, exitTarget, runner);
      }
    }
  }
  workerTarget = await ensureWorkerRoleTarget(vars, session, runner, workerRole);
  if (agentDispatchWindow(workerRole)) {
    // Role windows can contain a different runner than the new dispatch when a
    // slot is reused across runners. Killing only the requested runner can
    // leave the stale foreground process in control; the launch prelude's C-c
    // then interrupts that stale process and can leave the pane dead before
    // the new runner line is typed. Always start role-scoped worker dispatches
    // from a freshly respawned shell after cleanup.
    await respawnRoleWindowForDispatch(vars, workerTarget);
  }
  // Admission failures must leave an existing worker's signal available for recovery.
  // This cold dispatch has now replaced its pane, so the previous attempt can be cleared.
  options.assertCurrent?.();
  await clearWorkerSignalsForDispatch(vars, workerTaskAbs);
  primaryTarget = {
    session,
    window: agentDispatchWindow(workerRole),
    pane: null,
    target: workerTarget,
  };
  const launchedEffort: string | null =
    repeatReviewResumePlan.kind === 'resume' &&
    runnerDefersOmittedEffort(runner) &&
    (effort ?? null) === null
      ? (repeatReviewResumePlan.binding.effort ?? null)
      : effort || null;
  if (params.runId && currentRun) {
    // Reconciliation keeps a saved session over the one it observes, and reopen falls back to the
    // metrics: an interrupted attempt must not leave either pointing at the previous session.
    const { metrics } = getRun(params.runId) ?? currentRun;
    updateRunStore(params.runId, {
      metrics: { ...metrics, runnerSessionId: undefined, runnerSessionPath: undefined },
    });
    await upsertAgentContext(params.runId, workerRole, {
      reviewId: primaryReviewId,
      status: 'launching',
      // A cold dispatch starts a new task attempt; the previous binding must
      // not survive until a fast worker's terminal signal is first observed.
      signalAttemptId: undefined,
      attemptStartedAt: new Date().toISOString(),
      promptDeliveryStartedAt: undefined,
      ...clearedRunnerSessionContextPatch(),
      taskFile: `${workerTaskDir}/TASK.md`,
      signalFile: `${workerTaskDir}/SIGNAL.json`,
      runner,
      model,
      effort: launchedEffort,
      modelQuestions: effectiveModelQuestionsForRun(currentRun),
      target: primaryTarget,
    });
  }
  step('clean', 'Pane ready');

  // 5. Launch agent
  step('launch', 'Launching agent...');
  const workerTaskFile = `${workerTaskDir}/TASK.md`;
  const taskPrompt = await workerDispatchPrompt(
    vars,
    runner,
    { taskFile: workerTaskFile, taskDir: workerTaskDir },
    { materialize: true },
  );
  const sessionFilesBefore = await listRunnerSessionFiles(vars, runner);
  const safetyTier = resolveDispatchSafetyTier({
    paramsTier: params.safetyTier,
    runTier: currentRun?.safetyTier,
    projectDefaultRaw: projectJson.default_safety_tier,
  });
  // Account bind via RunnerStatusProvider (supportsAccountBinding) — multi-node safe labels.
  const accountBind = await resolveRunnerAccountForDispatch({
    vars,
    runnerId: runner,
    slotId: params.slotId,
    forcedLabel: params.providerAccountLabel ?? null,
  });
  if (accountBind) {
    console.log(
      `[dispatch] provider account slot=${params.slotId} machine=${vars.machine} runner=${runner} label=${accountBind.bind.accountLabel}`,
    );
  }

  const blindTrialBoundary = blindTrialWorkerBoundary(currentRun);
  let agentLaunch = buildLaunchCommand(vars, runner, model, taskPrompt, {
    taskFile: `${workerTaskDir}/TASK.md`,
    taskDir: workerTaskDir,
    scripted,
    scriptedCommand,
    supportDir: nodeSupport?.supportDir,
    claudeUsesDispatchCmd: true,
    effort,
    safetyTier,
    runtimeDir: projectVars?.runtimeDir,
    // Label only — installer expands credential path on the slot host.
    codexAccountLabel: accountBind?.bind.launchAccountLabel ?? null,
    blindTrialBoundary,
    modelQuestions: modelQuestionsForRun(currentRun),
    harnessProfileId: explicitPiHarnessProfileForRun(currentRun, runner),
  });

  agentLaunch = wrapWorkerShellCommand(agentLaunch, {
    projectJson,
    vars,
    projectVars,
    runDomain: currentRun?.domain,
    taskLibraries: pinnedTaskLibraries(taskDir),
  });

  let sessionMeta: Awaited<ReturnType<typeof captureRunnerSessionMetadata>> = {
    runnerSessionPath: null,
    runnerSessionId: null,
  };
  let runnerProcessStarted = false;
  let resumedReviewSession = false;
  // Restart recovery reads this to tell a worker that may hold its task from one that cannot, so
  // it reaches disk before the launch or keys that hand the task over.
  let promptDeliveryMarked = false;
  const persistPromptDeliveryMarker = async (promptDeliveryStartedAt: string | undefined) => {
    await upsertAgentContext(params.runId!, workerRole, {
      promptDeliveryStartedAt,
      effort: launchedEffort,
    });
    const { persistRunNow } = await import('../../runs/store.js');
    await persistRunNow(getRun(params.runId!)!, 'dispatch prompt delivery');
    promptDeliveryMarked = promptDeliveryStartedAt !== undefined;
  };
  const markPromptDeliveryStarted = async () => {
    if (params.runId && currentRun && !promptDeliveryMarked)
      await persistPromptDeliveryMarker(new Date().toISOString());
  };
  const clearPromptDeliveryStarted = async () => {
    if (promptDeliveryMarked) await persistPromptDeliveryMarker(undefined);
  };
  // Recovery adopts a worker on this record. Failing to write it must not stop that worker.
  const markPromptDeliveryVerified = async () => {
    if (!params.runId || !currentRun) return;
    try {
      const { persistRunNow, updateRunStep } = await import('../../runs/store.js');
      const dispatchStep = getRun(params.runId)?.steps.find((entry) => entry.name === 'dispatch');
      if (!dispatchStep) return;
      await persistRunNow(
        updateRunStep(params.runId, dispatchStep.name, {
          outputs: { ...dispatchStep.outputs, promptDeliveryVerifiedAt: new Date().toISOString() },
        }),
        'dispatch prompt verified',
      );
    } catch (err) {
      console.warn(
        `[dispatch] could not record verified delivery for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    }
  };
  const launchCarriesPrompt = !runnerNeedsPostLaunchPrompt(runner);

  const launchAckSinceMs = getRunnerDefinition(runner).requiresInitialPromptAck
    ? await readSlotClockMs(vars)
    : undefined;
  try {
    const roleWindowName = agentDispatchWindow(workerRole);
    const usesRoleWindow = Boolean(roleWindowName);
    const settleFreshRoleWindow = async () => {
      if (!usesRoleWindow) return;
      const settleMs =
        getRunnerDefinition(runner).roleWindowStartupSettleMs ?? ROLE_WINDOW_STARTUP_SETTLE_MS;
      if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
    };
    if (repeatReviewResumePlan.kind === 'resume') {
      await runPressureGate();
      const binding = repeatReviewResumePlan.binding;
      step(
        'launch',
        `Resuming reviewer session ${binding.runnerSessionId} from run ${binding.priorRunId.slice(0, 8)}...`,
      );
      options.onLaunchAttempt?.();
      const resumeEffort =
        runnerDefersOmittedEffort(runner) && (effort ?? null) === null
          ? (repeatReviewResumePlan.binding.effort ?? null)
          : (effort ?? null);
      const attempt = await attemptRepeatReviewResume(repeatReviewResumePlan, runner, {
        vars,
        target: workerTarget,
        model,
        prompt: taskPrompt,
        effort: resumeEffort,
        safetyTier,
        modelQuestions: modelQuestionsForRun(currentRun),
        harnessProfileId: explicitPiHarnessProfileForRun(currentRun, runner),
        runtimeDir: projectVars?.runtimeDir,
        taskDir: workerTaskDir,
        launchAckSignalPath: `${workerTaskDir}/SIGNAL.json`,
        acceptExistingLaunchAck: false,
        onPromptMutationStart: markPromptDeliveryStarted,
        onPromptMutationConfirmedUntouched: clearPromptDeliveryStarted,
        sendLogPrefix: '[repeat-review-resume]',
      });
      if (attempt.kind === 'resumed') {
        resumedReviewSession = true;
        runnerProcessStarted = true;
        sessionMeta = {
          runnerSessionId: binding.runnerSessionId,
          runnerSessionPath: binding.runnerSessionPath,
        };
        recordReviewSession({
          mode: 'warm',
          reviewId: primaryReviewId,
          continuity: 'resumed',
          priorRunId: binding.priorRunId,
          priorSessionId: binding.runnerSessionId,
          sessionId: binding.runnerSessionId,
          effort: resumeEffort,
        });
      } else if (attempt.kind === 'refused') {
        throw new Error(
          `WARM review unavailable: ${attempt.reason}. Wait for the retained session or choose COLD.`,
        );
      } else if (attempt.kind === 'hold') {
        // The adapter mutated the pane before acknowledgement timed out. Never
        // launch a duplicate or terminalize/release a run whose reviewer may be
        // executing. Keep ownership, expose the uncertainty, and let monitor
        // resolve the authoritative task signal.
        resumedReviewSession = true;
        runnerProcessStarted = true;
        sessionMeta = {
          runnerSessionId: binding.runnerSessionId,
          runnerSessionPath: binding.runnerSessionPath,
        };
        recordReviewSession({
          mode: 'warm',
          reviewId: primaryReviewId,
          continuity: 'resume-unconfirmed',
          priorRunId: binding.priorRunId,
          priorSessionId: binding.runnerSessionId,
          sessionId: binding.runnerSessionId,
          effort: resumeEffort,
        });
        step('warn', attempt.reason);
      }
    }
    if (!resumedReviewSession && usesRoleWindow) {
      workerTarget = await ensureWorkerRoleTarget(vars, session, runner, workerRole);
      // Runs after the launch script is published, immediately before respawn.
      const beforeRoleRespawn = async () => {
        await runPressureGate();
        if (launchCarriesPrompt) await markPromptDeliveryStarted();
        options.onLaunchAttempt?.();
      };
      await respawnRoleWindowWithCommand(
        vars,
        workerTarget,
        agentLaunch,
        beforeRoleRespawn,
        blindTrialBoundary ? blindLaunchEnvironment(vars, runner, model) : undefined,
      );
      await settleFreshRoleWindow();
    } else if (!resumedReviewSession) {
      // Some shell init paths (e.g. anaconda's `(base)` prompt activation) query
      // the terminal for DA1/DA2 attributes during prompt setup. The terminal's
      // response (`\033[?1;2c`, `\033[>0;276;0c`) lands on stdin AFTER the
      // prompt is drawn, so zsh interprets it as typed input. If our send-keys
      // appends the launch line to the same prompt buffer, the result is a
      // single zsh command line of `1;2c0;276;0cexport DISABLE_OMC=1 …` that
      // fails before codex/claude ever runs — and the monitor then misreads
      // "no agent process" as "completed" because the worker never started.
      //
      // Double-flush sequence: a single clear-then-wait would leave a race
      // where DA responses landing during the wait re-poison the prompt buffer
      // before the launch line types. Pre-clear discards anything the shell
      // already absorbed, the wait lets in-flight responses arrive, and the
      // post-clear sweeps the late arrivals before any user-visible keystrokes.
      // C-c covers heredoc/quote parsing on garbage; C-u clears the prompt line.
      // Every send is covered by fenced lost-session recovery: a parent run's
      // slot release can race this chained dispatch and kill the session
      // mid-sequence, but recreation is only legitimate while this dispatch
      // still owns the slot — a cancel/recycle marks the run terminal BEFORE
      // killing tmux, and resurrecting the session then would revive a worker
      // on a deliberately torn-down slot.
      const launchCommand = await writeTmuxLaunchScript(vars, workerTarget, agentLaunch);
      if (launchCarriesPrompt) await markPromptDeliveryStarted();
      await runPressureGate();
      options.onLaunchAttempt?.();
      const launched = await runLaunchPreludeAndSend({
        runner,
        target: workerTarget,
        session,
        launchCommand,
        waits: {
          daWaitMs: LAUNCH_PRELUDE_DA_WAIT_MS,
          settleMs: LAUNCH_PRELUDE_SETTLE_MS,
          recreateSettleMs: ROLE_WINDOW_STARTUP_SETTLE_MS,
        },
        exec: (tmuxCommand: string) => execOnSlot(vars, tmuxShellSnippet(tmuxCommand)),
        assertOwnership: async () => {
          // Fresh reads: release marks the slot busy/releasing BEFORE killing
          // tmux, so a teardown-caused session death is visible here.
          const latest = currentRun ? getRun(currentRun.id) : null;
          const [slotLifecycle, slotPhase] = await Promise.all([
            readSlotField(params.slotId, 'lifecycle'),
            readSlotField(params.slotId, 'phase'),
          ]);
          const violation = recreationOwnershipViolation({
            run: latest ? { id: latest.id, status: latest.status, slotId: latest.slotId } : null,
            hasRunContext: Boolean(currentRun),
            slotId: params.slotId,
            slotLifecycle: typeof slotLifecycle === 'string' ? slotLifecycle : null,
            slotPhase: typeof slotPhase === 'string' ? slotPhase : null,
          });
          if (violation) {
            throw new Error(`Not recreating session ${session}: ${violation}`);
          }
        },
        reensureTarget: () => ensureWorkerRoleTarget(vars, session, runner, workerRole),
      });
      workerTarget = launched.target;
    }
    // tmux send-keys returning exit 0 only proves the keystrokes were typed,
    // NOT that the receiving shell parsed them as the launch command. If shell
    // init garbage prefixed the line (DA escape responses, etc.), the shell
    // splits it into a series of "command not found" lines and no runner
    // process ever spawns. Without an explicit start-check here, run-monitor
    // sees "no agent process" downstream and reports the run as 'done'
    // instead of 'failed' — the false-success path that left review-pr runs
    // sitting at human-gate waiting for artifacts that were never produced.
    await assertRunnerProcessStarted(vars, workerTarget, runner);
    runnerProcessStarted = true;
    if (!resumedReviewSession && runnerResolvesPreTaskLaunchBlockers(runner)) {
      await resolveRunnerLaunchBlockers(vars, workerTarget, runner, 60_000, {
        providerAccountLabel: accountBind?.bind.accountLabel ?? null,
        runtimeDir: projectVars?.runtimeDir,
      });
      // Cursor receives the task prompt on argv, so resolving a launch blocker
      // is the last gate before monitor starts; verify the runner survived it.
      await assertRunnerProcessStarted(vars, workerTarget, runner, 5_000);
    }
    step('launch', `${runner} launched in tmux target ${workerTarget}`);
    primaryTarget = await captureAgentPaneTarget(vars, session, workerTarget);
    const workerPaneId = await resolveTmuxPaneId(vars, primaryTarget.target ?? workerTarget);
    const sessionCaptureOptions = {
      sinceMs: currentRun ? (dispatchStartedAtMs(currentRun) ?? Date.now()) : Date.now(),
      paneId: workerPaneId,
      slotId: vars.slotId,
    };
    let promptSessionCaptureOptions = {};
    if (!resumedReviewSession) {
      sessionMeta = await captureRunnerSessionMetadata(
        vars,
        runner,
        sessionFilesBefore,
        sessionCaptureOptions,
      );
    }

    // For Claude runner: wait for prompt readiness then send task.
    //
    // Two defects in the previous implementation caused silent prompt loss after
    // Claude Code upgraded from 2.1.77 → 2.1.90:
    //   1. The readiness check short-circuited on first sight of `❯` or `⏵⏵`,
    //      but Claude renders those markers on its welcome-screen chrome BEFORE
    //      the JS input handler is wired up. Keys sent at that moment go nowhere.
    //   2. `tmux send-keys` returns 0 whenever the target session exists; it
    //      does NOT confirm the attached process consumed the characters. The
    //      old code trusted that exit code and marked `task: ok`, leaving the
    //      run to enter `monitor` with an idle worker.
    //
    // Fix: wait for N consecutive identical pane captures (stability), then
    // verify after every send by re-capturing the pane and asserting it changed
    // AND now contains a unique marker from our prompt (`TASK.md`). Retry up to
    // 3 times before failing the step loudly so the run stops instead of hanging
    // in monitor.
    if (!resumedReviewSession && runnerNeedsPostLaunchPrompt(runner)) {
      step('task', 'Waiting for agent ready...');
      const handoffAckSinceMs = Date.now();
      const promptAcceptanceBaselineMs = await captureRunnerPromptAcceptanceBaseline(
        vars,
        workerTarget,
        runner,
        handoffAckSinceMs,
      );
      await runPressureGate();
      await withRunnerPromptMutationBoundary(
        markPromptDeliveryStarted,
        () =>
          sendRunnerPostLaunchPrompt(
            vars,
            workerTarget,
            runner,
            taskPrompt,
            'TASK.md',
            'dispatch',
            {
              readyTimeoutMs: RUNNER_LAUNCH_READY_TIMEOUT_MS,
              blockerSnapshotPath: `${workerTaskDir}/artifacts/runner-blockers/dispatch-launch.txt`,
              signalPath: `${workerTaskDir}/SIGNAL.json`,
              launchAckSignalPath: `${workerTaskDir}/SIGNAL.json`,
              requirePromptDigest: true,
              handoffAckSinceMs,
              promptAcceptanceBaselineMs,
              softAcceptOnHandoffAck: true,
              providerAccountLabel: accountBind?.bind.accountLabel ?? null,
              runtimeDir: projectVars?.runtimeDir,
            },
          ),
        clearPromptDeliveryStarted,
      );
      promptSessionCaptureOptions = {
        promptText: taskPrompt,
        promptAcceptedSinceMs: promptAcceptanceBaselineMs,
      };
      step('task', 'Task prompt delivered and verified');
    }
    if (!resumedReviewSession && launchAckSinceMs !== undefined) {
      if (!workerPaneId)
        throw new Error('Runner launch pane unavailable for prompt acknowledgement');
      await waitForRunnerLaunchAck(vars, workerTarget, taskPrompt, launchAckSinceMs, {
        paneId: workerPaneId,
        isAlive: () => isRunnerAliveInAnyPane(vars, workerTarget, runner),
        timeoutMs: RUNNER_LAUNCH_READY_TIMEOUT_MS,
      });
    }
    await markPromptDeliveryVerified();
    if (!resumedReviewSession) {
      sessionMeta = await recaptureRunnerSessionMetadataIfMissing(
        vars,
        runner,
        sessionFilesBefore,
        sessionMeta,
        { ...sessionCaptureOptions, ...promptSessionCaptureOptions },
      );
    }
    if (currentRun?.repeatReviewContext) {
      if (!resumedReviewSession && repeatReviewMode === 'warm') {
        throw new Error('WARM review unavailable: retained session was not resumed');
      } else if (!resumedReviewSession) {
        recordReviewSession({
          mode: 'cold',
          reviewId: primaryReviewId,
          continuity: 'fresh',
          ...(sessionMeta.runnerSessionId ? { sessionId: sessionMeta.runnerSessionId } : {}),
        });
      }
    }
  } catch (err) {
    const promptDeliveryUncertain = err instanceof PromptDeliveryUncertainError;
    if (params.runId && currentRun) {
      await markAgentContextStatus(
        params.runId,
        workerRole,
        promptDeliveryUncertain ? 'waiting' : 'failed',
        {
          lastSignalAt: new Date().toISOString(),
          target: primaryTarget,
        },
      );
    }
    if (runnerProcessStarted && !promptDeliveryUncertain) {
      try {
        step('cleanup', `Stopping launched ${runner} after dispatch failure...`);
        await cleanupLaunchedWorkerAfterDispatchFailure(vars, workerTarget, runner, workerRole);
        step('cleanup', `Stopped launched ${runner} after dispatch failure`);
      } catch (cleanupErr) {
        throw new Error(
          `${(err as Error).message}\n\nDispatch cleanup also failed after ${runner} launched in ${workerTarget}: ${(cleanupErr as Error).message}`,
          { cause: err },
        );
      }
    } else if (runnerProcessStarted) {
      step(
        'cleanup',
        `Preserving launched ${runner}: prompt submission occurred but acknowledgement is uncertain`,
      );
    }
    throw err;
  }

  // 6. Update status + start TASK.md watching
  await markSlotBusy(params.slotId, 'working', 'working');
  if (params.runId) {
    const latestRun = getRun(params.runId);
    if (latestRun) {
      // Stamp the account that actually reached launch (label only — never email/path).
      if (
        (sessionMeta.runnerSessionId && sessionMeta.runnerSessionPath) ||
        accountBind?.bind.accountLabel
      ) {
        updateRunStore(params.runId, {
          metrics: {
            ...latestRun.metrics,
            ...(sessionMeta.runnerSessionId && sessionMeta.runnerSessionPath
              ? {
                  runnerSessionId: sessionMeta.runnerSessionId,
                  runnerSessionPath: sessionMeta.runnerSessionPath,
                }
              : {}),
            ...(accountBind?.bind.accountLabel
              ? { providerAccountLabel: accountBind.bind.accountLabel }
              : {}),
          },
        });
      }
      primaryWatchContext = await upsertAgentContext(params.runId, workerRole, {
        reviewId: primaryReviewId,
        status: 'working',
        taskFile: `${workerTaskDir}/TASK.md`,
        signalFile: `${workerTaskDir}/SIGNAL.json`,
        runner,
        model,
        effort: launchedEffort,
        target: primaryTarget,
        ...(runnerSessionContextPatch(sessionMeta, 'dispatch launch') ??
          clearedRunnerSessionContextPatch()),
      });
    }
  }
  if (primaryWatchContext) {
    await watchContext(params.slotId, primaryWatchContext);
  } else {
    await watchSlot(params.slotId);
  }

  emit('dispatch.done', {
    slotId: params.slotId,
    taskId,
    runner,
    model,
    ...(reviewSessionContinuity ? { reviewSessionContinuity } : {}),
  });
  return {
    dispatched: true,
    ...(resumedReviewSession ? {} : { launchCommand: agentLaunch }),
  };
}

export interface DispatchRunnerModelEffortInput {
  paramsRunner?: string | null;
  paramsModel?: string | null;
  paramsEffort?: string | null;
  taskContent?: string;
  defaultFlowKey?: string | null;
  projectJson: RawProjectJson;
  currentRunEffort?: string | null;
  hasNativeProfile?: boolean;
  machine?: string;
  transport?: 'tmux' | 'native';
}

export interface ResolvedDispatchRunnerModelEffort {
  runner: string;
  model: string;
  effort?: string;
}

/**
 * Resolve runner, model, and effort for a dispatch while keeping `project.json`
 * `defaults.<flow>.model` and `defaults.<flow>.effort` scoped to the matching
 * default runner (and supported model). Explicit effort overrides from dispatch
 * params, task headers, or the run record are always preserved so unsupported
 * explicit efforts remain rejected at launch.
 */
export function resolveDispatchRunnerModelEffort(
  input: DispatchRunnerModelEffortInput,
): ResolvedDispatchRunnerModelEffort {
  const taskContent = input.taskContent ?? '';
  const defaultFlowKey = input.defaultFlowKey || '';
  const defaultFlowRunner = defaultFlowKey
    ? getProjectField(input.projectJson, `defaults.${defaultFlowKey}.runner`)
    : '';
  const explicitRunner =
    input.paramsRunner?.trim() || extractField(taskContent, /^\*\*Runner:\*\*\s*`?([^`\n]+)/m);
  const requestedRunner = explicitRunner || defaultFlowRunner || 'claude';
  assertSupportedRunnerSpelling(requestedRunner);
  const runner = normalizeRunner(requestedRunner);

  const effectiveDefaultFlowRunner = normalizeRunner(defaultFlowRunner || 'claude');
  const runnerMatchesProjectDefault = runner === effectiveDefaultFlowRunner;

  const defaultFlowModel =
    defaultFlowKey && runnerMatchesProjectDefault
      ? getProjectField(input.projectJson, `defaults.${defaultFlowKey}.model`)
      : '';
  const explicitModel =
    input.paramsModel?.trim() || extractField(taskContent, /^\*\*Model:\*\*\s*`?([^`\n]+)/m);
  const rawModel = explicitModel || defaultFlowModel || runnerDefaultModel(runner);
  const resolvedStrictModel = resolveStrictAccountDispatchModel(runner, rawModel, {
    hasNativeProfile: Boolean(input.hasNativeProfile),
    machine: input.machine,
  });
  const model =
    resolvedStrictModel ||
    (runnerRequiresAccountResolvedModel(runner) ? 'unknown' : DEFAULT_CLAUDE_MODEL);

  const explicitEffort =
    input.paramsEffort?.trim() ||
    extractField(taskContent, /^\*\*Effort:\*\*\s*`?([^`\n]+)/m) ||
    input.currentRunEffort?.trim() ||
    undefined;
  const rawDefaultFlowEffort =
    defaultFlowKey && runnerMatchesProjectDefault
      ? getProjectField(input.projectJson, `defaults.${defaultFlowKey}.effort`)
      : '';
  const transport = input.transport ?? 'tmux';
  const resolvedInheritedEffort = rawDefaultFlowEffort
    ? resolveRunnerEffort(runner, rawDefaultFlowEffort, model, input.machine, transport)
    : undefined;
  const piNonReasoning =
    runner === 'pi' &&
    model !== 'unknown' &&
    nodeModelCatalogs.modelReasoning('pi', resolvePiModel(model), input.machine, transport) ===
      false;
  const inheritedDefaultEffort =
    rawDefaultFlowEffort && runnerSupportsEffort(runner, model, resolvedInheritedEffort)
      ? piNonReasoning && resolvedInheritedEffort && resolvedInheritedEffort.toLowerCase() !== 'off'
        ? 'off'
        : rawDefaultFlowEffort
      : undefined;

  return {
    runner,
    model,
    effort: explicitEffort ?? inheritedDefaultEffort,
  };
}

function extractField(content: string, pattern: RegExp): string {
  const match = content.match(pattern);
  return match?.[1]?.trim() || '';
}
