import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  isRecord,
  isTerminalRunStatus,
  type NativeContextCompactionRequest,
  type Run,
  type RunnerPromptAcceptance,
  type WorkerSignal,
} from '@farmslot/protocol';
import { resolveReviewMode, runnerDefersOmittedEffort } from '@farmslot/review-dispatch';

import { upsertAgentContext } from '../agents/contexts.js';
import { loadMachinePool, loadProjectVars } from '../core/config.js';
import { execFileArgv } from '../core/exec.js';
import { machineShellEnv, resolveProjectCommandEnv } from '../core/project-env.js';
import { reviewPRIdentity } from '../review/pr-identity.js';
import { WarmReviewRefusal } from '../review/session-mode.js';
import {
  prepareReviewCompaction,
  type ReviewCompactionPreparation,
  unsupportedCompaction,
} from '../review-workspaces/compaction.js';
import {
  bindReviewWorkspaceSupportValue,
  reviewSkillFor,
  reviewTaskRoot,
  reviewWorkspaceReadOnlyRoots,
} from '../review-workspaces/skills.js';
import { getAllRuns, getRun, getRunWithArchived, persistRunNow } from '../runs/store.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';

import { execNativeNodeArgv } from './native/node.js';
import {
  buildInteractiveRefinementRunnerCommand,
  explicitPiHarnessProfileForRun,
  guardedSessionReloadCommand,
  interactiveRunnerExecutable,
  modelQuestionsEnvironment,
  modelQuestionsForRun,
  resolveRunnerEffort,
  workspaceTerminalSessionCreateArgv,
} from './launch-command.js';
import { getRunnerDefinition } from './registry.js';
import {
  resumableSessionContentProbeCommand,
  resumableSessionProbeOutcome,
} from './session-process.js';

export const REVIEW_STARTUP_TIMEOUT_MS = 300_000;

export interface ReviewTmuxOperationResult {
  exists?: boolean;
  startedAt?: string;
  stopped?: boolean;
  signalAttemptId?: string;
  /** Set when the launch answered Codex's Folder access screen with Open restricted. */
  folderAccess?: 'restricted';
}

/** Native prompt acceptance and task progress are independent startup evidence. */
export function reviewTmuxStartupState(
  signal: WorkerSignal | null,
  acceptance: RunnerPromptAcceptance | null,
  timing?: { startedAt: string; now: number; retainedSessionId?: string },
): 'acknowledged' | 'starting' | 'blocked' {
  if (
    timing?.retainedSessionId
      ? acceptance?.sessionId === timing.retainedSessionId
      : signal || acceptance
  )
    return 'acknowledged';
  const started = timing ? Date.parse(timing.startedAt) : NaN;
  if (timing && Number.isFinite(started) && timing.now - started >= REVIEW_STARTUP_TIMEOUT_MS)
    return 'blocked';
  return 'starting';
}

/** Recover only a unique structured metadata match, never the newest unrelated conversation. */
export async function recoverReviewTmuxSession(run: Run, assertCurrent: () => void): Promise<void> {
  const context = run.agentContexts?.find((candidate) => candidate.id === 'review');
  if (
    run.transport !== 'tmux' ||
    !run.reviewWorkspace ||
    !context ||
    context.runnerSessionId ||
    getRunnerDefinition(context.runner).sessionContinuation.terminal?.reservation !== 'create-chat'
  )
    return;
  const startedAt = Date.parse(context.attemptStartedAt ?? context.startedAt ?? '');
  const completedAt = Date.parse(context.completedAt ?? run.completedAt ?? '');
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return;
  assertNativeRunOwner(run);
  const script = await readFile(
    new URL(
      '../../../../packages/agent-runtime/scripts/cursor-session-discovery.cjs',
      import.meta.url,
    ),
    'utf8',
  );
  const argv = [
    'node',
    '-e',
    script,
    JSON.stringify({
      root: '~/.cursor/chats',
      cwd: run.reviewWorkspace.checkoutPath,
      startedAt,
      completedAt,
    }),
  ];
  const result =
    run.reviewWorkspace.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 30000 })
      : await execNativeNodeArgv(
          run.nativeOwnerPrincipalId!,
          run.reviewWorkspace.machine,
          argv,
          30000,
        );
  assertCurrent();
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Review session discovery failed');
  const recovered = JSON.parse(result.stdout) as { sessionId: string } | null;
  if (!recovered) return;
  await upsertAgentContext(run.id, 'review', {
    id: context.id,
    runnerSessionId: recovered.sessionId,
  });
  await persistRunNow(getRun(run.id)!, 'recover exact reviewer session');
}

