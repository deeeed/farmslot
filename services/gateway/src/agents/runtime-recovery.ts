// agents/runtime-recovery.ts — reconcile agent contexts with their execution runtime.

import path from 'node:path';

import {
  type AgentContext,
  type AgentContextStatus,
  type AgentContextTarget,
  agentRoleWindow,
  contextIdFor,
  isReviewerAgentRole,
  isTerminalRunStatus,
  isTerminalWorkerSignalStatus,
  primaryRoleForFlow,
  type Run,
  type TmuxWorkerRef,
  type TmuxWorkerRestoreContextResult,
  type TmuxWorkerRestoreParams,
  type TmuxWorkerRestoreResult,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars, resolveProjectRuntimeDir } from '../core/config.js';
import { execOnSlot, type ExecResult } from '../core/exec.js';
import { readSlotRow, SLOT_PHASE_RELEASING } from '../core/index.js';
import {
  DEVSERVER_LOG_WINDOW_NAME,
  resolveTmuxSession,
  respawnTmuxWindowWithCommand,
  shellQuote,
  splitTmuxFields,
  TMUX_WINDOW_RESPAWN_SETTLE_MS,
  tmuxFieldFormat,
  tmuxShellSnippet,
} from '../core/tmux.js';
import { blindTrialWorkerBoundary } from '../evals/blind-git.js';
import { relaunchShellPrefix } from '../evals/trial-recipe-libraries.js';
import { canonicalAgentContextTarget } from '../methods/dispatch/role-target.js';
import { resolveDispatchSafetyTier } from '../methods/dispatch/safety-tier.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { assertRunNotArchiving } from '../run-lifecycle/archive-fence.js';
import {
  blindLaunchEnvironment,
  buildRunnerSessionReloadCommand,
  effectiveModelQuestionsForRun,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
} from '../runners/launch-command.js';
import { reconcileNativeRunAgentRuntime } from '../runners/native/worker-runtime.js';
import {
  type LaunchAckSignalSnapshot,
  readLaunchAckSignalSnapshot,
} from '../runners/prompt-delivery-evidence.js';
import {
  getRunnerObservability,
  normalizeRunner,
  runnerHasDurablePromptHandoff,
  runnerPersistsSessionFiles,
  workerDispatchPrompt,
} from '../runners/registry.js';
import {
  isRunnerAliveUnderPane,
  probeRunnerDescendantPid,
  readPaneProcessStartedAtMs,
  resolveRunnerSessionBinding,
  resolveRunRetainedSessionBinding,
  resumableSessionContentProbeCommand,
  resumableSessionProbeOutcome,
} from '../runners/session-process.js';
import { getRun, listRuns, updateRun, updateRunAgentContexts } from '../runs/store.js';
import { recoveredFixSignalMatches } from '../tasks/worker-signal-context.js';
import { normalizeWorkerSignal, parseStrictIsoMs } from '../tasks/worker-signals.js';

const ACTIVE_CONTEXT_STATUSES: ReadonlySet<AgentContextStatus> = new Set([
  'launching',
  'working',
  'waiting',
  'blocked',
]);

interface TmuxPaneRuntime {
  session: string;
  window: string;
  windowName: string;
  pane: string;
  paneId: string;
  panePid: string;
  cwd: string;
  command: string;
}

interface RuntimeInspection {
  /** `unknown`: a read timed out or failed, which says nothing about the worker. */
  state: 'live' | 'missing' | 'dead' | 'skipped' | 'unknown';
  panes: TmuxPaneRuntime[];
  runnerAlive: boolean;
  detail?: string;
  target?: TmuxWorkerRef;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
}

function activeContext(ctx: AgentContext): boolean {
  return ACTIVE_CONTEXT_STATUSES.has(ctx.status);
}

function primaryContextId(run: Run): string {
  return contextIdFor(primaryRoleForFlow(run.flowType));
}

function stableWindowName(ctx: AgentContext): string | null {
  const stored = ctx.target?.window?.trim();
  if (stored && !/^\d+$/.test(stored)) return stored;
  const roleWindow = agentRoleWindow(ctx.role);
  return roleWindow?.trim() || null;
}

/** How many fields the pane-runtime format asks tmux for. */
const PANE_RUNTIME_FIELDS = 8;

function parseTmuxPaneRuntime(line: string): TmuxPaneRuntime | null {
  const fields = splitTmuxFields(line, PANE_RUNTIME_FIELDS);
  // A row the separator did not split is not a short row to read loosely: it is a
  // row this tmux rendered some other way, and guessing which field is which
  // would bind a run to the wrong pane.
  if (fields.length !== PANE_RUNTIME_FIELDS) return null;
  const [session, window, windowName, pane, paneId, panePid, command, cwd] = fields;
  if (!session || !window || !pane) return null;
  return {
    session,
    window,
    windowName: windowName ?? '',
    pane,
    paneId: paneId ?? '',
    panePid: panePid ?? '',
    command: command ?? '',
    cwd: cwd ?? '',
  };
}

