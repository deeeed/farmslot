/**
 * Tier-2 Portable Cold Continuation Reload (ADR-075 Phase 2).
 *
 * When a parked run must restore onto a sibling slot and its runner scopes
 * persisted sessions to the original working directory (all tmux runners plus
 * native runners without `resumeAcrossWorkspaces`), Tier-1 warm session resume
 * cannot reattach the prior conversation.
 *
 * Tier-2 cold continuation resolves this universally and fail-closed:
 *   1. Target slot compatibility, clean worktree, preserved branch tip, and
 *      optional `refs/farmslot/parked-wip/<runId>` restoration are verified by
 *      the machine-parking service before this helper launches anything.
 *   2. Retained task artifacts (`HANDOFF.md`, `SIGNAL.json`, checklist progress,
 *      `git diff --stat`) and any wakeup delta (`detachedWatchDelta`, pending
 *      decision resolution, restore trigger) are assembled into a deterministic,
 *      bounded continuation prompt.
 *   3. A fresh worker turn is launched in the existing run lineage without
 *      mutating PR linkage or losing recorded evidence history.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type {
  DetachedWatchDelta,
  MachineParkRecord,
  MachinePauseRecoveryHandle,
  MachinePauseTerminalRecoveryHandle,
  QueueRestoreTrigger,
  Run,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';
import {
  ensureTmuxWindow,
  listExactTmuxWindows,
  resolveTmuxSession,
  respawnTmuxPaneWithCommand,
  shellQuote,
} from '../core/tmux.js';
import { blindTrialWorkerBoundary } from '../evals/blind-git.js';
import { relaunchShellPrefix } from '../evals/trial-recipe-libraries.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { ensureWorkerContinuationReady } from '../runners/continuation-ready.js';
import {
  blindLaunchEnvironment,
  buildLaunchCommand,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
} from '../runners/launch-command.js';
import {
  isKnownRunner,
  normalizeRunner,
  runnerIdsSafeForUnattributedTermination,
} from '../runners/registry.js';
import type { RunnerParkHostPlan } from '../runners/session-lifecycle.js';
import { probeRunnerDescendantPid } from '../runners/session-process.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;
type RecoveryProof = NonNullable<MachineParkRecord['recoveryProof']>;
export type ColdContinuationExecResult = { exitCode: number; stdout: string; stderr: string };
export type ColdContinuationExecFn = (
  command: string,
  options?: { timeout?: number },
) => Promise<ColdContinuationExecResult>;

export const COLD_CONTINUATION_LIMITS = {
  maxPromptChars: 12_000,
  maxHandoffChars: 4_000,
  maxSignalChars: 1_500,
  maxChecklistChars: 2_000,
  maxDiffStatChars: 2_000,
  maxDeltaDetailsChars: 1_500,
} as const;

export interface ColdContinuationArtifacts {
  handoffMd?: string;
  signalJson?: string;
  checklistSummary?: string;
  diffStat?: string;
}

export interface BuildColdContinuationPromptInput {
  run: Pick<Run, 'id' | 'project' | 'ticketOrPr' | 'taskFile' | 'branch' | 'prNumber' | 'steps'>;
  record: MachineParkRecord;
  artifacts: ColdContinuationArtifacts;
  detachedWatchDelta?: DetachedWatchDelta;
  pendingDecisionSummary?: string;
  restoreTrigger?: QueueRestoreTrigger;
}

function truncateSection(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 24)).trimEnd()}\n...[truncated]...`;
}

function formatRunChecklistFallback(run: Pick<Run, 'steps'>): string | undefined {
  const steps = run.steps ?? [];
  if (steps.length === 0) return undefined;
  const done = steps.filter((step) => step.status === 'done').length;
  const lines = [`Pipeline steps: ${done}/${steps.length} done.`];
  for (const step of steps) {
    lines.push(`- [${step.status}] ${step.name}`);
  }
  return lines.join('\n');
}

/**
 * Build a deterministic, bounded Tier-2 continuation prompt from retained task
 * artifacts and wakeup deltas.
 */