/** The environment a static tmux reviewer is launched with: project, domain, pool, then frozen support. */
export async function reviewEnvironment(run: Run) {
  const w = run.reviewWorkspace!;
  const project = await loadProjectVars(run.project);
  const pool = await loadMachinePool(w.machine);
  return resolveProjectCommandEnv(project.projectJson, {
    domain: run.domain,
    overrides: {
      ...machineShellEnv({ machine: w.machine, host: pool.host, machineEnv: pool.env }),
      // Frozen support paths must survive mutable project and pool defaults.
      ...(w.support
        ? Object.fromEntries(
            Object.entries(w.support.environment).map(([k, v]) => [
              k,
              bindReviewWorkspaceSupportValue(v, w.support!),
            ]),
          )
        : {}),
    },
  });
}

async function reviewTerminalCompaction(
  run: Run,
  action: 'execute' | 'inspect',
  request: NativeContextCompactionRequest,
  assertCurrent: () => Promise<unknown>,
): Promise<unknown> {
  assertNativeRunOwner(run);
  const workspace = run.reviewWorkspace!;
  const runner = run.metrics.runner!;
  const capability = getRunnerDefinition(runner).sessionContinuation.terminal?.compaction;
  if (action === 'execute' && !capability)
    return unsupportedCompaction(
      request,
      'Runner adapter has no structured terminal compaction capability',
    );
  const pool = await loadMachinePool(workspace.machine);
  const input = {
    action,
    request,
    runner,
    cwd: workspace.checkoutPath,
    task: workspace.taskPath,
    protocol: capability?.protocol,
    args: capability?.args(request.nativeSessionId, run.metrics.model!),
    executable: interactiveRunnerExecutable({ runner, machine: pool }),
    environment: await reviewEnvironment(run),
    readOnlyRoots: reviewWorkspaceReadOnlyRoots(workspace),
  };
  const script = path.posix.join(
    workspace.taskPath,
    'inputs/runtime/node_modules/@farmslot/agent-runtime/scripts/review-compaction.cjs',
  );
  const argv = ['node', script, JSON.stringify(input)];
  await assertCurrent();
  const result =
    workspace.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 190000 })
      : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, workspace.machine, argv, 190000);
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Review compaction operation failed');
  return JSON.parse(result.stdout);
}

function continuedReviewEffort(run: Run, runner: string | null | undefined): string | null {
  if (runnerDefersOmittedEffort(runner) && (run.effort ?? null) === null)
    return run.repeatReviewContext?.session?.effort ?? null;
  return run.effort ?? null;
}

export function verifiedWarmReviewSessionId(run: Run): string | undefined {
  if (resolveReviewMode({ run }) !== 'warm') return undefined;
  const trace = run.repeatReviewContext?.session;
  const pr = reviewPRIdentity({ ticketOrPr: run.ticketOrPr, prWork: run.prWork });
  if (
    !trace ||
    trace.mode !== 'warm' ||
    trace.continuity !== 'resumed' ||
    !trace.reviewId ||
    !trace.priorRunId ||
    !trace.priorSessionId ||
    !trace.lastReviewedHeadSha
  )
    throw new WarmReviewRefusal(
      'missing-session',
      'no verified retained reviewer session and last reviewed head are available',
    );
  if (
    !pr ||
    trace.repository?.toLowerCase() !== pr.repository.toLowerCase() ||
    trace.prNumber !== pr.prNumber
  )
    throw new WarmReviewRefusal(
      'pr-mismatch',
      'the retained reviewer belongs to a different repository/PR',
    );
  return trace.priorSessionId;
}

async function reserveReviewSession(run: Run): Promise<string | undefined> {
  const w = run.reviewWorkspace!;
  const argv = workspaceTerminalSessionCreateArgv(run.metrics.runner!, w.checkoutPath);
  const resumeSessionId = verifiedWarmReviewSessionId(run);
  if (
    resumeSessionId &&
    getAllRuns().some(
      (other) =>
        other.id !== run.id &&
        !isTerminalRunStatus(other.status) &&
        other.agentContexts?.some((context) => context.runnerSessionId === resumeSessionId),
    )
  )
    throw new Error('The retained reviewer is busy in another run');
  if (!argv) return resumeSessionId;
  const script = path.posix.join(
    w.taskPath,
    'inputs/runtime/node_modules/@farmslot/agent-runtime/scripts/review-session.cjs',
  );
  const args = [
    'node',
    script,
    JSON.stringify({
      runId: run.id,
      workspaceId: w.workspaceId,
      runner: run.metrics.runner,
      cwd: w.checkoutPath,
      task: w.taskPath,
      argv,
      resumeSessionId,
      environment: await reviewEnvironment(run),
    }),
  ];
  const result =
    w.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...args.slice(1)], { timeout: 30000 })
      : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, w.machine, args, 30000);
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Review session reservation failed');
  return JSON.parse(result.stdout).sessionId;
}