function workerRefFromPane(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  pane: TmuxPaneRuntime,
): TmuxWorkerRef {
  const target = pane.paneId || `${pane.session}:${pane.window}.${pane.pane}`;
  return {
    nodeId: vars.machine,
    session: pane.session,
    window: pane.window,
    ...(pane.windowName ? { windowName: pane.windowName } : {}),
    pane: pane.pane,
    ...(pane.paneId ? { paneId: pane.paneId } : {}),
    target,
  };
}

function agentTargetFromWorkerRef(ref: TmuxWorkerRef): AgentContextTarget {
  return {
    session: ref.session,
    window: ref.windowName ?? ref.window ?? null,
    pane: ref.pane ?? null,
    ...(ref.paneId ? { paneId: ref.paneId } : {}),
    target: ref.windowName ? `${ref.session}:${ref.windowName}` : ref.target,
  };
}

function persistRestoredContext(
  runId: string,
  contextId: string,
  patch: Partial<AgentContext>,
): void {
  const now = new Date().toISOString();
  updateRunAgentContexts(runId, (_currentRun, currentContexts) =>
    currentContexts.map((ctx) =>
      ctx.id === contextId
        ? {
            ...ctx,
            ...patch,
            completedAt: undefined,
            lastSignalAt: now,
            updatedAt: now,
          }
        : ctx,
    ),
  );
}

/** tmux exits 1 for a target that is gone. Any other failure, a timeout's 124 included, proves nothing. */
function tmuxReadUnknown(exitCode: number): boolean {
  return exitCode !== 0 && exitCode !== 1;
}

function tmuxSessionRead(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<ExecResult> {
  return execOnSlot(
    vars,
    tmuxShellSnippet(`has-session -t ${shellQuote(`=${session}`)} 2>/dev/null`),
    { timeout: 3000 },
  );
}

async function tmuxSessionExists(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<boolean> {
  return (await tmuxSessionRead(vars, session)).exitCode === 0;
}

async function tmuxWindowExists(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  windowName: string,
): Promise<boolean> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-windows -t ${shellQuote(`=${session}`)} -F '#{window_name}' 2>/dev/null | grep -Fxq ${shellQuote(windowName)}`,
    ),
    { timeout: 3000 },
  );
  return result.exitCode === 0;
}

/**
 * `rows` counts the lines tmux printed, before parsing and the session and
 * window-name filters; `dropped` says what became of the rows that are not in
 * `panes`, so "rows 1" with no pane names its own reason.
 */
export type TargetPaneRead = {
  exitCode: number;
  stderr: string;
  rows: number;
  dropped: DroppedPaneRows;
  panes: TmuxPaneRuntime[];
};

/**
 * Rows a read printed but did not return. `fields` is the field count of the
 * first unparsable row: a row tmux did not tab-separate as the format asks
 * arrives as one field, which no other failure looks like.
 */
type DroppedPaneRows = {
  unparsable: number;
  fields: number | null;
  otherSession: number;
  otherSessionNames: string[];
  devserverLog: number;
};

const EMPTY_DROPPED: DroppedPaneRows = {
  unparsable: 0,
  fields: null,
  otherSession: 0,
  otherSessionNames: [],
  devserverLog: 0,
};

/**
 * Why a pane read produced nothing: the tmux exit code, its stderr, the rows it
 * printed and what dropped them. Session names are farm-generated and bounded;
 * no row content is included, since a row carries the pane's command and cwd.
 */
export function paneReadDetail(read: TargetPaneRead): string {
  const parts = [`tmux exit ${read.exitCode}`, `rows ${read.rows}`];
  const { unparsable, fields, otherSession, otherSessionNames, devserverLog } = read.dropped;
  if (unparsable) {
    parts.push(`unparsable ${unparsable}${fields === null ? '' : ` (fields ${fields})`}`);
  }
  if (otherSession) {
    const names = otherSessionNames.map((name) => JSON.stringify(name)).join(' ');
    parts.push(`other session ${otherSession}${names ? ` (${names})` : ''}`);
  }
  if (devserverLog) parts.push(`devserver-log ${devserverLog}`);
  if (read.stderr) parts.push(read.stderr);
  return parts.join(', ');
}

/** Bounded: two names are enough to tell a wrong server from a stale session. */
const MAX_REPORTED_SESSION_NAMES = 2;

export function classifyPaneRows(
  lines: string[],
  session: string,
): { panes: TmuxPaneRuntime[]; dropped: DroppedPaneRows } {
  const panes: TmuxPaneRuntime[] = [];
  const dropped: DroppedPaneRows = { ...EMPTY_DROPPED, otherSessionNames: [] };
  for (const line of lines) {
    if (!line.trim()) continue;
    const pane = parseTmuxPaneRuntime(line);
    if (!pane) {
      dropped.unparsable += 1;
      if (dropped.fields === null)
        dropped.fields = splitTmuxFields(line, PANE_RUNTIME_FIELDS).length;
      continue;
    }
    if (pane.session !== session) {
      dropped.otherSession += 1;
      if (
        dropped.otherSessionNames.length < MAX_REPORTED_SESSION_NAMES &&
        !dropped.otherSessionNames.includes(pane.session)
      ) {
        dropped.otherSessionNames.push(pane.session);
      }
      continue;
    }
    if (pane.windowName === DEVSERVER_LOG_WINDOW_NAME) {
      dropped.devserverLog += 1;
      continue;
    }
    panes.push(pane);
  }
  return { panes, dropped };
}

async function readTargetPanes(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  target: string,
): Promise<TargetPaneRead> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      [
        `list-panes -t ${shellQuote(target)} `,
        `-F '${tmuxFieldFormat(
          '#{session_name}',
          '#{window_index}',
          '#{window_name}',
          '#{pane_index}',
          '#{pane_id}',
          '#{pane_pid}',
          '#{pane_current_command}',
          '#{pane_current_path}',
        )}'`,
      ].join(''),
    ),
    { timeout: 3000 },
  );
  // tmux stderr is kept: a failed read used to be indistinguishable from a window
  // with no panes, which reported every transport or server failure as "no panes".
  const stderr = result.stderr.trim();
  // A timed-out or failed read keeps whatever rows it did deliver: reporting `rows 0`
  // for output the execution layer preserved would contradict the diagnostic itself.
  const lines = result.stdout.split('\n');
  const rows = lines.filter((line) => line.trim()).length;
  if (result.exitCode !== 0) {
    return { exitCode: result.exitCode, stderr, rows, dropped: EMPTY_DROPPED, panes: [] };
  }
  const { panes, dropped } = classifyPaneRows(lines, session);
  return { exitCode: 0, stderr, rows, dropped, panes };
}

