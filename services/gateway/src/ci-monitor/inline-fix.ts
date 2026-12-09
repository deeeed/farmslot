import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildBranchUpdateGuardCommand,
  buildBranchUpdateInstructions,
  type CIFixScope,
  parseCIFixScope,
} from '@farmslot/agent-runtime';
import {
  type AgentContext,
  type BotComment,
  type CIWatchFixProgress,
  DEFAULT_BRANCH,
  primaryRoleForFlow,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';
import { projectSourceContext } from '@farmslot/slot-config';

import {
  markAgentContextStatus,
  resolveAgentTarget,
  selectAgentContext,
  upsertAgentContext,
} from '../agents/contexts.js';
import { resolveNativeContext } from '../agents/native-context.js';
import {
  farmslotRoot,
  loadProjectVars,
  loadSlotVars,
  resolveProjectRuntimeDir,
  resolveProjectTaskDirName,
} from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { gitPushTimeoutMs } from '../core/git-push-budget.js';
import {
  assertNoUnknownPlaceholders,
  expandSourceBindings,
  knownTemplatePlaceholders,
} from '../core/hooks.js';
import { resolveExactTmuxWindowPane, shellQuote, tmuxShellSnippet } from '../core/tmux.js';
import { projectWorkerTemplatePath } from '../core/worker-templates.js';
import { github } from '../integrations/github-client.js';
import { writeTextFileOnSlot } from '../methods/dispatch/slot-file-write.js';
import { retryDeferredFixDelivery } from '../review/orchestrator.js';
import {
  ensureTmuxTargetReadyForRelaunch,
  rediscoverAcceptingWorkerPane,
} from '../review/worker-lifecycle.js';
import {
  abandonBranchMaintenance,
  completeBranchMaintenance,
  pendingBranchMaintenance,
  prepareBranchMaintenance,
  runtimeOperation,
} from '../run-engine/branch-maintenance.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';
import { explicitPiHarnessProfileForRun, modelQuestionsForRun } from '../runners/launch-command.js';
import { runnerActivityIsBusy } from '../runners/observability-files.js';
import { isObservabilityReadingAuthoritative } from '../runners/observability-send-decision.js';
import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import {
  type LaunchAckSignalSnapshot,
  readLaunchAckSignalSnapshot,
} from '../runners/prompt-delivery-evidence.js';
import {
  getRunnerDefinition,
  normalizeRunner,
  readRunnerActivityFromObservability,
  readRunnerTurnState,
  resolvePrimaryWorkerTarget,
  runnerProcessPatternSource,
  runnerRetainedSessionHandoff,
  type RunnerSendRecoveryContext,
} from '../runners/registry.js';
import {
  isRunnerAliveUnderPane,
  resolveRunRetainedSessionBinding,
} from '../runners/session-process.js';
import { deliverPromptToLiveRunner } from '../runners/session-reactivation.js';
import {
  clearedRunnerSessionContextPatch,
  runnerSessionContextPatch,
} from '../runners/session-record.js';
import { resolveWorkerDispatchPrompt } from '../runners/worker-prompt.js';
import { getRun, updateRun, updateRunStep } from '../runs/store.js';
import { agentRuntimeScriptForSlot, renderRoleTemplate } from '../tasks/agent-runtime-script.js';
import {
  CI_FIX_CHECKLIST,
  CI_FIX_CHECKLIST_TARGET,
  restoreWorkerChecklistTargetFromSlot,
  slotTaskRelPath,
  syncChecklistTargetForRole,
  taskDirRelPath,
} from '../tasks/checklist-target.js';
import { unwatchContext, watchContext } from '../tasks/watcher.js';
import { isNoCodeTerminalDisposition, normalizeWorkerSignal } from '../tasks/worker-signals.js';
import { validateTerminalSignalArtifacts } from '../tasks/worker-terminal-contract.js';

import {
  ciHoldSince,
  clearInlineFixState,
  type InlineCIFix,
  isInlineFixRedundant,
  mergeCIWatchOutputPatch,
  mutateDedup,
  parseCIFixProgress,
  readDedup,
  triggerForInlineFix,
} from './state.js';
import { recordCiFixRunnerSession, relaunchTmuxWorkerSession } from './tmux-worker-session.js';
export { recordCiFixRunnerSession } from './tmux-worker-session.js';

const MAX_INLINE_CI_FIX_ATTEMPTS = 2;
const MAX_INLINE_CI_FIX_TOTAL = 6;
/**
 * Whether the inline-fix worker is still busy on its task. With a turn token the
 * exact runner turn is the proof; a delivery recovered after a gateway restart
 * has none, and then the runner hook's activity reading stands in, because the
 * alternative (declaring the turn inactive) abandons a worker mid-tool and lets
 * a chained follow-up tear it down.
 */
export function inlineFixRunnerStillBusy(
  hasTurnToken: boolean,
  turnState: { value: string; confidence: string } | null | undefined,
  activity: ObservabilityReading<RunnerActivity> | null | undefined,
): boolean {
  if (hasTurnToken) return turnState?.value === 'active' && turnState.confidence === 'high';
  return (
    isObservabilityReadingAuthoritative(activity) &&
    activity.value !== 'unknown' &&
    runnerActivityIsBusy(activity.value)
  );
}

const INLINE_FIX_TIMEOUT_MS = 10 * 60_000;
const INLINE_FIX_HARD_TIMEOUT_MS = 60 * 60_000;
const INLINE_FIX_FALLBACK_POLL_MS = 30_000;

export interface InlineFixProgress {
  lastProgressAt: number;
  toolProgressAt?: number | null;
  stalled: boolean;
}

export function advanceInlineFixProgress(
  previous: InlineFixProgress,
  turnState: ObservabilityReading<RunnerSessionDeliveryState> | null,
  now: number,
): InlineFixProgress {
  const toolProgressAt =
    turnState?.lastToolProgressAt !== undefined
      ? turnState.lastToolProgressAt
      : previous.toolProgressAt;
  const advanced =
    typeof toolProgressAt === 'number' &&
    (previous.toolProgressAt == null || toolProgressAt > previous.toolProgressAt);
  const lastProgressAt = advanced ? now : previous.lastProgressAt;
  return {
    toolProgressAt,
    lastProgressAt,
    stalled:
      inlineFixRunnerStillBusy(true, turnState, null) &&
      toolProgressAt !== undefined &&
      now - lastProgressAt >= INLINE_FIX_TIMEOUT_MS,
  };
}

export function resolveCiFixRetainedSession(run: Run | undefined) {
  if (!run) return { binding: null, reason: null };
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  return resolveRunRetainedSessionBinding(run, primaryContext);
}

export function resolveCiFixReplacementOwner(
  run: Run | undefined,
  target: string,
): AgentContext | null {
  if (!run) return null;
  const candidates = (run.agentContexts ?? []).filter((context) => {
    const stored = context.target;
    if (!stored || !context.signalFile) return false;
    return (
      stored.target === target ||
      stored.pane === target ||
      (stored.session && stored.window && `${stored.session}:${stored.window}` === target)
    );
  });
  const primaryRole = primaryRoleForFlow(run.flowType);
  const followups = candidates
    .filter(
      (context) =>
        context.role !== 'ci-fix' && context.role !== primaryRole && context.role !== 'primary',
    )
    .sort((left, right) => Date.parse(right.updatedAt ?? '') - Date.parse(left.updatedAt ?? ''));
  const activeFollowups = followups.filter(
    (context) => context.status === 'working' || context.status === 'launching',
  );
  if (activeFollowups.length > 1) return null;
  return (
    activeFollowups[0] ??
    followups[0] ??
    candidates.find((context) => context.role === primaryRole) ??
    null
  );
}

export function resolveRecoverableCiFixContext(run: Run | undefined): AgentContext | null {
  if (run?.transport === 'native') {
    return (
      run.agentContexts?.find(
        (context) =>
          context.role === 'ci-fix' &&
          (context.status === 'working' || context.status === 'launching') &&
          Boolean(
            context.nativeSessionOwner &&
            context.nativeCommandId &&
            context.nativeCommandText &&
            context.deliveryBaselineRef &&
            context.taskFile &&
            context.signalFile,
          ) &&
          resolveNativeContext(run, context) !== null,
      ) ?? null
    );
  }
  return (
    run?.agentContexts?.find((context) => {
      const handoff = runnerRetainedSessionHandoff(context.runner);
      const preSend = context.status === 'launching' && !context.promptDeliveryStartedAt;
      const recoverableStatus =
        context.status === 'working' ||
        (handoff === 'argv-relaunch' && context.status === 'launching') ||
        preSend;
      return (
        context.role === 'ci-fix' &&
        handoff !== 'unsupported' &&
        recoverableStatus &&
        (preSend || !!context.promptDeliveryStartedAt) &&
        !!context.deliveryBaselineRef &&
        !!context.deliveryBaselinePanePid &&
        !!context.taskFile &&
        !!context.signalFile &&
        !!context.target?.target
      );
    }) ?? null
  );
}

export function recoveredCiFixHasDeliveryProof(
  context: AgentContext | null,
  handoff: ReturnType<typeof runnerRetainedSessionHandoff>,
  currentPanePid: string | null,
): boolean {
  return Boolean(
    context &&
    handoff === 'argv-relaunch' &&
    context.promptDeliveryStartedAt &&
    currentPanePid &&
    currentPanePid !== context.deliveryBaselinePanePid,
  );
}

export function ciFixAttemptPrompt(
  prompt: string,
  runId: string,
  attempt: number,
  headSha: string,
): string {
  return `CI fix attempt ${attempt} for run ${runId} at ${headSha}. ${prompt.replace(/\s*\r?\n\s*/g, ' ')}`;
}

export function ciFixPromptForRecovery(
  prompt: string,
  recoveredContext: Pick<AgentContext, 'ciFixPrompt' | 'promptDeliveryStartedAt'> | null,
  runId: string,
  attempt: number,
  headSha: string,
): string {
  if (recoveredContext?.ciFixPrompt) return recoveredContext.ciFixPrompt;
  return recoveredContext?.promptDeliveryStartedAt
    ? prompt
    : ciFixAttemptPrompt(prompt, runId, attempt, headSha);
}

export async function sendCiFixNudge(input: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  target: string;
  runner: string;
  prompt: string;
  run: Run | undefined;
  timeoutMs?: number;
  forceBusyPoll?: boolean;
  recovery?: RunnerSendRecoveryContext;
  taskDir?: string;
  taskFile?: string;
  launchAckSignalPath?: string;
  launchAckBaseline?: LaunchAckSignalSnapshot | null;
  replacementReadySignal?: LaunchAckSignalSnapshot | null;
  replacementOwner?: AgentContext | null;
  priorPromptSendAttempted?: boolean;
  onPromptMutationStart?: () => void;
  onPromptMutationConfirmedUntouched?: () => void;
}): Promise<{
  sent: boolean;
  sendAttempted: boolean;
  retryable: boolean;
  deferredReason: string | null;
  turnToken?: string;
  /** The delivery respawned the runner, so the retained binding names the replaced session. */
  runnerReplaced?: true;
  retainedSession: ReturnType<typeof resolveCiFixRetainedSession>;
}> {
  const retainedSession = resolveCiFixRetainedSession(input.run);
  // A half-persisted binding proves neither continuity nor a fresh session, so
  // it is the only unresolvable case. A fully absent binding (lost or never
  // written agent context) still has a live pane, and `deliverPromptToLiveRunner`
  // routes it through the same verified fresh post-launch contract as dispatch.
  if (retainedSession.incompleteBinding) {
    console.warn(
      `[ci-monitor] run ${input.run?.id.slice(0, 8) ?? 'unknown'} — skipping CI fix delivery: ${retainedSession.reason}`,
    );
    return {
      sent: false,
      sendAttempted: false,
      retryable: false,
      deferredReason: retainedSession.reason,
      retainedSession,
    };
  }
  const runtimeDir = input.run ? await resolveProjectRuntimeDir(input.run.project) : undefined;
  const replacementOwner =
    input.replacementOwner === undefined
      ? resolveCiFixReplacementOwner(input.run, input.target)
      : input.replacementOwner;
  const delivery = await deliverPromptToLiveRunner({
    vars: input.vars,
    target: input.target,
    runnerId: input.runner,
    sessionId: retainedSession.binding?.runnerSessionId,
    sessionPath: retainedSession.binding?.runnerSessionPath,
    model: input.run?.metrics.model,
    effort: input.run?.effort,
    safetyTier: input.run?.safetyTier,
    modelQuestions: modelQuestionsForRun(input.run),
    harnessProfileId: explicitPiHarnessProfileForRun(input.run, input.runner),
    prompt: input.prompt,
    promptMarker: CI_FIX_CHECKLIST_TARGET.checklist,
    runtimeDir,
    taskDir: input.taskDir,
    taskFile: input.taskFile,
    replacementReadySignalPath: replacementOwner?.signalFile,
    replacementReadySignalAttemptId: replacementOwner?.signalAttemptId,
    replacementReadySignal: input.replacementReadySignal,
    launchAckSignalPath: input.launchAckSignalPath,
    launchAckBaseline: input.launchAckBaseline,
    priorPromptSendAttempted: input.priorPromptSendAttempted,
    onPromptMutationStart: input.onPromptMutationStart,
    onPromptMutationConfirmedUntouched: input.onPromptMutationConfirmedUntouched,
    timeoutMs: input.timeoutMs,
    recovery: input.recovery,
    sendLogPrefix: 'ci-monitor',
    forceBusyPoll: input.forceBusyPoll,
  });
  return {
    sent: delivery.delivered,
    sendAttempted: delivery.delivered || delivery.sendAttempted === true,
    retryable: delivery.delivered || delivery.retryable !== false,
    deferredReason: delivery.delivered ? null : delivery.reason,
    ...(delivery.delivered && delivery.turnToken ? { turnToken: delivery.turnToken } : {}),
    ...(delivery.delivered && delivery.runnerReplaced ? { runnerReplaced: true as const } : {}),
    retainedSession,
  };
}