export function reviewTmuxSession(run: Run) {
  const id = run.reviewWorkspace!.workspaceId;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid review workspace identity');
  return `review-${id}`;
}

export async function reviewTmuxOperation(
  run: Run,
  action: 'launch' | 'resume' | 'inspect' | 'stop',
  prompt?: string,
  resumeCommandId?: string,
): Promise<ReviewTmuxOperationResult> {
  assertNativeRunOwner(run);
  const holder = (getRun(run.id) ?? run).reviewWorkspace?.transferredTo;
  if (holder) throw new Error(`Review workspace belongs to run ${holder.runId}`);
  const w = run.reviewWorkspace!;
  const runner = run.metrics.runner!;
  // Set for a runner that resumes only by file, so the resume can be proved
  // before anything is relaunched.
  let reviewSessionPath: string | null = null;
  const input: Record<string, unknown> = {
    action,
    runId: run.id,
    workspaceId: w.workspaceId,
    session: reviewTmuxSession(run),
    cwd: w.checkoutPath,
    task: w.taskPath,
    runner,
    model: run.metrics.model,
  };
  const continuation = run.steps.find((step) => step.name === 'dispatch')?.outputs
    ?.retainedReviewResume;
  if (action === 'stop' && isRecord(continuation)) input.resumeCommandId = continuation.commandId;
  if (action === 'launch' || action === 'resume') {
    const reviewContext = run.agentContexts?.find((context) => context.id === 'review');
    const resumeSessionId = reviewContext?.runnerSessionId;
    if (getRunnerDefinition(runner).sessionContinuation.terminal?.sessionReference === 'path')
      reviewSessionPath = reviewContext?.runnerSessionPath ?? null;
    if (action === 'resume' && (!resumeSessionId || !resumeCommandId))
      throw new Error(
        'Terminal reviewer continuation requires its exact saved session and command',
      );
    const pool = await loadMachinePool(w.machine);
    const environment = await reviewEnvironment(run);
    const modelQuestions = modelQuestionsForRun(run);
    environment.set = {
      ...environment.set,
      ...modelQuestionsEnvironment(runner, modelQuestions),
    };
    const executable = interactiveRunnerExecutable({ runner, machine: pool });
    const command = buildInteractiveRefinementRunnerCommand({
      runner,
      binary: executable,
      machine: pool,
      machineName: w.machine,
      model: run.metrics.model,
      promptPath: path.posix.join(w.taskPath, '.terminal-prompt.txt'),
      repo: w.checkoutPath,
      effort: continuedReviewEffort(run, runner) ?? undefined,
      trustWorkspace: true,
      workspaceTrust: 'untrusted',
      reviewReadOnlyRoots: reviewWorkspaceReadOnlyRoots(w),
      // A cached newer Codex version shows an "Update available" notice (a modal
      // without a prompt, a history banner with one), which the launch handshake
      // fails on as an unknown prompt.
      skipUpdateCheck: true,
      // The node's own Codex hooks (an operator's hooks.json, plugin hooks) must not
      // run against PR code, and when untrusted they stop the launch on "Hooks need
      // review" (macpro).
      disableHooks: true,
      // A node policy of inherit = "core" (macpro) dropped FARMSLOT_SIGNAL_ATTEMPT_ID
      // from the reviewer's shells, so its mark wrote another attempt id. Name exactly
      // what the review's shells need; review-terminal sets the values.
      shellEnvironmentNames: [
        ...Object.keys(environment.set),
        'DISABLE_OMX',
        'DISABLE_OMC',
        'FARMSLOT_SIGNAL_ATTEMPT_ID',
      ],
      resumeSessionId: resumeSessionId ?? undefined,
      // The saved transcript path, for a runner whose resume flag takes one.
      resumeSessionPath: reviewContext?.runnerSessionPath ?? undefined,
      safetyTier: 'dangerous',
      modelQuestions,
      harnessProfileId: explicitPiHarnessProfileForRun(run, runner),
    });
    if (!command) throw new Error('Runner does not support terminal review');
    Object.assign(input, {
      // A resume may be replayed long after the reviewer pane died. For a runner
      // that resumes by file, the command checks the saved transcript when it
      // runs: a missing or empty one would otherwise open a new conversation and
      // report the old reviewer as continued.
      command:
        action === 'resume'
          ? guardedSessionReloadCommand(runner, command, {
              sessionPath: reviewContext?.runnerSessionPath,
            })
          : command,
      executable,
      prompt,
      environment,
      support: w.support?.path,
      readOnlyRoots: reviewWorkspaceReadOnlyRoots(w),
      signalAttemptId: w.reviewTask?.attemptId,
      // Beyond the task: a skill review's round folders (ADR-058 Amendment 4).
      writableRoots: reviewSkillFor(run) ? [reviewTaskRoot(w)] : [],
      runtimeRoots: nativeRunnerDefinitions[runner]?.reviewRuntimeRoots?.({ HOME: '~' }) ?? [
        '~/.codex',
      ],
      // Retained tasks may freeze a runtime from before this runner declared its private state.
      temporaryDirectoryVariables:
        nativeRunnerDefinitions[runner]?.reviewTemporaryDirectoryVariables ?? [],
      ...(action === 'resume' ? { resumeSessionId, resumeCommandId } : {}),
    });
  }
  const baseline =
    action === 'stop' && w.continuedFrom && run.repeatReviewContext?.priorRunId
      ? await getRunWithArchived(run.repeatReviewContext.priorRunId)
      : undefined;
  // An allocation can fail before its runtime is copied. Stop through the validated predecessor's immutable runtime.
  const script = path.posix.join(
    baseline?.reviewWorkspace?.taskPath ?? w.taskPath,
    'inputs/runtime/node_modules/@farmslot/agent-runtime/scripts/review-terminal.cjs',
  );
  // Control code comes from the owning gateway, even for a pre-change retained task.
  // Resolve its unchanged runtime dependencies beside that task without rewriting it.
  const control = await readFile(
    new URL('../../../../packages/agent-runtime/scripts/review-terminal.cjs', import.meta.url),
    'utf8',
  );
  const argv = [
    'node',
    '-e',
    'const [code,file,input]=process.argv.slice(1);process.argv=[process.execPath,file,input];new Function("require",code)(require("node:module").createRequire(file));',
    control,
    script,
    JSON.stringify(input),
  ];
  // The in-pane guard refuses a resume whose transcript is gone, but it refuses
  // *inside* the pane: this helper would already have recorded a new delivery
  // window and reported `resumed: true` while that pane exits. So the same check
  // runs here first, through the same channel, and the refusal is the caller's.
  if (action === 'resume' && reviewSessionPath) {
    // /bin/sh, not `sh`: the same interpreter the pane itself runs, with no
    // dependence on this process's PATH.
    const probe = ['/bin/sh', '-c', resumableSessionContentProbeCommand(reviewSessionPath)];
    const saved =
      w.executionNodeId === 'local'
        ? await execFileArgv(probe, { timeout: 15000 })
        : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, w.machine, probe, 15000);
    const outcome = resumableSessionProbeOutcome(saved);
    if (outcome === 'absent')
      throw new Error(
        `The retained reviewer session at ${reviewSessionPath} is missing, unreadable or empty; resuming would start a new conversation. Restore it, or validate the repaired output through monitor replay.`,
      );
    if (outcome === 'unavailable')
      throw new Error(
        `Cannot verify the retained reviewer session at ${reviewSessionPath}: the probe exited ${saved.exitCode}${saved.stderr?.trim() ? ` (${saved.stderr.trim().slice(0, 200)})` : ''}. Nothing was relaunched; retry.`,
      );
  }
  const result =
    w.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 30000 })
      : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, w.machine, argv, 30000);
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Review terminal operation failed');
  const receipt = JSON.parse(result.stdout);
  if (action === 'stop' && receipt.stopped !== true)
    throw new Error('Review terminal did not confirm its stop');
  if (
    (action === 'launch' || action === 'resume') &&
    (receipt.runner !== runner || receipt.model !== run.metrics.model)
  )
    throw new Error('Review terminal did not confirm the requested runner and model');
  return receipt;
}