async function listTargetPanes(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  target: string,
): Promise<TmuxPaneRuntime[]> {
  return (await readTargetPanes(vars, session, target)).panes;
}

async function sessionBindingForContext(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  run: Run,
  ctx: AgentContext,
  paneId?: string | null,
): Promise<{ runnerSessionId: string; runnerSessionPath: string } | null> {
  const runner = ctx.runner ?? run.metrics.runner;
  if (!runner) return null;
  const retained = resolveRunRetainedSessionBinding(run, ctx);
  if (retained.incompleteBinding) return null;
  let saved = retained.binding;
  const normalize = getRunnerObservability(runner)?.normalizeRetainedSessionBinding;
  if (saved && normalize) {
    const normalized = await normalize(vars, {
      sessionId: saved.runnerSessionId,
      sessionPath: saved.runnerSessionPath,
    });
    if (!normalized) return null;
    saved = { runnerSessionId: normalized.sessionId, runnerSessionPath: normalized.sessionPath };
  }
  const exactPane = paneId ?? ctx.target?.paneId;
  // A missing or moved target does not authorize checkout-wide discovery:
  // its newest transcript may belong to a completed reviewer.
  if (!exactPane) return saved;
  const sinceMs = Date.parse(ctx.startedAt ?? run.createdAt);
  const observed = await resolveRunnerSessionBinding(vars, runner, [], {
    sinceMs: Number.isFinite(sinceMs) ? sinceMs : undefined,
    paneId: exactPane,
    slotId: vars.slotId,
    existingPath: saved?.runnerSessionPath,
  });
  if (
    !observed ||
    !saved ||
    (observed.runnerSessionId === saved.runnerSessionId &&
      observed.runnerSessionPath === saved.runnerSessionPath)
  )
    return observed ?? saved;

  // Repair only the old cross-role fallback corruption. A different live
  // process must not overwrite a retained identity and then pass the park guard.
  const capturedAt = Date.parse(ctx.runnerSessionCapturedAt ?? '');
  const reviewerCollision = (run.agentContexts ?? []).some(
    (other) =>
      other.id !== ctx.id &&
      isReviewerAgentRole(other.role) &&
      other.target?.paneId !== exactPane &&
      other.runnerSessionId === retained.binding?.runnerSessionId &&
      other.runnerSessionPath === retained.binding?.runnerSessionPath &&
      Date.parse(other.runnerSessionCapturedAt ?? '') > capturedAt,
  );
  if (
    ctx.role !== primaryRoleForFlow(run.flowType) ||
    exactPane !== ctx.target?.paneId ||
    !reviewerCollision ||
    !Number.isFinite(capturedAt) ||
    !Number.isFinite(sinceMs)
  )
    return saved;
  const processStarted = await readPaneProcessStartedAtMs(vars, exactPane, runner);
  return processStarted !== null && processStarted >= sinceMs && processStarted <= capturedAt
    ? observed
    : saved;
}