export function buildColdContinuationPrompt(input: BuildColdContinuationPromptInput): string {
  const { run, record, artifacts } = input;
  const step = record.prePauseCurrentStep;
  const delta = input.detachedWatchDelta ?? record.detachedWatchDelta;
  const trigger = input.restoreTrigger ?? record.restoreTrigger;
  const originalSlot = record.rehome?.fromSlotId ?? record.slotId;

  const sections: string[] = [
    [
      `Continue Farmslot run ${run.id} via Tier-2 portable cold continuation.`,
      `Project: ${run.project}`,
      `Work item: ${run.ticketOrPr}`,
      ...(run.prNumber && run.prNumber > 0 ? [`Linked PR: #${run.prNumber}`] : []),
      `Machine: ${record.machine}`,
      `Slot: ${record.slotId}${originalSlot !== record.slotId ? ` (re-homed from ${originalSlot})` : ''}`,
      ...(record.preservedWorkspace
        ? [
            `Preserved branch: ${record.preservedWorkspace.branch} @ ${record.preservedWorkspace.headSha}`,
            ...(record.preservedWorkspace.wipRef
              ? [`Restored WIP snapshot: ${record.preservedWorkspace.wipRef}`]
              : []),
          ]
        : run.branch
          ? [`Branch: ${run.branch}`]
          : []),
      `Prior orchestration state: ${record.prePauseStatus}`,
      `Prior step: ${step ? `${step.name} (index ${step.index})` : 'monitoring state'}`,
      ...(run.taskFile ? [`Task file: ${run.taskFile}`] : []),
      ...(trigger ? [`Wakeup trigger: ${trigger}`] : []),
      `Restore operation: ${record.operationId}`,
      'Reload tier: cold-continuation (fresh worker turn in the existing run lineage).',
      'Preserve the existing branch, PR linkage, and recorded evidence history. Do not restart completed work.',
    ].join('\n'),
  ];

  if (delta) {
    const deltaDetails = truncateSection(
      delta.details,
      COLD_CONTINUATION_LIMITS.maxDeltaDetailsChars,
    );
    const restack = delta.restackContext;
    sections.push(
      [
        `## Wakeup Delta (${delta.kind})`,
        `Detected at: ${delta.detectedAt}`,
        `Summary: ${delta.summary}`,
        ...(restack
          ? [
              `Stack action: ${restack.action} (parent PR #${restack.parentPrNumber}, branch ${restack.parentBranch}${
                restack.parentHeadSha ? `, head ${restack.parentHeadSha.slice(0, 12)}` : ''
              }${restack.parentMergedSha ? `, merge ${restack.parentMergedSha.slice(0, 12)}` : ''})`,
            ]
          : []),
        ...(deltaDetails ? ['Details:', deltaDetails] : []),
      ].join('\n'),
    );
  }

  if (input.pendingDecisionSummary?.trim()) {
    sections.push(`## Operator Decision\n${input.pendingDecisionSummary.trim()}`);
  }

  const handoff = truncateSection(artifacts.handoffMd, COLD_CONTINUATION_LIMITS.maxHandoffChars);
  if (handoff) {
    sections.push(`## HANDOFF.md\n${handoff}`);
  }

  const signal = truncateSection(artifacts.signalJson, COLD_CONTINUATION_LIMITS.maxSignalChars);
  if (signal) {
    sections.push(`## SIGNAL.json\n${signal}`);
  }

  const checklist = truncateSection(
    artifacts.checklistSummary ?? formatRunChecklistFallback(run),
    COLD_CONTINUATION_LIMITS.maxChecklistChars,
  );
  if (checklist) {
    sections.push(`## Checklist Progress\n${checklist}`);
  }

  const diffStat = truncateSection(artifacts.diffStat, COLD_CONTINUATION_LIMITS.maxDiffStatChars);
  if (diffStat) {
    sections.push(`## Working Tree Diff (--stat)\n${diffStat}`);
  }

  const combined = sections.join('\n\n');
  if (combined.length <= COLD_CONTINUATION_LIMITS.maxPromptChars) return combined;
  return `${combined
    .slice(0, COLD_CONTINUATION_LIMITS.maxPromptChars - 24)
    .trimEnd()}\n...[truncated]...`;
}

async function readOptionalFile(
  exec: ColdContinuationExecFn,
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const result = await exec(
    `if [ -f ${shellQuote(filePath)} ]; then head -c ${maxBytes} ${shellQuote(filePath)}; fi`,
    { timeout: 10_000 },
  );
  if (result.exitCode !== 0) return undefined;
  const text = result.stdout.trim();
  return text || undefined;
}

/**
 * Best-effort collection of retained task artifacts (`HANDOFF.md`, `SIGNAL.json`,
 * checklist progress, and `git diff --stat`) on the target slot. Missing files
 * are omitted cleanly and never abort continuation.
 */