export async function launchReviewTmux(
  runId: string,
  prompt: string,
  assertCurrent: () => Promise<unknown>,
  compaction?: ReviewCompactionPreparation,
) {
  await assertCurrent();
  const run = getRun(runId)!;
  const w = run.reviewWorkspace!;
  const session = reviewTmuxSession(run);
  const previous = run.agentContexts?.find((c) => c.id === 'review');
  verifiedWarmReviewSessionId(run);
  if (previous?.nativeSession)
    throw new Error('Stop the native reviewer before changing execution transport');
  const runnerSessionId = previous?.runnerSessionId ?? (await reserveReviewSession(run));
  await prepareReviewCompaction({
    runId,
    preparation: compaction,
    providerSessionId: runnerSessionId ?? '',
    unfinishedRecovery: Boolean(previous?.promptDeliveryStartedAt),
    assertCurrent: async () => {
      await assertCurrent();
    },
    execute: async (request) => {
      if ((await reviewTmuxOperation(run, 'inspect')).exists)
        throw new Error('The retained task terminal is already live');
      await assertCurrent();
      return reviewTerminalCompaction(run, 'execute', request, assertCurrent);
    },
    reconcile: async (operationId) =>
      reviewTerminalCompaction(
        run,
        'inspect',
        {
          operationId,
          lineageId: run.repeatReviewContext!.session!.reviewId!,
          nativeSessionId: runnerSessionId!,
          packetDigest: compaction!.packetDigest,
          focus: compaction!.focus,
        },
        assertCurrent,
      ),
  });
  const prior = run.repeatReviewContext?.priorRunId
    ? await getRunWithArchived(run.repeatReviewContext.priorRunId)
    : undefined;
  await assertCurrent();
  const retained = prior?.agentContexts?.find(
    (context) =>
      context.id === 'review' &&
      context.reviewId === run.repeatReviewContext?.session?.reviewId &&
      context.runnerSessionId === runnerSessionId,
  );
  const runnerSessionPath = previous?.runnerSessionPath ?? retained?.runnerSessionPath;
  const requestedEffort = continuedReviewEffort(run, run.metrics.runner);
  const persistedEffort =
    previous?.effort ??
    requestedEffort ??
    (run.metrics.runner === 'pi'
      ? resolveRunnerEffort('pi', undefined, run.metrics.model, w.machine, 'tmux')
      : undefined);
  const patch = {
    id: 'review',
    reviewId:
      resolveReviewMode({ run }) === 'warm'
        ? run.repeatReviewContext?.session?.reviewId
        : (previous?.reviewId ?? run.repeatReviewContext?.session?.reviewId ?? randomUUID()),
    label: 'Review',
    runner: run.metrics.runner,
    model: run.metrics.model,
    effort: persistedEffort ?? undefined,
    status: 'launching' as const,
    runnerSessionId,
    ...(runnerSessionPath ? { runnerSessionPath } : {}),
    target: { session, target: session },
    taskFile: path.posix.join(w.taskPath, 'TASK.md'),
    signalFile: path.posix.join(w.taskPath, 'SIGNAL.json'),
    artifactScope: w.artifactPath,
    attemptStartedAt: previous?.attemptStartedAt ?? new Date().toISOString(),
  };
  const context = await upsertAgentContext(runId, 'review', patch, {
    resolvePatch: () => {
      // This predicate and the store update run synchronously inside the mutation queue.
      if (
        runnerSessionId &&
        getAllRuns().some(
          (other) =>
            other.id !== runId &&
            !isTerminalRunStatus(other.status) &&
            other.agentContexts?.some((context) => context.runnerSessionId === runnerSessionId),
        )
      )
        throw new Error('The retained reviewer is busy in another run');
      return patch;
    },
  });
  if (!context) throw new Error('Review context is unavailable');
  await persistRunNow(getRun(runId)!, 'terminal review launch intent');
  await assertCurrent();
  const started = await reviewTmuxOperation(getRun(runId)!, 'launch', prompt);
  await assertCurrent();
  await upsertAgentContext(runId, 'review', {
    id: 'review',
    status: 'launching',
    promptDeliveryStartedAt: started.startedAt ?? context.attemptStartedAt,
    ...(started.signalAttemptId ? { signalAttemptId: started.signalAttemptId } : {}),
  });
  await persistRunNow(getRun(runId)!, 'terminal review launched');
  if (started.folderAccess === 'restricted') {
    console.log(`[review-tmux] ${runId}: answered Codex Folder access with Open restricted`);
    return { session, folderAccess: started.folderAccess };
  }
  return { session };
}