async function inspectContextRuntime(run: Run, ctx: AgentContext): Promise<RuntimeInspection> {
  if (!run.slotId) return { state: 'skipped', panes: [], runnerAlive: false, detail: 'no slot' };
  if (!activeContext(ctx)) {
    return { state: 'skipped', panes: [], runnerAlive: false, detail: 'terminal context' };
  }

  const vars = await loadSlotVars(run.slotId);
  const expectedSession = await resolveTmuxSession(run.slotId, vars, { strict: true });
  const session = ctx.target?.session || expectedSession;
  const sessionRead = await tmuxSessionRead(vars, session);
  if (tmuxReadUnknown(sessionRead.exitCode))
    return {
      state: 'unknown',
      panes: [],
      runnerAlive: false,
      detail: `tmux session ${session} could not be read (exit ${sessionRead.exitCode})`,
    };
  if (sessionRead.exitCode !== 0) {
    const binding = await sessionBindingForContext(vars, run, ctx);
    return {
      state: 'missing',
      panes: [],
      runnerAlive: false,
      detail: `tmux session ${session} is missing`,
      runnerSessionId: binding?.runnerSessionId ?? ctx.runnerSessionId ?? null,
      runnerSessionPath: binding?.runnerSessionPath ?? ctx.runnerSessionPath ?? null,
    };
  }

  const windowName = stableWindowName(ctx);
  const target =
    windowName && (await tmuxWindowExists(vars, session, windowName))
      ? `${session}:${windowName}`
      : ctx.target
        ? canonicalAgentContextTarget(ctx.target)
        : session;
  const paneRead = await readTargetPanes(vars, session, target);
  const panes = paneRead.panes;
  if (tmuxReadUnknown(paneRead.exitCode))
    return {
      state: 'unknown',
      panes: [],
      runnerAlive: false,
      detail: `tmux target ${target} could not be read (${paneReadDetail(paneRead)})`,
    };
  if (panes.length === 0) {
    const binding = await sessionBindingForContext(vars, run, ctx);
    return {
      state: 'missing',
      panes: [],
      runnerAlive: false,
      detail: `tmux target ${target} is missing`,
      runnerSessionId: binding?.runnerSessionId ?? ctx.runnerSessionId ?? null,
      runnerSessionPath: binding?.runnerSessionPath ?? ctx.runnerSessionPath ?? null,
    };
  }

  const runner = ctx.runner ?? run.metrics.runner;
  let livePane: TmuxPaneRuntime | undefined;
  let unknownProbe: string | undefined;
  for (const pane of panes) {
    if (!pane.panePid) continue;
    const probe = await probeRunnerDescendantPid(vars, pane.panePid, runner);
    if (probe.state === 'present') {
      livePane = pane;
      break;
    }
    if (probe.state === 'unknown') unknownProbe = probe.reason;
  }
  if (!livePane && unknownProbe)
    return {
      state: 'unknown',
      panes,
      runnerAlive: false,
      detail: `runner under ${target} could not be probed: ${unknownProbe}`,
    };
  const runnerAlive = livePane !== undefined;
  const binding = await sessionBindingForContext(vars, run, ctx, livePane?.paneId);
  const base = {
    panes,
    runnerAlive,
    ...(livePane ? { target: workerRefFromPane(vars, livePane) } : {}),
    runnerSessionId: binding?.runnerSessionId ?? ctx.runnerSessionId ?? null,
    runnerSessionPath: binding?.runnerSessionPath ?? ctx.runnerSessionPath ?? null,
  };
  if (!runnerAlive && runner) {
    return { ...base, state: 'dead', detail: `runner ${runner} is not alive under ${target}` };
  }
  return { ...base, state: 'live' };
}

function targetForRestoredWindow(
  session: string,
  ctx: AgentContext,
  run: Run,
): { windowName: string; target: string } {
  const windowName =
    stableWindowName(ctx) ?? agentRoleWindow(primaryRoleForFlow(run.flowType)) ?? 'worker';
  return { windowName, target: `${session}:${windowName}` };
}