export async function collectColdContinuationArtifacts(
  exec: ColdContinuationExecFn,
  remoteRepo: string,
  taskDir: string | undefined,
  run: Pick<Run, 'steps'>,
): Promise<ColdContinuationArtifacts> {
  const resolvedTaskDir = taskDir
    ? path.posix.isAbsolute(taskDir)
      ? taskDir
      : path.posix.join(remoteRepo, taskDir)
    : undefined;

  const [handoffMd, signalJson, checklistMd, diffStatResult] = await Promise.all([
    resolvedTaskDir
      ? readOptionalFile(
          exec,
          path.posix.join(resolvedTaskDir, 'HANDOFF.md'),
          COLD_CONTINUATION_LIMITS.maxHandoffChars * 2,
        ).catch(() => undefined)
      : Promise.resolve(undefined),
    resolvedTaskDir
      ? readOptionalFile(
          exec,
          path.posix.join(resolvedTaskDir, 'SIGNAL.json'),
          COLD_CONTINUATION_LIMITS.maxSignalChars * 2,
        ).catch(() => undefined)
      : Promise.resolve(undefined),
    resolvedTaskDir
      ? readOptionalFile(
          exec,
          path.posix.join(resolvedTaskDir, 'CHECKLIST.md'),
          COLD_CONTINUATION_LIMITS.maxChecklistChars * 2,
        ).catch(() => undefined)
      : Promise.resolve(undefined),
    exec(`cd ${shellQuote(remoteRepo)} && git diff --stat`, { timeout: 15_000 }).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    })),
  ]);

  const diffStat =
    diffStatResult.exitCode === 0 && diffStatResult.stdout.trim()
      ? diffStatResult.stdout.trim()
      : undefined;
  const checklistSummary = checklistMd ?? formatRunChecklistFallback(run);

  return {
    ...(handoffMd ? { handoffMd } : {}),
    ...(signalJson ? { signalJson } : {}),
    ...(checklistSummary ? { checklistSummary } : {}),
    ...(diffStat ? { diffStat } : {}),
  };
}

function coldWindowName(handle: MachinePauseTerminalRecoveryHandle): string | null {
  const explicit = handle.target.window?.trim();
  if (explicit && !/^\d+$/.test(explicit)) return explicit;
  const separator = handle.target.target.indexOf(':');
  const derived = separator > 0 ? handle.target.target.slice(separator + 1).trim() : '';
  return derived && !/^\d+$/.test(derived) ? derived : null;
}

/**
 * Read-only (or creating, when `create: true`) tmux host verification for Tier-2
 * cold continuation. Unlike Tier-1 `inspectRunnerParkHost`, this does NOT probe
 * workspace-bound session files or require `gracefulExit`, while still failing
 * closed if another runner occupies the pane or the slot session drifted.
 */