export function ciFixHasUnconfirmedPromptSend(sent: boolean, sendAttempted: boolean): boolean {
  return !sent && sendAttempted;
}

export async function isInlineFixDedupedNow(
  runId: string,
  slotId: string | null,
  comments: BotComment[],
  failedChecks: string[],
): Promise<boolean> {
  if (!slotId) return false;
  const headSha = await getSlotHeadSha(slotId);
  if (!isInlineFixRedundant(runId, comments, failedChecks, headSha)) return false;
  const { skips } = mutateDedup(runId, (s) => {
    s.skips += 1;
  });
  mergeCIWatchOutputPatch(runId, {
    phase: 'deduped',
    fixInProgress: false,
    fixTrigger: triggerForInlineFix(comments, failedChecks),
    activeTaskFile: null,
    dedupReason: 'signature+HEAD match',
  });
  console.log(
    `[ci-monitor] run ${runId.slice(0, 8)} — inline fix deduped (signature+HEAD match) skip #${skips}`,
  );
  return true;
}

// ─── Inline CI fix (template-based) ───

/** Check if the worker session is still alive (native session or tmux pane). */
async function isWorkerSessionAlive(
  slotId: string,
  runnerId?: string | null,
  runId?: string,
): Promise<boolean> {
  if (runId && getRun(runId)?.transport === 'native') {
    const { isNativeCiFixWorkerAlive } = await import('./native-fix.js');
    return isNativeCiFixWorkerAlive(runId);
  }
  try {
    const vars = await loadSlotVars(slotId);
    if (!vars.session) return false;
    const workerTarget = runId
      ? (await resolveAgentTarget(slotId, { runId, role: 'primary' })).target
      : await resolvePrimaryWorkerTarget(vars);
    const paneCmd = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(
          `display-message -p -t ${shellQuote(workerTarget)} '#{pane_current_command}' 2>/dev/null`,
        ),
      )
    ).stdout
      .trim()
      .toLowerCase();
    const matcherParts = runnerProcessPatternSource(runnerId)
      .split('|')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    if (paneCmd && matcherParts.some((part) => paneCmd.includes(part))) return true;
    const r = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `list-panes -t ${shellQuote(workerTarget)} -F '#{pane_pid}' 2>/dev/null | head -1`,
      ),
    );
    const panePid = r.stdout.trim();
    if (!panePid) return false;
    return await isRunnerAliveUnderPane(vars, panePid, runnerId);
  } catch (err) {
    // Tmux target probes fail when the pane or session is gone; treat as not alive.
    console.warn(
      `[ci-monitor] tmux worker liveness probe failed for ${slotId}: ${(err as Error).message}`,
    );
    return false;
  }
}