async function ensureRestoredWindow(run: Run, ctx: AgentContext): Promise<TmuxWorkerRef> {
  if (!run.slotId) throw new Error(`Run ${run.id} has no slot`);
  const vars = await loadSlotVars(run.slotId);
  const session =
    ctx.target?.session || (await resolveTmuxSession(run.slotId, vars, { strict: true }));
  if (!(await tmuxSessionExists(vars, session))) {
    const created = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `new-session -d -s ${shellQuote(session)} -c ${shellQuote(vars.remoteRepo)}`,
      ),
    );
    if (created.exitCode !== 0) {
      throw new Error(
        `Failed to recreate tmux session ${session}: ${created.stderr || created.stdout || `exit ${created.exitCode}`}`,
      );
    }
  }
  const { windowName, target } = targetForRestoredWindow(session, ctx, run);
  if (!(await tmuxWindowExists(vars, session, windowName))) {
    const result = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `new-window -d -t ${shellQuote(`=${session}`)} -n ${shellQuote(windowName)} -c ${shellQuote(vars.remoteRepo)}`,
      ),
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to recreate tmux window ${target}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, TMUX_WINDOW_RESPAWN_SETTLE_MS));
  }
  const read = await readTargetPanes(vars, session, target);
  if (read.panes.length === 0) {
    throw new Error(`Restored tmux window ${target} has no panes (${paneReadDetail(read)})`);
  }
  return workerRefFromPane(vars, read.panes[0]!);
}

async function waitForRunnerAliveInTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  target: string,
  runner: string,
): Promise<TmuxPaneRuntime | null> {
  const deadline = Date.now() + 5000;
  while (Date.now() <= deadline) {
    const panes = await listTargetPanes(vars, session, target);
    for (const pane of panes) {
      if (!pane.panePid) continue;
      if (await isRunnerAliveUnderPane(vars, pane.panePid, runner)) return pane;
    }
    await new Promise((resolve) => setTimeout(resolve, TMUX_WINDOW_RESPAWN_SETTLE_MS));
  }
  return null;
}

function statusAfterInspection(
  run: Run,
  ctx: AgentContext,
  inspection: RuntimeInspection,
): AgentContextStatus {
  if (inspection.state === 'live') return ctx.status === 'launching' ? 'working' : ctx.status;
  if (inspection.state === 'skipped' || inspection.state === 'unknown') return ctx.status;
  if (ctx.id === primaryContextId(run)) return 'blocked';
  return 'failed';
}

export async function reconcileRunAgentRuntime(run: Run): Promise<void> {
  await reconcileNativeRunAgentRuntime(run);
  if (run.transport !== 'native') await reconcileTmuxRunAgentRuntime(run);
}

/** A worker signal written at or after this attempt's marker; an older one is an earlier attempt's. */
export function signalFromAttempt(
  snapshot: LaunchAckSignalSnapshot | null,
  sinceMs: number,
): boolean {
  if (!snapshot?.raw) return false;
  try {
    const normalized = normalizeWorkerSignal(JSON.parse(snapshot.raw));
    const signalAt = normalized.ok ? parseStrictIsoMs(normalized.signal.timestamp) : null;
    return signalAt !== null && signalAt >= sinceMs;
  } catch {
    // Mid-write: only a later read can say.
    return false;
  }
}

/**
 * The runner's own record that an interrupted DISPATCH's prompt arrived. The attempt's node-clock
 * stamp is the lower bound, since the node dates the evidence. A context without one (an older
 * gateway, an unreadable clock) waited for a session file before its prompt, so the gateway stamp
 * bounds it: ignoring its evidence would send finished work out again. A signal in the task's own
 * file counts, as the lost in-memory send would see it.
 */
export async function dispatchPromptHandoffProven(
  run: Run,
  worker: AgentContext,
): Promise<boolean> {
  const runner = worker.runner ?? run.metrics.runner;
  const sinceMs =
    worker.promptDeliveryNodeClockMs ?? Date.parse(worker.promptDeliveryStartedAt ?? '');
  if (!run.slotId || !runner || !worker.target || !worker.taskFile || !Number.isFinite(sinceMs))
    return false;
  const vars = await loadSlotVars(run.slotId);
  const prompt = await workerDispatchPrompt(
    vars,
    runner,
    { taskFile: worker.taskFile, taskDir: path.posix.dirname(worker.taskFile) },
    { materialize: false },
  );
  const signal = worker.signalFile
    ? await readLaunchAckSignalSnapshot(vars, worker.signalFile)
    : null;
  const handoff = await runnerHasDurablePromptHandoff(
    vars,
    canonicalAgentContextTarget(worker.target),
    runner,
    prompt,
    sinceMs,
    {
      launchAckSignalPath: worker.signalFile,
      launchAckBaseline: signal,
      acceptExistingLaunchAck: signalFromAttempt(signal, sinceMs),
      requirePromptDigest: true,
    },
  );
  return handoff.accepted;
}

/**
 * A review-fix pass whose own signal reports its attempt finished, by the rule REVIEW's fix
 * recovery uses to adopt it. Only that owner consumes a terminal signal from an exited worker.
 */