export async function resolveColdContinuationHost(
  vars: SlotVars,
  handle: MachinePauseTerminalRecoveryHandle,
  create: boolean,
): Promise<RunnerParkHostPlan> {
  const rawRunnerId = handle.runnerId.trim();
  const runnerId = rawRunnerId ? normalizeRunner(rawRunnerId) : '';
  if (!runnerId || !isKnownRunner(runnerId)) {
    return { ok: false, reason: `runner '${rawRunnerId || 'unknown'}' is not registered` };
  }
  let slotSession: string;
  try {
    slotSession = await resolveTmuxSession(vars.slotId, vars, { strict: true });
  } catch (error) {
    return {
      ok: false,
      reason: `slot tmux session is unresolvable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (slotSession !== handle.target.session) {
    return {
      ok: false,
      reason: `slot session changed from '${handle.target.session}' to '${slotSession}'; refusing cold continuation`,
    };
  }
  const windowName = coldWindowName(handle);
  if (!windowName) {
    return {
      ok: false,
      reason: `target '${handle.target.target}' names no exact tmux window for cold continuation`,
    };
  }
  const windows = (await listExactTmuxWindows(vars, handle.target.session, windowName)).sort(
    (a, b) => a.windowIndex - b.windowIndex,
  );
  const candidate = windows.find((w) => w.paneId === handle.target.paneId) ?? windows[0];
  if (candidate) {
    const runnersToProbe = new Set([runnerId, ...runnerIdsSafeForUnattributedTermination()]);
    for (const probeRunner of runnersToProbe) {
      const probe = await probeRunnerDescendantPid(vars, candidate.panePid, probeRunner, {
        timeout: 10_000,
      });
      if (probe.state === 'unknown') {
        return {
          ok: false,
          reason: `tmux pane ${candidate.paneId} has an unreadable process tree: ${probe.reason ?? 'unknown'}`,
        };
      }
      if (probe.state === 'present') {
        return {
          ok: false,
          reason: `tmux pane ${candidate.paneId} in ${handle.target.session}:${windowName} is already running '${probeRunner}' (pid ${probe.pid})`,
        };
      }
    }
    return {
      ok: true,
      disposition: 'rehost',
      recoveryHandle: {
        ...handle,
        target: {
          ...handle.target,
          window: windowName,
          pane: null,
          paneId: candidate.paneId,
          target: `${handle.target.session}:${windowName}`,
        },
        capturedAt: new Date().toISOString(),
      },
    };
  }
  if (!create) {
    return { ok: true, disposition: 'rehost', recoveryHandle: handle };
  }
  const ensured = await ensureTmuxWindow(vars, handle.target.session, windowName);
  const created = [...ensured.windows].sort((a, b) => a.windowIndex - b.windowIndex)[0];
  if (!created) {
    return {
      ok: false,
      reason: `tmux window ${handle.target.session}:${windowName} could not be created for cold continuation`,
    };
  }
  return {
    ok: true,
    disposition: 'rehost',
    recoveryHandle: {
      ...handle,
      target: {
        ...handle.target,
        window: windowName,
        pane: null,
        paneId: created.paneId,
        target: `${handle.target.session}:${windowName}`,
      },
      capturedAt: new Date().toISOString(),
    },
  };
}

/**
 * Launch a fresh Tier-2 cold continuation worker turn on the target slot while
 * preserving the existing run ID, branch, PR linkage, and evidence lineage.
 */
export async function launchColdContinuationWorker(options: {
  run: Run;
  record: MachineParkRecord;
  handle: MachinePauseRecoveryHandle;
  continuationPrompt: string;
  vars: SlotVars;
}): Promise<RecoveryProof> {
  const { run, handle, continuationPrompt, vars } = options;
  if (handle.version !== 1) {
    throw new Error(
      `Tier-2 cold continuation via tmux requires a terminal recovery handle (got version ${String(handle.version)})`,
    );
  }
  const runnerId = normalizeRunner(handle.runnerId);
  if (!isKnownRunner(runnerId)) {
    throw new Error(`Runner '${handle.runnerId}' is not registered for cold continuation`);
  }
  await ensureWorkerContinuationReady(vars.slotId, run.id);
  await ensureNodeSupportBundle(vars, handle.runtimeDir ?? '.agent');

  const retainedRole = run.agentContexts?.find((context) => context.id === handle.contextId)?.role;
  const blindBoundary = blindTrialWorkerBoundary(run, retainedRole);
  const launchCmd = buildLaunchCommand(vars, runnerId, handle.model, continuationPrompt, {
    effort: handle.effort ?? undefined,
    safetyTier: handle.safetyTier,
    runtimeDir: handle.runtimeDir,
    taskDir: handle.taskDir,
    taskFile: run.taskFile ?? undefined,
    blindTrialBoundary: blindBoundary,
    modelQuestions: modelQuestionsForRun(run),
    harnessProfileId: explicitPiHarnessProfileForRun(run, runnerId),
  });
  if (!launchCmd) {
    throw new Error(`Runner '${runnerId}' produced no launch command for cold continuation`);
  }

  const command = `${await relaunchShellPrefix(vars, run.id, handle.contextId)}${launchCmd}`;
  const assertSessionCurrent = async () => {
    const session = await resolveTmuxSession(vars.slotId, vars, { strict: true });
    if (session !== handle.target.session) {
      throw new Error(
        `slot session changed from '${handle.target.session}' to '${session}'; refusing cold continuation launch`,
      );
    }
  };
  await respawnTmuxPaneWithCommand(vars, handle.target.paneId, command, {
    preservePaneAfterExit: true,
    blindEnvironment: blindBoundary
      ? blindLaunchEnvironment(vars, runnerId, handle.model)
      : undefined,
    beforeRespawn: assertSessionCurrent,
  });

  const coldSessionId = `cold-${randomUUID()}`;
  return {
    sessionId: coldSessionId,
    live: true,
    acknowledgement: {
      kind: 'structured',
      source: 'cold-continuation',
      reason: `launched fresh Tier-2 cold continuation turn for '${runnerId}' in slot '${vars.slotId}'`,
      turnToken: coldSessionId,
    },
    acceptedAt: new Date().toISOString(),
  };
}