async function relaunchWorkerSession(
  slotId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  if (run.transport === 'native') {
    const { relaunchNativeCiFixWorker } = await import('./native-fix.js');
    return relaunchNativeCiFixWorker(runId, signal);
  }
  return relaunchTmuxWorkerSession(slotId, runId, resolveSlotTaskDir, isWorkerSessionAlive);
}

/** Get the current HEAD sha on the slot's repo */
export async function getSlotHeadSha(slotId: string): Promise<string | null> {
  try {
    const vars = await loadSlotVars(slotId);
    const r = await execOnSlot(vars, `git -C '${vars.remoteRepo}' rev-parse HEAD 2>/dev/null`);
    return r.exitCode === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Check if all actionable comments are from bots (not human reviewers) */
function allCommentsAreFromBots(comments: BotComment[]): boolean {
  return (
    comments.length > 0 &&
    comments.every((c) => c.source === 'review_comment' || c.source === 'issue_comment')
  );
}

/** Build the CI_ISSUES placeholder content from comments + failed checks */
function buildCIIssuesString(comments: BotComment[], failedChecks: string[]): string {
  const lines: string[] = [];
  for (const c of comments) {
    lines.push(
      `- **Review comment** (${c.author}): ${c.bodyPreview} *(fetch full context via gh api)*`,
    );
  }
  for (const check of failedChecks) {
    lines.push(`- **CI failure**: \`${check}\` failed *(run \`gh pr checks\` for details)*`);
  }
  return lines.join('\n');
}

const CI_FIX_TEMPLATE_NAME = 'ci-fix.md';

/** Project-owned ci-fix template, then Farmslot default at `templates/worker/ci-fix.md`. */
export async function resolveCiFixTemplatePath(project: string): Promise<string | null> {
  const sources = await projectSourceContext(project);
  const projectPath = await projectWorkerTemplatePath(project, CI_FIX_TEMPLATE_NAME);
  try {
    await readFile(projectPath, 'utf-8');
    return projectPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The default also belongs to the locked closure. Legacy work retains its service copy.
  }

  const framework = sources?.materialization.lock.packBindings['farmslot-farm'];
  const lockedDefaultRoot = framework && sources?.materialization.roots[framework.sourceId];
  if (sources && !lockedDefaultRoot)
    throw new Error(`Locked pack ${project} has no declared CI fix default`);
  const defaultPath = path.join(
    lockedDefaultRoot ?? farmslotRoot(),
    'templates',
    'worker',
    CI_FIX_TEMPLATE_NAME,
  );
  try {
    await readFile(defaultPath, 'utf-8');
    console.warn(
      `[ci-monitor] project '${project}' has no templates/worker/${CI_FIX_TEMPLATE_NAME}; using Farmslot default`,
    );
    return defaultPath;
  } catch {
    console.warn(
      `[ci-monitor] no ci-fix template for project '${project}' and no Farmslot default at templates/worker/${CI_FIX_TEMPLATE_NAME}`,
    );
    return null;
  }
}

/** Resolve the slot's task directory path (relative within the repo) */
async function resolveSlotTaskDir(runId: string, project: string): Promise<string | null> {
  try {
    const run = getRun(runId);
    if (!run) return null;
    const pv = await loadProjectVars(project);
    const taskDir = resolveProjectTaskDirName(pv.projectJson);
    const taskFile = run.taskFile?.split('/tasks/')[1]?.replace('/TASK.md', '') ?? '';
    if (!taskFile) return null;
    return `${taskDir}/${taskFile}`;
  } catch {
    return null;
  }
}

interface CIFixTask {
  taskDir: string;
  taskPath: string;
  scope?: CIFixScope;
  progress?: CIWatchFixProgress;
}

type CIFixVerification = { status: 'verified' | 'pending' } | { status: 'refused'; reason: string };

function isCIFixScopeRefusal(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && error.code === 'CI_FIX_OUT_OF_SCOPE';
}

/** Write CI-FIX.md to the slot's task dir using the ci-fix template */
async function writeCIFixTask(
  slotId: string,
  runId: string,
  comments: BotComment[],
  failedChecks: string[],
  prNumber: number,
  ciRepo: string,
  ciBaseRef: string,
): Promise<CIFixTask | null> {
  const run = getRun(runId);
  if (!run) return null;

  const taskDir = await resolveSlotTaskDir(runId, run.project);
  if (!taskDir) return null;

  const ciIssues = buildCIIssuesString(comments, failedChecks);
  const ciIssueType =
    comments.length > 0 && failedChecks.length > 0
      ? 'both'
      : comments.length > 0
        ? 'comments'
        : 'failures';

  const templatePath = await resolveCiFixTemplatePath(run.project);
  if (!templatePath) return null;

  let template: string;
  try {
    template = await readFile(templatePath, 'utf-8');
  } catch {
    return null;
  }

  // Expand CI-watch placeholders, then standard slot/project template vars.
  const vars = await loadSlotVars(slotId);
  const pv = await loadProjectVars(run.project);
  const branch = run.branch ?? 'unknown';
  const defaultBranch =
    typeof pv.projectJson.default_branch === 'string' && pv.projectJson.default_branch.trim()
      ? pv.projectJson.default_branch.trim()
      : DEFAULT_BRANCH;
  const publicationBase = await publicationBaseForRun(run, defaultBranch);
  const scopePath = taskDirRelPath(taskDir, 'inputs/ci-fix-scope.json');
  const savedScope = await execOnSlot(
    vars,
    `if test -f ${shellQuote(`${vars.remoteRepo}/${scopePath}`)}; then cat ${shellQuote(`${vars.remoteRepo}/${scopePath}`)}; fi`,
  );
  if (savedScope.exitCode !== 0) throw new Error('Cannot read CI fix ownership');
  const ownership = parseCIFixScope(
    savedScope.stdout.trim()
      ? JSON.parse(savedScope.stdout)
      : await runtimeOperation(vars, 'capture-ci-fix', {
          kind: 'ordinary',
          repo: vars.remoteRepo,
          branch,
          baseRef: publicationBase,
          headSha: ciBaseRef,
        }),
  );
  if (!savedScope.stdout.trim())
    await writeTextFileOnSlot(vars, scopePath, JSON.stringify(ownership));
  // Ownership lasts for the PR run; the comparison head belongs to this attempt.
  const scope = { ...ownership, headSha: ciBaseRef };
  const operation = await prepareBranchMaintenance(run, vars, defaultBranch);
  const guardVars = {
    FARMSLOT_GIT_PUSH_TIMEOUT_MS: String(await gitPushTimeoutMs(vars)),
    CI_FIX_SCOPE: JSON.stringify(scope),
    REPO: vars.remoteRepo,
    BRANCH: branch,
    PUBLICATION_BASE: publicationBase,
    DEFAULT_BRANCH: defaultBranch,
    BRANCH_UPDATE_SCRIPT: await agentRuntimeScriptForSlot(vars, 'branch-update.mjs'),
    ...(operation ? { BRANCH_UPDATE_CONTEXT: JSON.stringify(operation) } : {}),
  };
  const guardCommand = buildBranchUpdateGuardCommand(guardVars);
  const ciReplacements: Record<string, string> = {
    CI_PARITY_CHECKLIST: CI_FIX_CHECKLIST_TARGET.checklist,
    TASK_DIR: taskDir,
    PR_NUMBER: String(prNumber),
    GH_REPO: ciRepo,
    BRANCH: branch,
    DEFAULT_BRANCH: defaultBranch,
    PUBLICATION_BASE: publicationBase,
    ...(operation
      ? {
          BRANCH_UPDATE_CONTEXT: JSON.stringify(operation),
          PUBLICATION_PARENT_BASE_SHA: operation.replayBoundarySha,
          PUBLICATION_PARENT_HEAD_SHA: operation.authorityHeadSha,
        }
      : {}),
    BRANCH_UPDATE_PUSH_CMD: buildBranchUpdateGuardCommand(guardVars, 'push'),
    BRANCH_UPDATE_GUARD_CMD: guardCommand,
    BRANCH_UPDATE_INSTRUCTIONS: buildBranchUpdateInstructions(
      publicationBase,
      guardCommand,
      buildBranchUpdateGuardCommand(guardVars, 'push'),
    ),
    CI_ISSUES: ciIssues,
    CI_ISSUE_TYPE: ciIssueType,
  };

  template = expandSourceBindings(template, pv.sourceContext);
  assertNoUnknownPlaceholders(
    template,
    [...Object.keys(ciReplacements), ...knownTemplatePlaceholders(vars, pv)],
    `CI-fix template for ${run.project}`,
  );
  // Explicit values land last so CI_ISSUES comment text (which may quote
  // {{...}} tokens verbatim) is never re-expanded and a colliding var cannot
  // consume the placeholder.
  // Inline fixes reuse TASK.md, which may predate stack binding or retargeting.
  // Append current branch instructions and scope even when a project omits their tokens.
  const expanded = [
    await renderRoleTemplate(template, vars, pv, {
      ...ciReplacements,
      BRANCH_UPDATE_INSTRUCTIONS: '',
    }),
    '',
    '## CI fix scope',
    '',
    'Change only these files. Never edit CI configuration, workflows or timeouts. If a real fix needs any other file, or a failure is infrastructure, do not patch it. Mark blocked with the reason.',
    '',
    ...(scope.ownedFiles.length
      ? scope.ownedFiles.map((file) => `- ${JSON.stringify(file)}`)
      : ['No files are owned by this PR. Mark blocked.']),
    '',
    ciReplacements.BRANCH_UPDATE_INSTRUCTIONS,
  ].join('\n');

  // Write CI-FIX.md to slot using the shared safe text writer
  const taskPath = taskDirRelPath(taskDir, CI_FIX_CHECKLIST_TARGET.checklist);
  await writeTextFileOnSlot(vars, taskPath, expanded);
  // The checklist was just rendered from its template on the line above, so this
  // sync is the sanctioned point to freeze its [OPTIONAL: ...] declarations.
  await syncChecklistTargetForRole(vars, taskDir, 'ci-fix', {
    ciBaseRef,
    templateJustWritten: true,
  });

  // Mark CI-FIX.md as the active task file for progress tracking
  updateRun(runId, { activeTaskFile: taskPath });

  console.log(
    `[ci-monitor] run ${runId.slice(0, 8)} — wrote ${taskDirRelPath(taskDir, CI_FIX_CHECKLIST)} to slot`,
  );
  return { taskDir, taskPath, scope, progress: parseCIFixProgress(expanded) };
}

async function readRemoteCIFixProgress(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskPath: string,
): Promise<CIWatchFixProgress | undefined> {
  const fullPath = `${vars.remoteRepo}/${taskPath}`;
  try {
    const result = await execOnSlot(vars, `cat '${fullPath}' 2>/dev/null`);
    if (result.exitCode !== 0) return undefined;
    return parseCIFixProgress(result.stdout);
  } catch {
    // Progress is opportunistic; the signal file and HEAD checks remain authoritative.
    return undefined;
  }
}

async function loadCiFixScope(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  writeResult: CIFixTask,
  beforeSha: string,
): Promise<CIFixScope> {
  if (writeResult.scope) return writeResult.scope;
  const scopePath = `${vars.remoteRepo}/${writeResult.taskDir}/inputs/ci-fix-scope.json`;
  const result = await execOnSlot(vars, `cat ${shellQuote(scopePath)}`);
  if (result.exitCode !== 0) throw new Error('CI_FIX_SCOPE_MISSING');
  return { ...parseCIFixScope(JSON.parse(result.stdout)), headSha: beforeSha };
}

function createCiFixScopeVerifier(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  branch: string | null | undefined,
  scope: CIFixScope,
): (headSha: string) => Promise<CIFixVerification> {
  return async (headSha: string): Promise<CIFixVerification> => {
    try {
      await runtimeOperation(vars, 'verify-ci-fix', {
        repo: vars.remoteRepo,
        branch,
        baseRef: scope.baseRef,
        scope,
        headSha,
        operation: pendingBranchMaintenance(getRun(runId)),
      });
      return { status: 'verified' };
    } catch (error) {
      const reason = (error as Error).message;
      if (!isCIFixScopeRefusal(error)) {
        console.warn(
          `[ci-monitor] run ${runId.slice(0, 8)} — CI fix verification pending: ${reason}`,
        );
        return { status: 'pending' };
      }
      mutateDedup(runId, (state) => {
        state.fixScopeRefusal = reason;
      });
      return { status: 'refused', reason };
    }
  };
}

async function refundUndeliveredCiFix(input: {
  runId: string;
  slotId: string;
  taskPath: string;
  attempts: number;
  startedAt: number;
  markFailed: boolean;
}): Promise<InlineCIFix> {
  if (input.markFailed) {
    await markAgentContextStatus(input.runId, 'ci-fix', 'failed');
    await unwatchContext(input.slotId, 'ci-fix');
  }
  const retryAt = new Date(Date.now() + INLINE_FIX_FALLBACK_POLL_MS).toISOString();
  mutateDedup(input.runId, (s) => {
    s.consecutiveAttempts = Math.max(0, s.consecutiveAttempts - 1);
  });
  clearInlineFixState(input.runId, { phase: 'polling', nextPollAt: retryAt }, input.taskPath);
  return {
    attempted: true,
    success: false,
    attempts: input.attempts,
    durationMs: Date.now() - input.startedAt,
    retryScheduled: true,
  };
}

type NativeInlineCiFixOutcome =
  | {
      status: 'delivered';
      unconfirmedPromptSend: boolean;
      acceptedTurnToken?: string;
      readTurnState: () => Promise<ObservabilityReading<RunnerSessionDeliveryState> | null>;
      readActivity: () => Promise<ObservabilityReading<RunnerActivity> | null>;
    }
  | { status: 'retry'; result: InlineCIFix };

async function deliverNativeInlineCiFix(input: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  runId: string;
  slotId: string;
  writeResult: CIFixTask;
  signalPath: string;
  prompt: string;
  beforeSha: string;
  recoveredContext: AgentContext | null;
  signal: AbortSignal;
  feedbackTiming?: ReturnType<typeof getRunnerDefinition>['feedbackTiming'];
  attempts: number;
  startedAt: number;
}): Promise<NativeInlineCiFixOutcome> {
  if (!input.recoveredContext) await execOnSlot(input.vars, `rm -f '${input.signalPath}'`);
  const { deliverNativeCiFixForAttempt } = await import('./native-fix.js');
  const nativeDelivery = await deliverNativeCiFixForAttempt({
    runId: input.runId,
    slotId: input.slotId,
    taskFile: input.writeResult.taskPath,
    signalFile: taskDirRelPath(input.writeResult.taskDir, CI_FIX_CHECKLIST_TARGET.signal),
    prompt: input.prompt,
    beforeSha: input.beforeSha,
    recoveredContext: input.recoveredContext,
    signal: input.signal,
    retryWindowMs: input.feedbackTiming?.retryWindowMs,
    retryIntervalMs: input.feedbackTiming?.retryMs,
  });
  const unconfirmedPromptSend = ciFixHasUnconfirmedPromptSend(
    nativeDelivery.sent,
    nativeDelivery.sendAttempted,
  );
  if (!nativeDelivery.sent && !unconfirmedPromptSend) {
    return {
      status: 'retry',
      result: await refundUndeliveredCiFix({
        runId: input.runId,
        slotId: input.slotId,
        taskPath: input.writeResult.taskPath,
        attempts: input.attempts,
        startedAt: input.startedAt,
        markFailed: true,
      }),
    };
  }
  return {
    status: 'delivered',
    unconfirmedPromptSend,
    acceptedTurnToken: nativeDelivery.acceptedTurnToken,
    readTurnState: nativeDelivery.readTurnState,
    readActivity: nativeDelivery.readActivity,
  };
}

/** Write CI-FIX.md template to slot, nudge worker, wait for CI-FIX-SIGNAL.json / HEAD change (fallback) */
async function attemptInlineCIFix(
  runId: string,
  slotId: string,
  comments: BotComment[],
  failedChecks: string[],
  prNumber: number,
  ciRepo: string,
  signal: AbortSignal,
): Promise<InlineCIFix> {
  const run = getRun(runId);
  const runner = normalizeRunner(run?.metrics.runner);
  const startedAt = Date.now();
  const recoveredContext = resolveRecoverableCiFixContext(run);
  const counters = recoveredContext
    ? readDedup(runId)
    : mutateDedup(runId, (s) => {
        s.consecutiveAttempts += 1;
        s.totalAttempts += 1;
      });
  const attempts = Math.max(1, counters.consecutiveAttempts);
  const totalAttempts = Math.max(1, counters.totalAttempts);
  const fixTrigger = triggerForInlineFix(comments, failedChecks);
  updateRunStep(runId, 'ci-watch', {
    detail: `Inline fix loop ${attempts}/${MAX_INLINE_CI_FIX_ATTEMPTS} (total ${totalAttempts}/${MAX_INLINE_CI_FIX_TOTAL})`,
  });
  mergeCIWatchOutputPatch(runId, {
    phase: 'fixing',
    fixInProgress: true,
    fixTrigger,
    nextPollAt: null,
    dedupReason: null,
  });

  console.log(
    `[ci-monitor] run ${runId.slice(0, 8)} — inline CI fix attempt ${attempts}/${MAX_INLINE_CI_FIX_ATTEMPTS} (total ${totalAttempts}/${MAX_INLINE_CI_FIX_TOTAL})`,
  );

  // Get current HEAD before nudge
  const beforeSha = recoveredContext?.deliveryBaselineRef ?? (await getSlotHeadSha(slotId));
  if (!beforeSha) {
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — could not get HEAD sha, skipping inline fix`,
    );
    clearInlineFixState(runId, { phase: 'polling' });
    return { attempted: true, success: false, attempts };
  }

  // Write CI-FIX.md to slot
  let writeResult: CIFixTask | null;
  try {
    writeResult = recoveredContext
      ? {
          taskDir: path.posix.dirname(recoveredContext.taskFile!),
          taskPath: recoveredContext.taskFile!,
        }
      : await writeCIFixTask(slotId, runId, comments, failedChecks, prNumber, ciRepo, beforeSha);
  } catch (error) {
    const blockedReason = (error as Error).message;
    if (isCIFixScopeRefusal(error))
      mutateDedup(runId, (state) => {
        state.fixScopeRefusal = blockedReason;
      });
    clearInlineFixState(runId, { phase: 'blocked' });
    return { attempted: true, success: false, blocked: true, blockedReason, attempts };
  }
  if (!writeResult) {
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — failed to write CI-FIX.md, skipping inline fix`,
    );
    clearInlineFixState(runId, { phase: 'polling' });
    return { attempted: true, success: false, attempts };
  }
  mergeCIWatchOutputPatch(runId, {
    phase: 'fixing',
    fixInProgress: true,
    fixTrigger,
    activeTaskFile: writeResult.taskPath,
    fixProgress: writeResult.progress,
  });

  // Delete old CI-FIX-SIGNAL.json so we can detect fresh completion
  let ciFixContextStarted = false;
  let unconfirmedPromptSend = false;
  let vars: Awaited<ReturnType<typeof loadSlotVars>> | undefined;
  try {
    vars = await loadSlotVars(slotId);
    let scope: CIFixScope;
    try {
      scope = await loadCiFixScope(vars, writeResult, beforeSha);
    } catch (error) {
      const blockedReason = `Cannot recover CI fix scope: ${(error as Error).message}`;
      clearInlineFixState(runId, { phase: 'blocked' }, writeResult.taskPath);
      return { attempted: true, success: false, blocked: true, blockedReason, attempts };
    }
    const verifyScope = createCiFixScopeVerifier(vars, runId, run?.branch, scope);
    const signalPath = recoveredContext?.signalFile
      ? `${vars.remoteRepo}/${recoveredContext.signalFile}`
      : slotTaskRelPath(vars, writeResult.taskDir, CI_FIX_CHECKLIST_TARGET.signal);
    const ciFixTaskFile = taskDirRelPath(writeResult.taskDir, CI_FIX_CHECKLIST_TARGET.checklist);
    const nudgeCmd =
      recoveredContext?.ciFixPrompt ??
      ciFixPromptForRecovery(
        await resolveWorkerDispatchPrompt(run?.project ?? vars.projectName, {
          taskFile: ciFixTaskFile,
          taskDir: writeResult.taskDir,
        }),
        recoveredContext,
        runId,
        totalAttempts,
        beforeSha,
      );
    const feedbackTiming = getRunnerDefinition(runner, run?.scripted).feedbackTiming;
    let acceptedTurnToken: string | undefined;
    let readTurnState: () => Promise<ObservabilityReading<RunnerSessionDeliveryState> | null>;
    let readActivity: () => Promise<ObservabilityReading<RunnerActivity> | null>;
    if (run?.transport === 'native') {
      const delivered = await deliverNativeInlineCiFix({
        vars,
        runId,
        slotId,
        writeResult,
        signalPath,
        prompt: nudgeCmd,
        beforeSha,
        recoveredContext,
        signal,
        feedbackTiming,
        attempts,
        startedAt,
      });
      if (delivered.status === 'retry') return delivered.result;
      unconfirmedPromptSend = delivered.unconfirmedPromptSend;
      ciFixContextStarted = true;
      acceptedTurnToken = delivered.acceptedTurnToken;
      readTurnState = delivered.readTurnState;
      readActivity = delivered.readActivity;
    } else {
      const primaryTarget = await resolveAgentTarget(slotId, { runId, role: 'primary' });
      const roleWindowName =
        run?.agentContexts?.find((ctx) => ctx.role === primaryRoleForFlow(run.flowType))?.target
          ?.window ?? null;
      let workerTarget =
        recoveredContext?.target?.target ??
        (await ensureTmuxTargetReadyForRelaunch(
          vars,
          primaryTarget.session,
          primaryTarget.target,
          roleWindowName,
          run?.flowType,
        ));
      const session = primaryTarget.session;
      const replacementOwner = resolveCiFixReplacementOwner(getRun(runId) ?? run, workerTarget);
      const replacementReadySignal = replacementOwner?.signalFile
        ? await readLaunchAckSignalSnapshot(vars, replacementOwner.signalFile)
        : null;
      const launchAckBaseline = recoveredContext
        ? null
        : await readLaunchAckSignalSnapshot(vars, signalPath);
      if (!recoveredContext) await execOnSlot(vars, `rm -f '${signalPath}'`);
      let retainedSession = resolveCiFixRetainedSession(run);
      let runnerReplaced = false;
      let ciPromptSendAttempted = Boolean(recoveredContext?.promptDeliveryStartedAt);
      let sendOutcomeUnknown = false;
      let possiblePromptMutations = 0;
      const onPromptMutationStart = () => {
        possiblePromptMutations += 1;
        sendOutcomeUnknown = true;
      };
      const onPromptMutationConfirmedUntouched = () => {
        possiblePromptMutations -= 1;
        sendOutcomeUnknown = possiblePromptMutations > 0;
      };
      let deliveryBaselinePanePid = recoveredContext?.deliveryBaselinePanePid;
      let deliveryMutationObserved = false;
      const retainedHandoff = runnerRetainedSessionHandoff(runner);
      if (recoveredContext && retainedHandoff === 'argv-relaunch') {
        const currentPane = await resolveExactTmuxWindowPane(vars, workerTarget);
        if (!currentPane) {
          throw new Error(`Cannot resolve recovered CI fix pane ${workerTarget}`);
        }
        deliveryMutationObserved = recoveredCiFixHasDeliveryProof(
          recoveredContext,
          retainedHandoff,
          currentPane.panePid,
        );
        if (!deliveryMutationObserved) ciPromptSendAttempted = false;
      }
      let sent = recoveredContext ? deliveryMutationObserved : false;
      let lastDeferredReason: string | null = null;
      if (!recoveredContext) {
        const deliveryBaselinePane = await resolveExactTmuxWindowPane(vars, workerTarget);
        if (!deliveryBaselinePane) {
          throw new Error(`Cannot capture the CI fix delivery pane for ${workerTarget}`);
        }
        deliveryBaselinePanePid = deliveryBaselinePane.panePid;
        await upsertAgentContext(runId, 'ci-fix', {
          status: 'launching',
          promptDeliveryStartedAt: undefined,
          ciFixPrompt: undefined,
          taskFile: writeResult.taskPath,
          signalFile: taskDirRelPath(writeResult.taskDir, CI_FIX_CHECKLIST_TARGET.signal),
          runner,
          model: run?.metrics.model ?? null,
          target: {
            session: primaryTarget.session,
            window: roleWindowName,
            pane: null,
            target: workerTarget,
          },
          runnerSessionId: retainedSession.binding?.runnerSessionId ?? null,
          runnerSessionPath: retainedSession.binding?.runnerSessionPath ?? null,
          deliveryBaselineRef: beforeSha,
          deliveryBaselinePanePid,
        });
      }
      try {
        if (recoveredContext && deliveryMutationObserved) {
          console.log(
            `[ci-monitor] run ${runId.slice(0, 8)} — recovering in-flight CI fix delivery on ${workerTarget}`,
          );
        } else {
          if (!recoveredContext || !recoveredContext.promptDeliveryStartedAt) {
            await upsertAgentContext(runId, 'ci-fix', {
              ciFixPrompt: nudgeCmd,
              promptDeliveryStartedAt: new Date().toISOString(),
            });
          }
          const initialDelivery = await sendCiFixNudge({
            vars,
            target: workerTarget,
            runner,
            prompt: nudgeCmd,
            run,
            taskDir: writeResult.taskDir,
            taskFile: ciFixTaskFile,
            launchAckSignalPath: signalPath,
            launchAckBaseline,
            replacementReadySignal,
            replacementOwner,
            priorPromptSendAttempted: ciPromptSendAttempted,
            onPromptMutationStart,
            onPromptMutationConfirmedUntouched,
            recovery: { runId },
          });
          ciPromptSendAttempted ||= initialDelivery.sendAttempted || sendOutcomeUnknown;
          sendOutcomeUnknown = false;
          possiblePromptMutations = 0;
          retainedSession = initialDelivery.retainedSession;
          lastDeferredReason = initialDelivery.deferredReason;
          if (lastDeferredReason) {
            console.warn(`[ci-monitor] run ${runId.slice(0, 8)} — ${lastDeferredReason}`);
          }
          sent = initialDelivery.sent;
          runnerReplaced = initialDelivery.runnerReplaced === true;
          let ciDeliveryTerminal = !initialDelivery.retryable;
          acceptedTurnToken = initialDelivery.turnToken;
          if (!sent && !ciDeliveryTerminal) {
            console.warn(
              `[ci-monitor] run ${runId.slice(0, 8)} — CI fix nudge deferred to ${workerTarget}; retrying on interval`,
            );
            const retry = await retryDeferredFixDelivery({
              runId,
              retryIntervalMs: feedbackTiming?.retryMs,
              retryWindowMs: feedbackTiming?.retryWindowMs,
              target: workerTarget,
              send: async (retryTarget) => {
                const retryDelivery = await sendCiFixNudge({
                  vars: vars!,
                  target: retryTarget,
                  runner,
                  prompt: nudgeCmd,
                  run: getRun(runId) ?? run,
                  taskDir: writeResult.taskDir,
                  taskFile: ciFixTaskFile,
                  launchAckSignalPath: signalPath,
                  launchAckBaseline,
                  replacementReadySignal,
                  replacementOwner,
                  priorPromptSendAttempted: ciPromptSendAttempted,
                  onPromptMutationStart,
                  onPromptMutationConfirmedUntouched,
                  forceBusyPoll: true,
                  recovery: { runId },
                });
                ciPromptSendAttempted ||= retryDelivery.sendAttempted || sendOutcomeUnknown;
                lastDeferredReason = retryDelivery.deferredReason;
                sendOutcomeUnknown = false;
                possiblePromptMutations = 0;
                ciDeliveryTerminal ||= !retryDelivery.retryable;
                acceptedTurnToken = retryDelivery.turnToken ?? acceptedTurnToken;
                if (retryDelivery.sent) runnerReplaced = retryDelivery.runnerReplaced === true;
                return retryDelivery.sent;
              },
              rediscover: (storedTarget) =>
                rediscoverAcceptingWorkerPane(vars!, session, runner, storedTarget),
              persistTarget: async (adopted, window) => {
                const corrected = { session, window, pane: null, target: adopted };
                await upsertAgentContext(runId, 'ci-fix', { target: corrected });
                const workerRole = primaryRoleForFlow(getRun(runId)?.flowType);
                if (getRun(runId)?.agentContexts?.some((ctx) => ctx.role === workerRole)) {
                  await upsertAgentContext(runId, workerRole, { target: corrected });
                }
              },
              getRun,
              shouldAbort: () => ciDeliveryTerminal,
              isTargetBound: () => ciPromptSendAttempted || sendOutcomeUnknown,
              deferredReason: () => lastDeferredReason,
            });
            sent = retry.sent;
            workerTarget = retry.target;
          }
        }
        console.log(
          `[ci-monitor] run ${runId.slice(0, 8)} — CI fix nudge ${sent ? 'sent' : 'NOT delivered (retry window exhausted)'} to ${workerTarget}${!sent && lastDeferredReason ? `: ${lastDeferredReason}` : ''}`,
        );
        if (ciFixHasUnconfirmedPromptSend(sent, ciPromptSendAttempted)) {
          unconfirmedPromptSend = true;
        }
        if (!sent && !unconfirmedPromptSend) {
          return refundUndeliveredCiFix({
            runId,
            slotId,
            taskPath: writeResult.taskPath,
            attempts,
            startedAt,
            markFailed: true,
          });
        }
      } catch (err) {
        console.warn(
          `[ci-monitor] run ${runId.slice(0, 8)} — failed to send nudge: ${(err as Error).message}`,
        );
        if (ciFixHasUnconfirmedPromptSend(false, ciPromptSendAttempted || sendOutcomeUnknown)) {
          unconfirmedPromptSend = true;
        } else {
          return refundUndeliveredCiFix({
            runId,
            slotId,
            taskPath: writeResult.taskPath,
            attempts,
            startedAt,
            markFailed: false,
          });
        }
      }
      const ciFixContext = await upsertAgentContext(runId, 'ci-fix', {
        status: 'working',
        taskFile: writeResult.taskPath,
        signalFile: taskDirRelPath(writeResult.taskDir, CI_FIX_CHECKLIST_TARGET.signal),
        runner,
        model: run?.metrics.model ?? null,
        target: { session, window: null, pane: null, target: workerTarget },
        ...((runnerReplaced
          ? null
          : runnerSessionContextPatch(
              {
                runnerSessionId: retainedSession.binding?.runnerSessionId ?? null,
                runnerSessionPath: retainedSession.binding?.runnerSessionPath ?? null,
              },
              'retained CI fix worker session',
            )) ?? clearedRunnerSessionContextPatch()),
        promptDeliveryStartedAt:
          recoveredContext?.promptDeliveryStartedAt ?? new Date().toISOString(),
        deliveryBaselineRef: beforeSha,
        deliveryBaselinePanePid,
      });
      ciFixContextStarted = true;
      if (ciFixContext) await watchContext(slotId, ciFixContext);
      if ((!retainedSession.binding || runnerReplaced) && !unconfirmedPromptSend) {
        await recordCiFixRunnerSession(vars, runId, runner, workerTarget, {
          replaced: runnerReplaced ? (retainedSession.binding ?? undefined) : undefined,
        });
      }
      const tmuxTarget = workerTarget;
      const tmuxVars = vars;
      const turnToken = acceptedTurnToken;
      readTurnState = () => readRunnerTurnState(tmuxVars, tmuxTarget, runner, turnToken);
      readActivity = () => readRunnerActivityFromObservability(tmuxVars, tmuxTarget, runner);
    }
    mergeCIWatchOutputPatch(runId, {
      phase: 'waiting_for_worker',
      fixInProgress: true,
      fixTrigger,
      activeTaskFile: writeResult.taskPath,
      fixProgress: writeResult.progress,
    });

    const blockInlineFix = async (
      blockedReason: string | undefined,
      currentSha: string | null,
      lastSignalAt: string,
      fixProgress: CIWatchFixProgress | undefined,
      contextStatus: 'blocked' | 'failed' = 'blocked',
    ): Promise<InlineCIFix> => {
      await markAgentContextStatus(runId, 'ci-fix', contextStatus, { lastSignalAt });
      await unwatchContext(slotId, 'ci-fix');
      clearInlineFixState(
        runId,
        {
          phase: 'blocked',
          lastSignalAt,
          lastFixCommitSha: currentSha,
          fixProgress,
        },
        writeResult.taskPath,
      );
      return {
        attempted: true,
        success: false,
        blocked: true,
        blockedReason,
        attempts,
        commitSha: currentSha ?? undefined,
        commitChanged: false,
        durationMs: Date.now() - startedAt,
      };
    };

    const inactivityMs = feedbackTiming?.inactivityMs ?? INLINE_FIX_TIMEOUT_MS;
    let deadline = Date.now() + inactivityMs;
    const hardDeadline =
      Date.now() + (feedbackTiming ? inactivityMs * 2 : INLINE_FIX_HARD_TIMEOUT_MS);
    let lastInvalidSignalReason: string | null = null;
    let progress: InlineFixProgress = { lastProgressAt: Date.now(), stalled: false };
    while (Date.now() < hardDeadline && !signal.aborted) {
      const turnState = await readTurnState();
      progress = advanceInlineFixProgress(progress, turnState, Date.now());
      if (progress.stalled) {
        const blockedReason = `Inline CI fix made no tool progress for ${Math.round((Date.now() - progress.lastProgressAt) / 60_000)} minutes; check worker hooks or a long-running tool before retrying`;
        console.warn(`[ci-monitor] run ${runId.slice(0, 8)} — ${blockedReason}`);
        return blockInlineFix(
          blockedReason,
          await getSlotHeadSha(slotId),
          new Date().toISOString(),
          await readRemoteCIFixProgress(vars, writeResult.taskPath),
        );
      }
      if (Date.now() >= deadline) {
        if (!acceptedTurnToken) {
          // A delivery recovered after a gateway restart carries no turn token;
          // the runner hook's activity reading stands in for the exact turn.
          const activity = await readActivity();
          if (!inlineFixRunnerStillBusy(false, null, activity)) break;
          deadline = Math.min(hardDeadline, Date.now() + inactivityMs);
          console.log(
            `[ci-monitor] run ${runId.slice(0, 8)} — inline-fix runner hook still reports ${activity?.value}; extending the wait instead of starting a conflicting follow-up`,
          );
          continue;
        }
        if (!inlineFixRunnerStillBusy(true, turnState, null)) break;
        deadline = Math.min(hardDeadline, Date.now() + inactivityMs);
        console.log(
          `[ci-monitor] run ${runId.slice(0, 8)} — exact inline-fix runner turn is still active; extending the wait instead of starting a conflicting follow-up`,
        );
      }
      const timeout = Math.min(
        feedbackTiming?.pollMs ?? INLINE_FIX_FALLBACK_POLL_MS,
        deadline - Date.now(),
      );
      try {
        await sleep(timeout, signal);
      } catch (err) {
        if (!signal.aborted) throw err;
      }
      if (signal.aborted) break;

      const fixProgress = await readRemoteCIFixProgress(vars, writeResult.taskPath);
      if (fixProgress) {
        mergeCIWatchOutputPatch(runId, {
          phase: 'waiting_for_worker',
          fixInProgress: true,
          fixTrigger,
          activeTaskFile: writeResult.taskPath,
          fixProgress,
        });
      }

      let raw: string;
      try {
        raw = (await execOnSlot(vars, `cat '${signalPath}' 2>/dev/null || true`)).stdout.trim();
      } catch (error) {
        const reason = `signal read failed: ${(error as Error).message}`;
        if (reason !== lastInvalidSignalReason) {
          lastInvalidSignalReason = reason;
          console.warn(`[ci-monitor] run ${runId.slice(0, 8)} — ${reason}`);
        }
        continue;
      }
      if (raw) {
        let parsedSignal: ReturnType<typeof normalizeWorkerSignal>;
        try {
          parsedSignal = normalizeWorkerSignal(JSON.parse(raw) as WorkerSignal);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          const reason = error.message;
          if (reason !== lastInvalidSignalReason) {
            lastInvalidSignalReason = reason;
            console.warn(
              `[ci-monitor] run ${runId.slice(0, 8)} — malformed ${CI_FIX_CHECKLIST_TARGET.signal}: ${reason}`,
            );
          }
          continue;
        }
        if (!parsedSignal.ok) {
          if (parsedSignal.reason !== lastInvalidSignalReason) {
            lastInvalidSignalReason = parsedSignal.reason;
            console.warn(
              `[ci-monitor] run ${runId.slice(0, 8)} — invalid ${CI_FIX_CHECKLIST_TARGET.signal}: ${parsedSignal.reason}`,
            );
          }
          continue;
        }
        const ws = parsedSignal.signal;
        if (
          ws.status === 'complete' ||
          ws.status === 'done' ||
          ws.status === 'failed' ||
          ws.status === 'blocked'
        ) {
          const lastSignalAt = new Date().toISOString();
          const currentSha = await getSlotHeadSha(slotId);
          if (!currentSha) continue;
          const verification = await verifyScope(currentSha);
          if (verification.status === 'pending') continue;
          if (verification.status === 'refused')
            return blockInlineFix(verification.reason, currentSha, lastSignalAt, fixProgress);
          if (ws.status === 'blocked') {
            console.log(
              `[ci-monitor] run ${runId.slice(0, 8)} — ${CI_FIX_CHECKLIST_TARGET.signal} blocked: ${ws.reason ?? 'no reason provided'}`,
            );
            return blockInlineFix(ws.reason, currentSha, lastSignalAt, fixProgress);
          }
          const commitChanged = !!(currentSha && currentSha !== beforeSha);
          let validatedNoChange = false;
          if (!commitChanged && isNoCodeTerminalDisposition(ws.disposition)) {
            let artifactValidation: Awaited<ReturnType<typeof validateTerminalSignalArtifacts>>;
            try {
              artifactValidation = await validateTerminalSignalArtifacts(
                slotId,
                signalPath,
                ws,
                writeResult.taskPath,
              );
            } catch (error) {
              const blockedReason = `Terminal signal artifact validation failed: ${(error as Error).message}`;
              console.warn(`[ci-monitor] run ${runId.slice(0, 8)} — ${blockedReason}`);
              return blockInlineFix(blockedReason, currentSha, lastSignalAt, fixProgress, 'failed');
            }
            if (!artifactValidation.ok) {
              const blockedReason = artifactValidation.message;
              console.warn(
                `[ci-monitor] run ${runId.slice(0, 8)} — rejected no-change evidence: ${blockedReason}`,
              );
              return blockInlineFix(blockedReason, currentSha, lastSignalAt, fixProgress);
            }
            validatedNoChange = true;
          }
          if (ws.status !== 'failed' && !commitChanged && !validatedNoChange) {
            const blockedReason =
              'Worker reported a successful CI fix without advancing HEAD or providing a validated no-change disposition';
            console.warn(`[ci-monitor] run ${runId.slice(0, 8)} — ${blockedReason}`);
            return blockInlineFix(blockedReason, currentSha, lastSignalAt, fixProgress);
          }
          if (ws.status !== 'failed') {
            try {
              const latest = getRun(runId);
              if (latest) {
                if (validatedNoChange) await abandonBranchMaintenance(latest);
                else await completeBranchMaintenance(latest);
              }
            } catch (error) {
              return blockInlineFix(
                `Branch maintenance push verification failed: ${(error as Error).message}`,
                currentSha,
                lastSignalAt,
                fixProgress,
              );
            }
          }
          if (ws.status !== 'failed') {
            mutateDedup(runId, (s) => {
              s.consecutiveAttempts = 0;
            });
          }
          console.log(
            `[ci-monitor] run ${runId.slice(0, 8)} — ${CI_FIX_CHECKLIST_TARGET.signal} detected, sha=${currentSha?.slice(0, 8)}${commitChanged ? '' : ' (no push)'}`,
          );
          await markAgentContextStatus(
            runId,
            'ci-fix',
            ws.status === 'failed' ? 'failed' : 'complete',
            { lastSignalAt },
          );
          await unwatchContext(slotId, 'ci-fix');
          const success = ws.status !== 'failed';
          clearInlineFixState(
            runId,
            {
              phase: 'polling',
              lastSignalAt,
              lastFixCommitSha: currentSha ?? null,
              fixProgress,
            },
            writeResult.taskPath,
          );
          return {
            attempted: true,
            success,
            attempts,
            commitSha: currentSha ?? undefined,
            commitChanged,
            durationMs: Date.now() - startedAt,
          };
        }
      }

      const currentSha = await getSlotHeadSha(slotId);
      if (currentSha && currentSha !== beforeSha && !pendingBranchMaintenance(getRun(runId))) {
        const verification = await verifyScope(currentSha);
        if (verification.status === 'pending') continue;
        if (verification.status === 'refused')
          return blockInlineFix(
            verification.reason,
            currentSha,
            new Date().toISOString(),
            fixProgress,
          );
        mutateDedup(runId, (s) => {
          s.consecutiveAttempts = 0;
        });
        console.log(
          `[ci-monitor] run ${runId.slice(0, 8)} — new commit detected: ${currentSha.slice(0, 8)} (was ${beforeSha.slice(0, 8)})`,
        );
        await markAgentContextStatus(runId, 'ci-fix', 'complete', {
          lastSignalAt: new Date().toISOString(),
        });
        await unwatchContext(slotId, 'ci-fix');
        clearInlineFixState(
          runId,
          {
            phase: 'polling',
            lastFixCommitSha: currentSha,
            fixProgress,
          },
          writeResult.taskPath,
        );
        return {
          attempted: true,
          success: true,
          attempts,
          commitSha: currentSha,
          commitChanged: true,
          durationMs: Date.now() - startedAt,
        };
      }

      const alive = await isWorkerSessionAlive(slotId, runner, runId);
      if (!alive) {
        console.log(
          `[ci-monitor] run ${runId.slice(0, 8)} — worker session died during inline fix without success signal`,
        );
        if (unconfirmedPromptSend) {
          return blockInlineFix(
            'CI fix prompt was not acknowledged and the worker exited without a terminal signal',
            await getSlotHeadSha(slotId),
            new Date().toISOString(),
            fixProgress,
          );
        }
        await markAgentContextStatus(runId, 'ci-fix', 'failed');
        await unwatchContext(slotId, 'ci-fix');
        clearInlineFixState(
          runId,
          {
            phase: 'polling',
            fixProgress,
          },
          writeResult.taskPath,
        );
        return { attempted: true, success: false, attempts, durationMs: Date.now() - startedAt };
      }
    }

    const terminalTurnState = acceptedTurnToken ? await readTurnState() : null;
    const terminalActivity = acceptedTurnToken ? null : await readActivity();
    // Same rule at the hard deadline: a worker the hook still shows busy is
    // held for the operator, never handed to an automatic follow-up.
    if (inlineFixRunnerStillBusy(Boolean(acceptedTurnToken), terminalTurnState, terminalActivity)) {
      const blockedReason = `Inline CI fix runner turn remained active for ${Math.round((Date.now() - startedAt) / 60_000)} minutes; operator inspection required before another task can be dispatched`;
      console.log(`[ci-monitor] run ${runId.slice(0, 8)} — ${blockedReason}`);
      await markAgentContextStatus(runId, 'ci-fix', 'blocked');
      await unwatchContext(slotId, 'ci-fix');
      clearInlineFixState(runId, { phase: 'blocked' }, writeResult.taskPath);
      return {
        attempted: true,
        success: false,
        blocked: true,
        blockedReason,
        attempts,
        durationMs: Date.now() - startedAt,
      };
    }
    console.log(
      `[ci-monitor] run ${runId.slice(0, 8)} — inline fix timed out after ${Math.round((Date.now() - startedAt) / 1000)}s without an active runner turn`,
    );
    if (unconfirmedPromptSend) {
      return blockInlineFix(
        'CI fix prompt may have reached the worker, but no terminal signal or new commit arrived before timeout',
        await getSlotHeadSha(slotId),
        new Date().toISOString(),
        await readRemoteCIFixProgress(vars, writeResult.taskPath),
      );
    }
    await markAgentContextStatus(runId, 'ci-fix', 'failed');
    await unwatchContext(slotId, 'ci-fix');
    clearInlineFixState(runId, { phase: 'polling' }, writeResult.taskPath);
    return { attempted: true, success: false, attempts, durationMs: Date.now() - startedAt };
  } catch (err) {
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — inline CI fix setup failed: ${(err as Error).message}`,
    );
    if (ciFixContextStarted) {
      await markAgentContextStatus(runId, 'ci-fix', unconfirmedPromptSend ? 'blocked' : 'failed');
      await unwatchContext(slotId, 'ci-fix');
    }
    vars = vars ?? (await loadSlotVars(slotId));
    clearInlineFixState(
      runId,
      { phase: unconfirmedPromptSend ? 'blocked' : 'polling' },
      writeResult.taskPath,
    );
    return {
      attempted: true,
      success: false,
      ...(unconfirmedPromptSend
        ? {
            blocked: true,
            blockedReason: 'CI fix outcome could not be observed after a possible send',
          }
        : {}),
      attempts,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (vars) {
      await restoreWorkerChecklistTargetFromSlot(
        vars,
        writeResult.taskDir,
        run ? { flowType: run.flowType, mode: run.mode ?? undefined } : undefined,
      );
    }
  }
}

/** Try inline CI fix — returns result if attempted, null if not applicable */
export async function tryInlineCIFix(
  runId: string,
  slotId: string | null,
  comments: BotComment[],
  failedChecks: string[],
  prNumber: number,
  ciRepo: string,
  signal: AbortSignal,
): Promise<InlineCIFix | null> {
  if (!slotId) return null;
  const run = getRun(runId);
  if (!run) return null;
  const refusal = readDedup(runId).fixScopeRefusal;
  if (refusal)
    return {
      attempted: false,
      success: false,
      blocked: true,
      blockedReason: refusal,
      attempts: readDedup(runId).consecutiveAttempts,
    };
  const runner = normalizeRunner(run.metrics.runner);
  const recoveringDelivery = resolveRecoverableCiFixContext(run) !== null;
  // A held PR gets no new inline fix: the fix prompt rebases and pushes, which is an
  // update-branch without a child run. A delivery already in flight still finishes.
  // Return null rather than "blocked", which would re-raise the gate the operator
  // just answered.
  if (!recoveringDelivery && ciHoldSince(run)) {
    console.log(
      `[ci-monitor] run ${runId.slice(0, 8)} — operator holds the PR; no new inline CI fix`,
    );
    return null;
  }

  const dedup = readDedup(runId);
  if (!recoveringDelivery && dedup.totalAttempts >= MAX_INLINE_CI_FIX_TOTAL) {
    console.log(
      `[ci-monitor] run ${runId.slice(0, 8)} — total inline CI fix cap (${MAX_INLINE_CI_FIX_TOTAL}) reached`,
    );
    return null;
  }

  const attempts = dedup.consecutiveAttempts;
  if (!recoveringDelivery && attempts >= MAX_INLINE_CI_FIX_ATTEMPTS) {
    console.log(
      `[ci-monitor] run ${runId.slice(0, 8)} — ${MAX_INLINE_CI_FIX_ATTEMPTS} consecutive inline fix failures, falling through to decision`,
    );
    return null;
  }

  // For comment-only triggers, ensure all are from bots (not human reviewers)
  if (comments.length > 0 && failedChecks.length === 0 && !allCommentsAreFromBots(comments))
    return null;

  let alive = await isWorkerSessionAlive(slotId, runner, runId);
  if (!alive) {
    if (run.mode === 'autonomous' || run.mode === 'validation') {
      console.log(
        `[ci-monitor] run ${runId.slice(0, 8)} — worker session not alive, relaunching warm worker`,
      );
      alive = await relaunchWorkerSession(slotId, runId, signal);
    }
    if (!alive) {
      console.log(
        `[ci-monitor] run ${runId.slice(0, 8)} — worker session not alive, skipping inline fix`,
      );
      return null;
    }
  }

  const result = await attemptInlineCIFix(
    runId,
    slotId,
    comments,
    failedChecks,
    prNumber,
    ciRepo,
    signal,
  );
  return result;
}

export async function rerunFailedChecks(prNumber: number, ciRepo: string): Promise<void> {
  try {
    const pr = await github.prView(ciRepo, prNumber, ['headRefOid']);
    const sha = typeof pr.headRefOid === 'string' ? pr.headRefOid.trim() : '';
    if (sha) {
      await github.rest<unknown>('POST', `repos/${ciRepo}/check-suites`, {
        body: { head_sha: sha },
        force: true,
      });
      console.log(`[ci-monitor] requested check re-run for PR #${prNumber}`);
    }
  } catch {
    console.warn(`[ci-monitor] failed to re-run checks for PR #${prNumber}`);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}