async function fixPassSignalIsTerminal(run: Run, ctx: AgentContext): Promise<boolean> {
  if (ctx.role !== 'review-fix' || !run.slotId || !ctx.signalFile) return false;
  const snapshot = await readLaunchAckSignalSnapshot(
    await loadSlotVars(run.slotId),
    ctx.signalFile,
  );
  if (!snapshot?.raw) return false;
  try {
    const normalized = normalizeWorkerSignal(JSON.parse(snapshot.raw));
    if (!normalized.ok || !isTerminalWorkerSignalStatus(normalized.signal.status)) return false;
    return recoveredFixSignalMatches(normalized.signal, ctx);
  } catch {
    // Mid-write: not proof the attempt finished.
    return false;
  }
}

async function reconcileTmuxRunAgentRuntime(run: Run): Promise<TmuxWorkerRestoreResult> {
  const contexts = run.agentContexts ?? [];
  if (!run.slotId || contexts.length === 0) {
    return { slotId: run.slotId ?? '', runId: run.id, restored: false, contexts: [] };
  }

  const results: TmuxWorkerRestoreContextResult[] = [];
  const patches = new Map<string, Partial<AgentContext>>();
  for (const ctx of contexts) {
    if (ctx.nativeSession || ctx.nativeSessionOwner) continue;
    let inspection = await inspectContextRuntime(run, ctx);
    // A fix worker that finished its attempt exits by design, possibly while the gateway was
    // down. Its terminal signal, read by REVIEW's fix recovery, settles the pass; a missing
    // process does not make that attempt a failure.
    if (
      (inspection.state === 'dead' || inspection.state === 'missing') &&
      statusAfterInspection(run, ctx, inspection) === 'failed' &&
      (await fixPassSignalIsTerminal(run, ctx))
    )
      inspection = { ...inspection, state: 'skipped', detail: 'runner exited after its signal' };
    const nextStatus = statusAfterInspection(run, ctx, inspection);
    const observed = inspection.state !== 'skipped' && inspection.state !== 'unknown';
    const now = new Date().toISOString();
    const patch: Partial<AgentContext> = {
      status: nextStatus,
      ...(inspection.runnerSessionId !== undefined
        ? { runnerSessionId: inspection.runnerSessionId }
        : {}),
      ...(inspection.runnerSessionPath !== undefined
        ? { runnerSessionPath: inspection.runnerSessionPath }
        : {}),
      // Recover a missing pane id only from the pane whose runner was proven live.
      ...(!ctx.target?.paneId && inspection.target
        ? { target: agentTargetFromWorkerRef(inspection.target) }
        : {}),
      ...(observed ? { lastSignalAt: now, updatedAt: now } : {}),
      ...(!observed
        ? {}
        : nextStatus === 'failed' || nextStatus === 'blocked'
          ? { completedAt: now }
          : { completedAt: undefined }),
    };
    const changed =
      patch.status !== ctx.status ||
      patch.runnerSessionId !== undefined ||
      patch.runnerSessionPath !== undefined ||
      patch.target !== undefined ||
      ('completedAt' in patch && patch.completedAt !== ctx.completedAt);
    if (changed) patches.set(ctx.id, patch);
    results.push({
      contextId: ctx.id,
      role: ctx.role,
      status: inspection.state === 'unknown' ? 'skipped' : inspection.state,
      ...(inspection.target ? { target: inspection.target } : {}),
      ...(inspection.runnerSessionId !== undefined
        ? { runnerSessionId: inspection.runnerSessionId }
        : {}),
      ...(inspection.runnerSessionPath !== undefined
        ? { runnerSessionPath: inspection.runnerSessionPath }
        : {}),
      ...(inspection.detail ? { detail: inspection.detail } : {}),
    });
  }

  if (patches.size > 0) {
    const updated = updateRunAgentContexts(run.id, (_currentRun, currentContexts) =>
      currentContexts.map((ctx) =>
        patches.has(ctx.id) ? { ...ctx, ...patches.get(ctx.id)! } : ctx,
      ),
    );
    const primary = contexts.find((ctx) => ctx.id === primaryContextId(run));
    const patch = primary && patches.get(primary.id);
    if (
      primary?.runnerSessionId &&
      patch?.runnerSessionId &&
      patch.runnerSessionPath &&
      patch.runnerSessionId !== primary.runnerSessionId &&
      updated.metrics.runnerSessionId === primary.runnerSessionId &&
      updated.metrics.runnerSessionPath === primary.runnerSessionPath
    ) {
      updateRun(run.id, {
        metrics: {
          ...updated.metrics,
          runnerSessionId: patch.runnerSessionId,
          runnerSessionPath: patch.runnerSessionPath,
        },
      });
    }
  }
  return { slotId: run.slotId, runId: run.id, restored: false, contexts: results };
}

/**
 * Checked right before a reload relaunches a conversation. The awaits before it
 * (remote setup) leave room for a release to start, or for the run's archive to
 * finish and dispatch to hand the slot to another run, whose role window the
 * respawn would take over.
 */
export async function assertReloadStillOwnsSlot(
  runId: string,
  slotId: string,
  entrySlotEpoch: unknown,
): Promise<void> {
  const slot = await readSlotRow(slotId);
  const run = getRun(runId);
  if (
    !run ||
    isTerminalRunStatus(run.status) ||
    run.slotId !== slotId ||
    slot?.current_run_id !== runId ||
    slot.slot_epoch !== entrySlotEpoch ||
    slot.phase === SLOT_PHASE_RELEASING
  )
    throw new Error(
      `Slot ${slotId} no longer belongs to run ${runId}; its session was not reloaded`,
    );
  assertRunNotArchiving(runId);
}

export async function restoreTmuxWorker(
  params: TmuxWorkerRestoreParams,
): Promise<TmuxWorkerRestoreResult> {
  const run =
    params.runId && params.runId.trim()
      ? getRun(params.runId.trim())
      : listRuns({ active: true, sort: 'newest', limit: Number.MAX_SAFE_INTEGER }).runs.find(
          (candidate) => candidate.slotId === params.slotId,
        );
  if (!run) throw new Error(`No active run found for slot ${params.slotId}`);
  if (run.transport === 'native') throw new Error('Use native session recovery for this run');
  if (run.slotId !== params.slotId) {
    throw new Error(`Run ${run.id} is on slot ${run.slotId}, not ${params.slotId}`);
  }
  if (params.mode !== 'restore-window' && params.mode !== 'reload-session') {
    return reconcileTmuxRunAgentRuntime(run);
  }
  assertRunNotArchiving(run.id);
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is terminal (${run.status}); restore a live run instead`);
  }

  const contexts = run.agentContexts ?? [];
  const selected =
    (params.contextId
      ? contexts.find((ctx) => ctx.id === params.contextId)
      : (contexts.find((ctx) => ctx.id === primaryContextId(run)) ?? contexts[0])) ?? null;
  if (!selected) throw new Error(`Run ${run.id} has no agent context to restore`);
  if (selected.nativeSession || selected.nativeSessionOwner)
    throw new Error('Use native session recovery for this review context');
  if (!activeContext(selected)) {
    throw new Error(
      `Agent context ${selected.id} is terminal (${selected.status}); restore a live context instead`,
    );
  }

  const ref = await ensureRestoredWindow(run, selected);
  const nextTarget = agentTargetFromWorkerRef(ref);
  const vars = await loadSlotVars(params.slotId);
  const binding = await sessionBindingForContext(vars, run, selected, ref.paneId);
  const runner = normalizeRunner(selected.runner ?? run.metrics.runner);
  if (params.mode === 'reload-session') {
    const entrySlotEpoch = (await readSlotRow(params.slotId))?.slot_epoch;
    const existing = await inspectContextRuntime(run, selected);
    if (existing.runnerAlive) {
      const liveTarget = existing.target ?? ref;
      persistRestoredContext(run.id, selected.id, {
        status: 'working',
        target: agentTargetFromWorkerRef(liveTarget),
        runnerSessionId: existing.runnerSessionId ?? binding?.runnerSessionId ?? null,
        runnerSessionPath: existing.runnerSessionPath ?? binding?.runnerSessionPath ?? null,
      });
      return {
        slotId: params.slotId,
        runId: run.id,
        restored: false,
        contexts: [
          {
            contextId: selected.id,
            role: selected.role,
            status: 'live',
            target: liveTarget,
            runnerSessionId: existing.runnerSessionId ?? binding?.runnerSessionId ?? null,
            runnerSessionPath: existing.runnerSessionPath ?? binding?.runnerSessionPath ?? null,
            detail: `Worker ${runner} is already running; no session reload was needed.`,
          },
        ],
      };
    }
    if (!runnerPersistsSessionFiles(runner)) {
      throw new Error(
        `Runner '${runner}' does not persist resumable sessions; only the tmux window can be restored`,
      );
    }
    const sessionBinding = binding ?? (await sessionBindingForContext(vars, run, selected));
    if (!sessionBinding?.runnerSessionId) {
      throw new Error(`No persisted ${runner} session found for agent context ${selected.id}`);
    }
    const projectVars = await loadProjectVars(run.project);
    const runtimeDir = await resolveProjectRuntimeDir(run.project);
    await ensureNodeSupportBundle(vars, runtimeDir, { projectVars });
    const safetyTier = resolveDispatchSafetyTier({
      runTier: run.safetyTier,
      projectDefaultRaw: projectVars.projectJson.default_safety_tier,
    });
    // A runner handed a path to a transcript that is gone or empty does not
    // fail: pi opens a new conversation at that path, the liveness check below
    // sees a live process, and the reload is reported as the old session
    // restored — with none of its work in it. Prove the state is there first.
    if (sessionBinding.runnerSessionPath) {
      const saved = await execOnSlot(
        vars,
        resumableSessionContentProbeCommand(sessionBinding.runnerSessionPath),
        { timeout: 15_000 },
      );
      const outcome = resumableSessionProbeOutcome(saved);
      if (outcome === 'absent')
        throw new Error(
          `Cannot reload ${runner} session ${sessionBinding.runnerSessionId}: its saved session at ${sessionBinding.runnerSessionPath} is missing, unreadable or empty. Restore the transcript before reloading; launching here would start a new conversation and report it as the old one.`,
        );
      if (outcome === 'unavailable')
        throw new Error(
          `Cannot verify the saved ${runner} session at ${sessionBinding.runnerSessionPath} on ${params.slotId}: the probe exited ${saved.exitCode}${saved.stderr?.trim() ? ` (${saved.stderr.trim().slice(0, 200)})` : ''}. The session binding is unchanged; retry the reload.`,
        );
    }
    const blindTrialBoundary = blindTrialWorkerBoundary(run, selected.role);
    const launchCommand = `${await relaunchShellPrefix(vars, run.id, selected.id)}${buildRunnerSessionReloadCommand(
      vars,
      runner,
      selected.model ?? run.metrics.model,
      sessionBinding.runnerSessionId,
      {
        sessionPath: sessionBinding.runnerSessionPath,
        effort: run.effort,
        runtimeDir,
        safetyTier,
        modelQuestions: modelQuestionsForRun(run),
        harnessProfileId: explicitPiHarnessProfileForRun(run, runner),
        taskDir: run.taskFile ? path.posix.dirname(run.taskFile) : undefined,
        blindTrialBoundary,
      },
    )}`;
    await respawnTmuxWindowWithCommand(vars, nextTarget.target, launchCommand, {
      // Retained review panes preserve the exact runner transcript just like a
      // freshly launched review pane; later cleanup owns their teardown.
      preserveWindowAfterExit: true,
      blindEnvironment: blindTrialBoundary
        ? blindLaunchEnvironment(vars, runner, selected.model ?? run.metrics.model)
        : undefined,
      beforeRespawn: () => assertReloadStillOwnsSlot(run.id, params.slotId, entrySlotEpoch),
      // A blind resend after a lost reply would skip the ownership check
      // and could kill the worker of a run that took the slot meanwhile.
      noRetry: true,
    });
    await new Promise((resolve) => setTimeout(resolve, TMUX_WINDOW_RESPAWN_SETTLE_MS));
    const livePane = await waitForRunnerAliveInTarget(vars, ref.session, nextTarget.target, runner);
    if (!livePane) {
      throw new Error(
        `Reloaded ${runner} session ${sessionBinding.runnerSessionId}, but no runner process became live`,
      );
    }
    const liveRef = workerRefFromPane(vars, livePane);
    persistRestoredContext(run.id, selected.id, {
      status: 'working',
      target: agentTargetFromWorkerRef(liveRef),
      modelQuestions: effectiveModelQuestionsForRun(run),
      runnerSessionId: sessionBinding.runnerSessionId,
      runnerSessionPath: sessionBinding.runnerSessionPath,
    });
    return {
      slotId: params.slotId,
      runId: run.id,
      restored: true,
      contexts: [
        {
          contextId: selected.id,
          role: selected.role,
          status: 'reloaded-session',
          target: liveRef,
          runnerSessionId: sessionBinding.runnerSessionId,
          runnerSessionPath: sessionBinding.runnerSessionPath,
          detail: `Reloaded ${runner} session ${sessionBinding.runnerSessionId}.`,
        },
      ],
    };
  }
  const restoredInspection = await inspectContextRuntime(run, { ...selected, target: nextTarget });
  persistRestoredContext(run.id, selected.id, {
    status: restoredInspection.runnerAlive ? 'working' : 'waiting',
    target: nextTarget,
    runnerSessionId:
      restoredInspection.runnerSessionId ??
      binding?.runnerSessionId ??
      selected.runnerSessionId ??
      null,
    runnerSessionPath:
      restoredInspection.runnerSessionPath ??
      binding?.runnerSessionPath ??
      selected.runnerSessionPath ??
      null,
  });
  return {
    slotId: params.slotId,
    runId: run.id,
    restored: true,
    contexts: [
      {
        contextId: selected.id,
        role: selected.role,
        status: 'restored-window',
        target: ref,
        runnerSessionId: binding?.runnerSessionId ?? selected.runnerSessionId ?? null,
        runnerSessionPath: binding?.runnerSessionPath ?? selected.runnerSessionPath ?? null,
        detail: 'Restored tmux window; runner process was not auto-replayed.',
      },
    ],
  };
}
