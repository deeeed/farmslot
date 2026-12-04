// run-monitor.ts — Per-run monitoring: violation detection, nudge sending, decision creation
// Ported from farm-monitor skill logic to be gateway-resident and persistent.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type AgentContext,
  type AgentRole,
  Events,
  FLOW_STEPS,
  type FlowType,
  interactiveHandoffDecisionActions,
  isArtifactOnlyScriptedCommandRun,
  isLightweightInteractiveDevRun,
  isTerminalRunStatus,
  type MonitorSnapshot,
  type MonitorViolation,
  parseInteractiveHandoffTimeoutMinutes,
  PipelineSteps,
  primaryRoleForFlow,
  type Run,
  type RunDecision,
  type RunMonitorState,
  type RunStep,
  type WorkerSignal,
  type WorkerSignalProbeResult,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { resolveAgentTarget, selectAgentContext } from '../agents/contexts.js';
import {
  getOrchestratorTaskRoot,
  loadProjectVars,
  loadSlotVars,
  type RawProjectJson,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
} from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { shellQuote, tmuxShellSnippet } from '../core/tmux.js';
import { isArtifactOnlyRun } from '../run-completion/orchestrator.js';
import {
  nativeWorkerLiveStatus,
  readNativeWorkerSnapshot,
  sendNativeWorkerInstruction,
} from '../runners/native/worker-control.js';
import {
  classifyMonitorProgress,
  evaluateMonitorStuckForRunner,
  shouldDeliverStuckNudge,
} from '../runners/observability-progress.js';
import { paneOpenQuestion } from '../runners/pane-state-script.js';
import {
  detectRunnerLaunchBlocker,
  getRunnerObservability,
  getRunnerSessionUsageProvider,
  readRunnerActivityFromObservability,
  readRunnerBackgroundWorkState,
  readRunnerTurnState,
  runnerLineLooksWaiting,
  runnerSupportsNativeTaskReuse,
  runnerSupportsTmuxNudgesForLaunch,
  runnerTmuxNudgeUnsupportedDescription,
  sendRunnerInstructionSafely,
  sendRunnerInstructionWithOutcome,
  stripRunnerNoise,
} from '../runners/registry.js';
import { readRunProgress, runDecisionWaitingStatus } from '../runners/run-progress.js';
import { RunnerExecutionError } from '../runners/runner-execution-error.js';
import {
  probeRunnerDescendantPid,
  resolveRunnerSessionForRun,
  resolveRunRetainedSessionBinding,
  retainedSessionSendOption,
} from '../runners/session-process.js';
import { getRun, persistRunNow, updateRun, updateRunStep } from '../runs/store.js';
import { onWorkerSignal, resolveContextFilePath } from '../tasks/watcher.js';
import {
  isTerminalWorkerSignal,
  normalizeWorkerSignal,
  parseStrictIsoMs,
  signalFreshAfterAll,
  signalNewerThanRecorded,
} from '../tasks/worker-signals.js';
import {
  artifactContractWorkerInstruction,
  artifactTerminalCommandForSignal,
  loadTerminalContractForRun,
  validateTerminalSignalArtifacts,
} from '../tasks/worker-terminal-contract.js';

import {
  advanceBudgetDelivery,
  budgetDeliveryDecision,
  type BudgetDeliveryEvent,
  type BudgetDeliveryState,
  budgetGuardSettled,
  initialBudgetDeliveryState,
  MAX_BUDGET_NUDGE_ATTEMPTS,
  MAX_BUDGET_NUDGE_DEFERRAL_MS,
} from './budget-delivery-state.js';
import {
  type BudgetUsageSampleResult,
  type BudgetUsageSampleState,
  captureBudgetUsageBaselinePin,
  emptyBudgetUsageSampleState,
  sampleBudgetUsage,
} from './budget-usage-sample.js';
import { pendingDecisionForRun } from './decision-projection.js';
import {
  buildUsageBudgetNudgeMessage,
  evaluateFlowUsageBudget,
  FLOW_USAGE_BUDGET_DEFAULTS,
  formatUsageBudgetMessage,
  hasUsageBudget,
} from './flow-usage-budget.js';
import { operatorWaitDurationMs } from './operator-wait.js';
import { reportRunnerProgressWarning } from './progress-warning.js';
import {
  nativePendingRequestText,
  trackOpenQuestion,
  WORKER_QUESTION_CLOSED_ACTION,
  WORKER_QUESTION_RESUME_ACTION,
  workerQuestionHandoffDescription,
} from './worker-question.js';

type BroadcastFn = (event: string, payload: unknown) => void;

let broadcastFn: BroadcastFn = () => {};

/**
 * Clients see structured runner progress at minute resolution, so announce a
 * persisted progress time only when it moves into a later minute.
 */
export function structuredProgressMovedMinute(previous: string | undefined, next: string): boolean {
  const minute = (iso: string | undefined) => (iso ? Math.floor(Date.parse(iso) / 60_000) : NaN);
  return !(minute(next) <= minute(previous));
}

/**
 * The monitor step's last progress is the worker's structured progress, from
 * this attempt only: a timestamp restored from before a re-entry is not. Minute
 * precision against the step's own value, so a re-entered step takes the first
 * real event and a busy worker writes at most once a minute.
 */
export function mirrorMonitorStepProgress(run: Run, structuredProgressAt: string): void {
  const step = run.steps.find((candidate) => candidate.name === PipelineSteps.MONITOR);
  if (step?.status !== 'running') return;
  if (step.startedAt && structuredProgressAt < step.startedAt) return;
  if (!structuredProgressMovedMinute(step.lastProgressAt, structuredProgressAt)) return;
  updateRunStep(run.id, PipelineSteps.MONITOR, { lastProgressAt: structuredProgressAt });
}

export function initRunMonitor(broadcast: BroadcastFn): void {
  broadcastFn = broadcast;
}

// ─── Config defaults (overridable via project.json monitoring section) ───

interface MonitorConfig {
  pollIntervalMs: number;
  stuckTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  maxNudges: number;
  /** Soft turn ceiling (null = no budget for this flow). */
  maxTurns: number | null;
  /** Soft total-token ceiling (null = no budget for this flow). */
  maxTotalTokens: number | null;
}

const DEFAULT_CONFIG: MonitorConfig = {
  pollIntervalMs: 60_000, // 1 min — fallback for missed SIGNAL.json push events
  stuckTimeoutMs: 20 * 60_000, // 20 min
  idleTimeoutMs: 15 * 60_000, // 15 min
  totalTimeoutMs: 90 * 60_000, // 90 min
  maxNudges: 5,
  maxTurns: null,
  maxTotalTokens: null,
};

function readNumericMonitorField(
  value: unknown,
  field: string,
  fallback: number,
  project: string,
  options?: { allowZero?: boolean },
): number {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  const minOk = options?.allowZero ? n >= 0 : n > 0;
  if (!Number.isFinite(n) || !minOk) {
    console.warn(
      `[run-monitor] ignoring invalid monitoring.${field}=${JSON.stringify(value)} for ${project}; using default ${fallback}`,
    );
    return fallback;
  }
  return n;
}

type MonitoringSection = NonNullable<RawProjectJson['monitoring']>;

/**
 * Resolve monitor thresholds from the raw project `monitoring` section, applying
 * per-flow overrides. Total/stuck timeouts fall back to the project value, then
 * the built-in default. Turn/token soft budgets fall back to
 * {@link FLOW_USAGE_BUDGET_DEFAULTS} for mechanical flows when unset.
 * Pure — no I/O — so config-loader tests can exercise it directly.
 */
export function resolveMonitorConfig(
  monitoring: MonitoringSection | undefined,
  project: string,
  flowType?: FlowType,
): MonitorConfig {
  const flowDefaults = flowType ? FLOW_USAGE_BUDGET_DEFAULTS[flowType] : undefined;
  if (!monitoring) {
    return {
      ...DEFAULT_CONFIG,
      maxTurns: flowDefaults?.maxTurns ?? null,
      maxTotalTokens: flowDefaults?.maxTotalTokens ?? null,
    };
  }
  const flow = flowType ? monitoring.flows?.[flowType] : undefined;
  const flowLabel = (field: string): string => (flowType ? `flows.${flowType}.${field}` : field);

  const projectStuckMin = readNumericMonitorField(
    monitoring.stuck_timeout_min,
    'stuck_timeout_min',
    20,
    project,
  );
  const projectTotalMin = readNumericMonitorField(
    monitoring.total_timeout_min,
    'total_timeout_min',
    90,
    project,
  );

  return {
    pollIntervalMs:
      readNumericMonitorField(monitoring.poll_interval_min, 'poll_interval_min', 1, project) *
      60_000,
    stuckTimeoutMs:
      readNumericMonitorField(
        flow?.stuck_timeout_min,
        flowLabel('stuck_timeout_min'),
        projectStuckMin,
        project,
      ) * 60_000,
    idleTimeoutMs:
      readNumericMonitorField(monitoring.idle_timeout_min, 'idle_timeout_min', 15, project) *
      60_000,
    totalTimeoutMs:
      readNumericMonitorField(
        flow?.total_timeout_min,
        flowLabel('total_timeout_min'),
        projectTotalMin,
        project,
      ) * 60_000,
    // max_nudges=0 is a legitimate "escalate immediately, no nudges" config.
    maxNudges: readNumericMonitorField(monitoring.max_nudges, 'max_nudges', 5, project, {
      allowZero: true,
    }),
    maxTurns: readOptionalBudgetField(
      flow?.max_turns,
      flowLabel('max_turns'),
      flowDefaults?.maxTurns ?? null,
      project,
    ),
    maxTotalTokens: readOptionalBudgetField(
      flow?.max_total_tokens,
      flowLabel('max_total_tokens'),
      flowDefaults?.maxTotalTokens ?? null,
      project,
    ),
  };
}

/** Positive integer budget ceiling, or fallback (null = no budget). Invalid values warn and fall back. */
function readOptionalBudgetField(
  value: unknown,
  field: string,
  fallback: number | null,
  project: string,
): number | null {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  // Require a positive integer — fractions like 0.5 must not floor to 0 and
  // silently disable built-in budgets.
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    console.warn(
      `[run-monitor] ignoring invalid monitoring.${field}=${JSON.stringify(value)} for ${project}; using ${fallback ?? 'no budget'}`,
    );
    return fallback;
  }
  return n;
}

async function loadMonitorConfig(project: string, flowType?: FlowType): Promise<MonitorConfig> {
  try {
    const pv = await loadProjectVars(project);
    return resolveMonitorConfig(pv.projectJson.monitoring, project, flowType);
  } catch (err) {
    console.warn(
      `[run-monitor] failed to load monitor config for ${project}: ${(err as Error).message}`,
    );
    // Keep flow-aware built-in budgets (e.g. update-branch) even when project.json
    // cannot be loaded — DEFAULT_CONFIG alone would silently disable the guard.
    return resolveMonitorConfig(undefined, project, flowType);
  }
}

/**
 * Pin budget accounting to the retained transcript's EOF before a warm task is
 * delivered, so the child run is charged only for bytes it appends. A configured
 * budget fails the warm handoff closed when that pin cannot be taken; the caller may
 * safely fall back to a fresh, absolute-count session.
 */
export async function prepareWarmBudgetBaselineForHandoff(
  runId: string,
  slotId: string,
): Promise<'not-required' | 'captured' | 'unavailable'> {
  const run = getRun(runId);
  if (!run) return 'unavailable';
  // Native accounting is reported explicitly unavailable by the monitor until the
  // structured usage contract is implemented; there is no tmux transcript to pin.
  if (run.transport === 'native') return 'not-required';
  const config = await loadMonitorConfig(run.project, run.flowType);
  if (!hasUsageBudget(config)) return 'not-required';
  if (!getRunnerSessionUsageProvider(run.metrics.runner)) return 'not-required';

  try {
    const parent = run.parentRunId ? getRun(run.parentRunId) : undefined;
    const parentContext = parent
      ? selectAgentContext(parent, { role: primaryRoleForFlow(parent.flowType) })
      : undefined;
    const runnerSessionPath =
      parentContext?.runnerSessionPath ??
      parent?.metrics.runnerSessionPath ??
      run.metrics.runnerSessionPath ??
      null;
    if (!runnerSessionPath) return 'unavailable';

    const baselineUsage = await captureBudgetUsageBaselinePin({
      vars: await loadSlotVars(slotId),
      runner: run.metrics.runner,
      runnerSessionPath,
    });
    if (!baselineUsage) {
      console.warn(
        `[run-monitor] run ${runId.slice(0, 8)} — warm budget baseline unavailable for retained transcript ${runnerSessionPath}`,
      );
      return 'unavailable';
    }
    const now = new Date().toISOString();
    const current = getRun(runId);
    if (!current) return 'unavailable';
    updateRun(runId, {
      monitorState: {
        nudgeCount: current.metrics.nudgeCount,
        lastPollAt: now,
        startedAt: current.monitorState?.startedAt ?? now,
        budgetWindowId: randomUUID(),
        lastPaneHash: current.monitorState?.lastPaneHash,
        lastStructuredProgressAt: current.monitorState?.lastStructuredProgressAt,
        // A fresh baseline opens a new accounting window, so the warn-once latch and
        // spent delivery attempts reset with it. Carrying them over from a previous
        // handoff on the same run would make the new window unable to warn at all.
        budgetWarned: false,
        budgetNudgeSent: false,
        budgetNudgeAttempts: 0,
        budgetUsage: baselineUsage,
      },
    });
    // Flush before the caller delivers the warm prompt. Run writes are normally
    // persisted in the background; a crash in that window would lose the baseline and
    // the recovered run would charge the parent's history to this run.
    const persisted = getRun(runId);
    if (persisted) await persistRunNow(persisted, 'warm-budget-baseline');
    return 'captured';
  } catch (err) {
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — warm budget baseline capture failed: ${(err as Error).message}`,
    );
    return 'unavailable';
  }
}

// ─── Monitor state (in-memory per run) ───

interface MonitorState {
  lastPaneHash: string;
  lastPaneChangeAt: number;
  /** Last time runner observability proved the turn was still making progress. */
  lastStructuredProgressAt: number;
  lastStepCount: number;
  startedAt: number;
  operatorWaitMs: number;
  operatorResumedAt: number;
  /** Stable across monitor takeover and timeout extensions. */
  budgetWindowId: string;
  /** The soft-budget guard's delivery state — see budget-delivery-state.ts. */
  delivery: BudgetDeliveryState;
  /** Runner id the guard's current verdict was reached about. */
  budgetRunnerId?: string | null;
  /** Incremental transcript sample for soft turn/token budgets. */
  budgetUsage: BudgetUsageSampleState;
  /** A worker question seen on consecutive polls (see trackOpenQuestion). */
  openQuestion?: { text: string; polls: number };
}

/** The worker's inactivity window starts at its last structured progress or operator resume. */
function inactivityStartMs(state: MonitorState): number {
  return Math.max(state.lastStructuredProgressAt, state.operatorResumedAt);
}

/**
 * Fold a pre-increment run's baseline subtraction into its counters.
 *
 * Those runs persisted an absolute session total alongside the parent total the old
 * guard subtracted from it. Restoring the raw total would charge the parent's history
 * on the first poll after restart — the false breach this guard exists to prevent.
 */
export function migrateLegacyBudgetUsage(persisted?: {
  turns?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreation?: number;
  cacheRead?: number;
  baselineTurns?: number;
  baselineTotalTokens?: number;
  lastCumulative?: { input: number; output: number; cacheRead: number; total: number };
}): {
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  lastCumulative: { input: number; output: number; cacheRead: number; total: number };
} {
  const persistedTotal = persisted?.totalTokens ?? 0;
  const baselineTotal = persisted?.baselineTotalTokens ?? 0;
  const migratedTotal = Math.max(0, persistedTotal - baselineTotal);
  // Only a state carrying a baseline needs rewriting; anything else is already in the
  // increment form and keeps its exact component split.
  const rewriteComponents = baselineTotal > 0;
  return {
    turns: Math.max(0, (persisted?.turns ?? 0) - (persisted?.baselineTurns ?? 0)),
    totalTokens: migratedTotal,
    // A runner that recomputes its total from the component counters (claude) would
    // otherwise rebuild the parent-inclusive figure on its very next record and breach
    // immediately. The old state has no component breakdown of the baseline, so the
    // migrated total is carried on `inputTokens` and the rest zeroed: the enforced
    // quantity stays exact and only the per-component split is approximate.
    inputTokens: rewriteComponents ? migratedTotal : (persisted?.inputTokens ?? 0),
    outputTokens: rewriteComponents ? 0 : (persisted?.outputTokens ?? 0),
    cacheCreation: rewriteComponents ? 0 : (persisted?.cacheCreation ?? 0),
    cacheRead: rewriteComponents ? 0 : (persisted?.cacheRead ?? 0),
    // The counters a pre-increment run persisted WERE the session's position, so they are
    // exactly the reference its next reading must be measured against. Deriving it this
    // way needs no state version and is right for every legacy shape: a cold run, a warm
    // run mid-window, and a runner whose records never restate totals (claude ignores it).
    lastCumulative: {
      input: persisted?.inputTokens ?? 0,
      output: persisted?.outputTokens ?? 0,
      cacheRead: persisted?.cacheRead ?? 0,
      total: persistedTotal,
    },
  };
}

function budgetWindowIdOf(state?: RunMonitorState): string | undefined {
  return state?.budgetWindowId ?? state?.startedAt;
}

/**
 * The persisted delivery record, but only if it belongs to `windowStartedAt`.
 *
 * A warning is a fact about an accounting window. A replay that pins a fresh
 * baseline opens a window that has had no warning, so adopting the previous
 * window's record would either suppress the new window's warning or warn about
 * usage it never saw. A record with no window recorded predates this field and
 * is adopted, which keeps a restart across the upgrade from re-warning a pane.
 */
export function restoreBudgetDeliveryForWindow(
  persisted:
    | {
        budgetDelivery?: BudgetDeliveryState;
        budgetDeliveryWindow?: string;
        budgetWarned?: boolean;
        budgetNudgeSent?: boolean;
        budgetNudgeAttempts?: number;
        budgetFirstDeferredAt?: number;
      }
    | undefined,
  windowStartedAt: string | undefined,
): BudgetDeliveryState {
  if (
    persisted?.budgetDeliveryWindow !== undefined &&
    windowStartedAt !== undefined &&
    persisted.budgetDeliveryWindow !== windowStartedAt
  )
    return initialBudgetDeliveryState();
  return restoreBudgetDeliveryState(persisted);
}

/**
 * Rebuild the guard's delivery state from what a previous monitor persisted.
 *
 * Runs written before the state machine carried four separate flags. They map cleanly:
 * a confirmed delivery is `delivered`, a warning still owed is `breach-pending`, and a
 * warning that ran out of attempts is `abandoned`. The message itself was never
 * persisted, so an owed warning is re-derived from the next sample rather than invented.
 */
export function restoreBudgetDeliveryState(persisted?: {
  budgetDelivery?: BudgetDeliveryState;
  budgetWarned?: boolean;
  budgetNudgeSent?: boolean;
  budgetNudgeAttempts?: number;
  budgetFirstDeferredAt?: number;
}): BudgetDeliveryState {
  if (persisted?.budgetDelivery) return persisted.budgetDelivery;
  if (!persisted?.budgetWarned) return initialBudgetDeliveryState();
  const attempts = persisted.budgetNudgeAttempts ?? 0;
  const phase = persisted.budgetNudgeSent
    ? 'delivered'
    : attempts >= MAX_BUDGET_NUDGE_ATTEMPTS
      ? 'abandoned'
      : 'breach-pending';
  return {
    phase,
    // Not persisted before; the next sample re-derives it if the breach still holds.
    pendingMessage: null,
    operatorMessage: null,
    attempts,
    firstHeldAt: persisted.budgetFirstDeferredAt,
  };
}

/** Restart must keep the structured idle clock, not reset it to lastPollAt. */
export function restoreStructuredProgressAtMs(persisted: {
  lastStructuredProgressAt?: string | null;
  lastPollAt: string;
}): number {
  return new Date(persisted.lastStructuredProgressAt ?? persisted.lastPollAt).getTime();
}

// ADR-027 Phase 3: monitor state lives on Run.monitorState (already persisted).
// No module-level Map — persisted state is the only state.

// Decision wait — blocked monitors await decision resolution
const decisionResolvers = new Map<string, (actionId: string) => void>();

export function resolveMonitorDecision(decisionId: string, actionId: string): void {
  const resolver = decisionResolvers.get(decisionId);
  if (resolver) {
    resolver(actionId);
    decisionResolvers.delete(decisionId);
  }
}

/**
 * Reset the persisted monitor clock so a restart cannot immediately re-timeout.
 *
 * A new window starts with no gate wait behind it: the credit exists so that
 * answering a card does not shorten the window it was raised in, and carrying it
 * into the next window would make every later window longer by every card the
 * run has ever sat on.
 *
 * An open card's marker is kept. The wait did not end because the window turned
 * over, and a restart reads that marker to credit the slice nothing was
 * watching; recovery caps it to the window, so it cannot over-credit.
 *
 * `closedDecisionId` is the card this reset answers — an operator extending the
 * window from the card itself. That card's wait is over, so its marker goes;
 * any other open card's marker stays. Without this, extending a re-presented
 * handoff card that has no waiter left would leave a marker nothing will ever
 * clear, and the next restart would credit every minute since the extension.
 */
export function persistMonitorWindowStart(
  runId: string,
  startedAtMs: number = Date.now(),
  options: { closedDecisionId?: string } = {},
): void {
  const run = getRun(runId);
  if (!run) return;
  const startedAt = new Date(startedAtMs).toISOString();
  const prev = run.monitorState;
  const closesOpenWait =
    options.closedDecisionId !== undefined && prev?.gateWaitDecisionId === options.closedDecisionId;
  updateRun(runId, {
    monitorState: prev
      ? {
          ...prev,
          startedAt,
          budgetWindowId: budgetWindowIdOf(prev),
          gateWaitMs: 0,
          ...(closesOpenWait
            ? { gateWaitStartedAt: undefined, gateWaitDecisionId: undefined }
            : {}),
        }
      : {
          nudgeCount: run.metrics.nudgeCount,
          lastPollAt: startedAt,
          startedAt,
        },
  });
}

/**
 * Record that the monitor is waiting on a card, before it blocks on it.
 *
 * Written through to disk: the whole point of the marker is to survive a
 * process that does not come back, and `updateRun` alone only changes memory.
 */
async function persistGateWaitStart(
  runId: string,
  waitingSinceMs: number,
  decisionId: string,
  options: { windowStartedAtMs?: number; generation?: number } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const { windowStartedAtMs, generation } = options;
  // A retired loop is about to be refused its card anyway (createBlockedDecision
  // checks the same generation), and a marker for a card that never appears is
  // a wait nothing will ever answer: the next restart would credit every minute
  // since it was written.
  if (generation !== undefined && (run.engineState?.generation ?? 0) !== generation) return;
  // A card can be raised before the first poll has persisted any monitor state
  // (a runner failure observed on the first observation). Returning here would
  // leave that wait unmarked, so the state is seeded instead.
  const prev = run.monitorState ?? {
    nudgeCount: run.metrics.nudgeCount,
    lastPollAt: new Date(windowStartedAtMs ?? waitingSinceMs).toISOString(),
    startedAt: new Date(windowStartedAtMs ?? waitingSinceMs).toISOString(),
  };
  updateRun(runId, {
    monitorState: {
      ...prev,
      gateWaitStartedAt: new Date(waitingSinceMs).toISOString(),
      gateWaitDecisionId: decisionId,
    },
  });
  await persistRunNow(getRun(runId)!, 'gate wait started');
}

/**
 * Store the accumulated wait and drop the open-card marker in ONE durable write.
 *
 * Clearing the marker first and leaving `gateWaitMs` to the next poll's persist
 * loses the credit to any restart in between — which is exactly the window the
 * marker exists to cover. Storing the total in the same write means a recovered
 * monitor either sees the marker (and credits the slice itself) or sees the
 * total that already includes it, never neither.
 */
async function commitGateWait(
  runId: string,
  totalMs: number,
  options: { ownedDecisionId?: string; windowStartedAtMs?: number } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const { ownedDecisionId, windowStartedAtMs } = options;
  // No state means there is no marker to drop and no window to credit. Creating
  // one here wrote this caller's window back after a replay had cleared it —
  // including for a card that was refused and never appeared. Whoever owns the
  // run's monitor state creates it; settlement only amends it.
  const prev = run.monitorState;
  if (!prev) return;
  // Two separate questions, and conflating them left orphan markers behind.
  //
  // The MARKER belongs to a decision: only the wait that opened a card may drop
  // its marker, and it has to drop it wherever the window has gone since. A card
  // this loop raised and then had refused — a retired generation — would
  // otherwise leave a marker nothing answers, and the next restart would credit
  // every minute since it was written.
  //
  // The CREDIT belongs to a window: a replayed monitor that reset the clock owns
  // the accounting now, and this loop's total was measured against a window
  // nobody is in, so writing it would charge the new window for the old one's
  // cards. Within one window the credit only grows, so the larger total is live.
  const ownsMarker = ownedDecisionId === undefined || prev.gateWaitDecisionId === ownedDecisionId;
  const sameWindow = monitorWindowMatches(prev, windowStartedAtMs);
  const gateWaitMs = !sameWindow
    ? (prev.gateWaitMs ?? 0)
    : ownsMarker
      ? totalMs
      : Math.max(prev.gateWaitMs ?? 0, totalMs);
  const settled = ownsMarker ? { gateWaitStartedAt: undefined, gateWaitDecisionId: undefined } : {};
  const dropsMarker =
    ownsMarker && (prev.gateWaitStartedAt !== undefined || prev.gateWaitDecisionId !== undefined);
  if (prev.gateWaitMs === gateWaitMs && !dropsMarker) return;
  updateRun(runId, { monitorState: { ...prev, gateWaitMs, ...settled } });
  await persistRunNow(getRun(runId)!, 'gate wait settled');
}

/**
 * Whether persisted monitor state still belongs to the window a caller measured.
 *
 * A caller with no window to name (startup recovery, which adopts whatever the
 * persisted window is) matches by definition.
 */
function monitorWindowMatches(
  state: { startedAt: string },
  windowStartedAtMs: number | undefined,
): boolean {
  if (windowStartedAtMs === undefined) return true;
  return state.startedAt === new Date(windowStartedAtMs).toISOString();
}

// ─── Main monitoring loop ───

export interface MonitorResult {
  pollCount: number;
  exitReason: 'worker-done' | 'cancelled' | 'timeout' | 'aborted' | 'error';
  violations: Array<{ type: string; message: string; timestamp: string }>;
  snapshots: MonitorSnapshot[];
  workerSignal?: WorkerSignal;
}

type FreshnessAgentContext = Pick<
  AgentContext,
  'id' | 'role' | 'startedAt' | 'attemptStartedAt' | 'signalAttemptId' | 'nativeSession'
>;

type FreshnessRunContext = {
  status?: Run['status'];
  steps: Array<
    Pick<Run['steps'][number], 'name' | 'startedAt' | 'completedAt' | 'outputs'> &
      Partial<Pick<Run['steps'][number], 'status'>>
  >;
  monitorState?: Pick<RunMonitorState, 'startedAt'>;
  agentContexts?: FreshnessAgentContext[];
};

function matchingSignalContext(
  run: Pick<FreshnessRunContext, 'agentContexts'>,
  signal: WorkerSignal,
): FreshnessAgentContext | undefined {
  if (!run.agentContexts?.length) return undefined;
  if (signal.contextId) {
    const exact = run.agentContexts.find((ctx) => ctx.id === signal.contextId);
    if (exact) return exact;
  }
  if (signal.role) {
    const byRole = run.agentContexts.find((ctx) => ctx.role === signal.role);
    if (byRole) return byRole;
  }
  return run.agentContexts[0];
}

export function isWorkerSignalFreshForRun(run: FreshnessRunContext, signal: WorkerSignal): boolean {
  const dispatch = run.steps.find((step) => step.name === PipelineSteps.DISPATCH);
  const sentBackSignal = dispatch?.outputs?.completionSendBackSignal;
  if (sentBackSignal !== undefined) {
    // Survives monitor replay and gateway restart, including native leases and
    // bound attempts whose launch times deliberately remain unchanged.
    if (!signalNewerThanRecorded(sentBackSignal, signal)) return false;
  }
  const monitorOutputs = run.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs;
  if (monitorOutputs?.reason === 'interactive-worker-operator-owned') {
    // Resume must not consume the same finding and immediately pause again.
    if (!signalNewerThanRecorded(monitorOutputs.workerSignal, signal)) return false;
  }
  const context = matchingSignalContext(run, signal);
  const native = context?.nativeSession;
  if (native) {
    // Reconciliation and monitor restart do not create a new native task. Their
    // controller timestamps cannot invalidate a signal already written by this lease.
    const launchAt = parseStrictIsoMs(native.launchRequestedAt);
    const signalAt = parseStrictIsoMs(signal.timestamp);
    return !native.releasedAt && launchAt !== null && signalAt !== null && signalAt >= launchAt;
  }
  if (context?.signalAttemptId) {
    // Continue/restart resets the monitor's timeout budget, not the worker task.
    // The bound attempt is authoritative even when gateway and worker clocks differ.
    if (signal.attemptId === context.signalAttemptId)
      return parseStrictIsoMs(signal.timestamp) !== null;
    // An explicitly blocked attempt can be replaced in place. Validate the
    // new signal through the normal artifact contract before replaying it.
    const monitor = run.steps.find((step) => step.name === PipelineSteps.MONITOR);
    const previous = normalizeWorkerSignal(monitor?.outputs?.workerSignal);
    const blockedAt = previous.ok ? parseStrictIsoMs(previous.signal.timestamp) : null;
    const signalAt = parseStrictIsoMs(signal.timestamp);
    return (
      run.status === 'blocked' &&
      monitor?.status === 'done' &&
      previous.ok &&
      previous.signal.status === 'blocked' &&
      Boolean(signal.attemptId) &&
      blockedAt !== null &&
      signalAt !== null &&
      signalAt > blockedAt
    );
  }
  // Legacy signals follow task launch boundaries, never the monitor timeout clock.
  const durableFreshnessFloors = [
    // A fast worker can finish before dispatch's acknowledgement wait returns.
    dispatch?.startedAt ?? dispatch?.completedAt,
    context?.attemptStartedAt ?? context?.startedAt,
  ];
  if (durableFreshnessFloors.some(Boolean)) {
    return signalFreshAfterAll(signal, durableFreshnessFloors);
  }
  return signalFreshAfterAll(signal, [
    run.monitorState?.startedAt ??
      run.steps.find((s) => s.name === PipelineSteps.MONITOR)?.startedAt,
  ]);
}

type MonitorContextIdentity = Pick<AgentContext, 'id' | 'role'>;

export function bindSignalToMonitorContext(
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): WorkerSignal {
  return {
    ...signal,
    role: signal.role ?? monitorContext?.role,
    contextId: signal.contextId ?? monitorContext?.id,
  };
}

export function signalMatchesMonitorContext(
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): boolean {
  if (!monitorContext) return true;
  // Legacy signals (pre-0.4.0) omit role and contextId. Accept them for any
  // monitor context — the slot's task watcher already scoped the signal file
  // to the right task directory, so the signal belongs to this run's worker.
  if (!signal.role && !signal.contextId) return true;
  if (monitorContext.id && signal.contextId && signal.contextId !== monitorContext.id) return false;
  if (monitorContext.role && signal.role && signal.role !== monitorContext.role) return false;
  return true;
}

/**
 * True when a signal qualifies to auto-resolve a pending interactive_handoff:
 * a FRESH TERMINAL signal that matches the monitor context. Mirrors the freshness
 * rule the `signal-written` action applies via probeWorkerSignalForRun, so a stale
 * terminal signal (predating the worker context) and any non-terminal signal
 * (e.g. `status: running`) are both rejected.
 */
export function isFreshTerminalHandoffSignal(
  run: FreshnessRunContext,
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): boolean {
  const bound = bindSignalToMonitorContext(signal, monitorContext);
  if (!isTerminalWorkerSignal(bound)) return false;
  if (!signalMatchesMonitorContext(bound, monitorContext)) return false;
  // Unattended resolution must PROVE freshness. The shared freshness helpers
  // treat an unparseable timestamp as fresh (lenient for operator-confirmed
  // paths), which here would let a corrupt or timestamp-less SIGNAL.json
  // resolve a handoff with nobody watching — so require a strictly-shaped,
  // parseable timestamp (Date.parse alone accepts trailing junk).
  if (parseStrictIsoMs(bound.timestamp) === null) return false;
  return isWorkerSignalFreshForRun(run, bound);
}

async function resolveSignalJsonPathForRun(
  run: Run,
  slotId: string,
  monitorContext?: (MonitorContextIdentity & Pick<AgentContext, 'taskFile' | 'signalFile'>) | null,
): Promise<string | undefined> {
  const vars = await loadSlotVars(slotId);
  const pv = await loadProjectVars(vars.projectName);
  const taskDir = resolveProjectTaskDirName(pv.projectJson);
  const orchRoot = getOrchestratorTaskRoot(run.project, pv.projectJson);
  const taskFile = run.taskFile ? (resolveTaskRelDir(run.taskFile, orchRoot) ?? '') : '';
  if (monitorContext?.signalFile) {
    const taskPath = monitorContext.taskFile
      ? resolveContextFilePath(
          vars.remoteRepo,
          monitorContext.taskFile,
          `${vars.remoteRepo}/${taskDir}/${taskFile}/TASK.md`,
        )
      : undefined;
    return resolveContextFilePath(
      vars.remoteRepo,
      monitorContext.signalFile,
      `${vars.remoteRepo}/${taskDir}/${taskFile}/SIGNAL.json`,
      taskPath,
    );
  }
  return taskFile ? `${vars.remoteRepo}/${taskDir}/${taskFile}/SIGNAL.json` : undefined;
}

export const INTERACTIVE_HANDOFF_DESCRIPTION =
  'The agent did not write a terminal signal. Finish the PR work in the slot (or verify the signal file), then resume the run.';

function displaySignalPath(
  monitorContext:
    | (MonitorContextIdentity & Pick<AgentContext, 'taskFile' | 'signalFile'>)
    | null
    | undefined,
  absolutePath?: string,
): string | null {
  return monitorContext?.signalFile ?? absolutePath ?? null;
}

export async function probeWorkerSignalForRun(
  runId: string,
  slotId?: string | null,
  monitorContext?: AgentContext | null,
): Promise<WorkerSignalProbeResult> {
  const run = getRun(runId);
  if (!run) {
    return { ok: false, code: 'missing', message: 'Run not found.', signalFile: null };
  }
  const ctx = monitorContext ?? selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const relSignalFile = ctx?.signalFile ?? null;

  if (!slotId) {
    return {
      ok: false,
      code: 'no_slot',
      message: 'Run has no slot bound — cannot read SIGNAL.json.',
      signalFile: relSignalFile,
    };
  }

  let signalJsonPath: string | undefined;
  try {
    signalJsonPath = await resolveSignalJsonPathForRun(run, slotId, ctx);
  } catch (err) {
    return {
      ok: false,
      code: 'missing_path',
      message: `Could not resolve SIGNAL.json path: ${(err as Error).message}`,
      signalFile: relSignalFile,
    };
  }

  if (!signalJsonPath) {
    return {
      ok: false,
      code: 'missing_path',
      message: 'Could not resolve SIGNAL.json path for this run.',
      signalFile: relSignalFile,
    };
  }

  const displayPath = displaySignalPath(ctx, signalJsonPath);

  try {
    const vars = await loadSlotVars(slotId);
    const result = await execOnSlot(vars, `cat ${shellQuote(signalJsonPath)} 2>/dev/null`);
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return {
        ok: false,
        code: 'missing',
        message: `No SIGNAL.json at ${displayPath ?? signalJsonPath}. Write one when manual work is done.`,
        signalFile: displayPath,
      };
    }

    let parsed: WorkerSignal;
    try {
      parsed = JSON.parse(result.stdout) as WorkerSignal;
    } catch {
      return {
        ok: false,
        code: 'invalid_json',
        message: 'SIGNAL.json is not valid JSON.',
        signalFile: displayPath,
      };
    }

    const normalized = normalizeWorkerSignal(parsed);
    if (!normalized.ok) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: `SIGNAL.json invalid: ${normalized.reason}`,
        signalFile: displayPath,
        status: String((parsed as { status?: unknown }).status ?? ''),
      };
    }

    const sig = normalized.signal;
    const boundSig = bindSignalToMonitorContext(sig, ctx);
    if (!signalMatchesMonitorContext(boundSig, ctx)) {
      return {
        ok: false,
        code: 'context_mismatch',
        message: "SIGNAL.json doesn't match this worker context (role/contextId).",
        signalFile: displayPath,
        status: boundSig.status,
        signal: boundSig,
      };
    }

    const latestRun = getRun(runId) ?? run;
    if (!isWorkerSignalFreshForRun(latestRun, boundSig)) {
      return {
        ok: false,
        code: 'stale',
        message: 'SIGNAL.json is older than this run — write a fresh terminal signal.',
        signalFile: displayPath,
        status: boundSig.status,
        signal: boundSig,
      };
    }

    if (
      (boundSig.waitingForOperator || boundSig.operatorWaitIntervals) &&
      ctx?.signalAttemptId &&
      boundSig.attemptId !== ctx.signalAttemptId
    ) {
      return {
        ok: false,
        code: 'context_mismatch',
        message: 'Operator wait belongs to another worker attempt.',
        signalFile: displayPath,
      };
    }

    if (!isTerminalWorkerSignal(boundSig)) {
      const message = isLightweightInteractiveDevRun(run)
        ? `SIGNAL.json exists but status is "${boundSig.status}". After the operator approves publication, create and push the PR, then run \`./mark complete --mark-last\` to open the Farmslot completion handoff.`
        : `SIGNAL.json exists but status is "${boundSig.status}". Run \`./mark complete\` when done.`;
      return {
        ok: false,
        code: 'non_terminal',
        message,
        signalFile: displayPath,
        status: boundSig.status,
        signal: boundSig,
      };
    }

    const artifactValidation = await validateTerminalSignalArtifacts(
      slotId,
      signalJsonPath,
      boundSig,
      ctx?.taskFile,
      isArtifactOnlyScriptedCommandRun(run)
        ? { project: run.project, commandRef: run.scripted.commandRef }
        : undefined,
    );
    if (!artifactValidation.ok) {
      return {
        ok: false,
        code:
          artifactValidation.kind === 'infrastructure'
            ? 'terminal_contract_infrastructure'
            : 'artifact_contract',
        message: artifactValidation.message,
        signalFile: displayPath,
        status: boundSig.status,
        signal: boundSig,
      };
    }

    return {
      ok: true,
      code: 'ready',
      message: 'Terminal SIGNAL.json is valid — ready to resume.',
      signalFile: displayPath,
      status: boundSig.status,
      signal: boundSig,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'missing',
      message: `Failed to read SIGNAL.json: ${(err as Error).message}`,
      signalFile: displayPath,
    };
  }
}

export async function readFreshTerminalSignalForRun(
  runId: string,
  slotId?: string | null,
  monitorContext?: AgentContext | null,
): Promise<WorkerSignal | undefined> {
  const probe = await probeWorkerSignalForRun(runId, slotId, monitorContext);
  return probe.ok ? probe.signal : undefined;
}

function launchCommandForRun(run: Run): unknown {
  return run.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.outputs?.launchCommand;
}

async function workerNudgesSupported(run: Run, slotId: string): Promise<boolean> {
  const launchCommand = launchCommandForRun(run);
  return (
    run.transport === 'native' ||
    runnerSupportsTmuxNudgesForLaunch(
      run.metrics.runner,
      launchCommand,
      typeof launchCommand === 'string' && launchCommand.trim()
        ? await loadSlotVars(slotId)
        : undefined,
    )
  );
}

export function shouldHoldForMissingTerminalSignal(
  contract: Pick<WorkerTerminalContractDocument, 'requireSignal'> | null | undefined,
  run: Pick<Run, 'flowType' | 'mode' | 'transport'>,
): boolean {
  if (run.transport === 'native') return true;
  if (contract) return contract.requireSignal;
  if (run.flowType === 'pr-complete' && run.mode === 'interactive') return false;
  return true;
}

export function shouldHoldForInteractivePrComplete(run: Pick<Run, 'flowType' | 'mode'>): boolean {
  return run.flowType === 'pr-complete' && run.mode === 'interactive';
}

type AgentLiveStatus = 'working' | 'idle' | 'no-tmux' | 'unknown';

export function monitorRunnerBlockerViolation(options: {
  paneContent: string;
  runner?: string | null;
  slotId: string;
  role?: AgentRole;
  contextId?: string;
  timestamp?: string;
}): MonitorViolation | null {
  const blocker = detectRunnerLaunchBlocker(options.paneContent, options.runner);
  if (blocker?.kind !== 'usage-limit' && blocker?.kind !== 'auth-required') return null;
  return {
    slotId: options.slotId,
    role: options.role,
    contextId: options.contextId,
    type: 'error',
    message: blocker.summary,
    nudgeSent: null,
    timestamp: options.timestamp ?? new Date().toISOString(),
  };
}

/** Minimal run fields the monitor nudge helpers read — accepts partial test fixtures. */
export type MonitorNudgeRunView = {
  flowType: Run['flowType'];
  status: Run['status'];
  steps?: ReadonlyArray<Pick<RunStep, 'name' | 'status'>>;
  decisions?: ReadonlyArray<Pick<RunDecision, 'type' | 'resolvedAt'>>;
};

/** True when the run is blocked on operator publication / human-gate approval. */
export function runHasOpenHumanGate(
  run: Pick<MonitorNudgeRunView, 'steps' | 'decisions' | 'status'>,
): boolean {
  const humanGateStep = run.steps?.find((step) => step.name === PipelineSteps.HUMAN_GATE);
  if (humanGateStep?.status === 'running') return true;
  if (run.status !== 'blocked') return false;
  return (
    run.decisions?.some(
      (decision) => decision.type === 'engine_human_gate' && !decision.resolvedAt,
    ) ?? false
  );
}

export function shouldSkipMonitorNudge(
  run: MonitorNudgeRunView,
  violation: Pick<MonitorViolation, 'type'>,
  agentStatus: AgentLiveStatus,
): boolean {
  if (runHasOpenHumanGate(run) || agentStatus === 'unknown') return true;

  const flowHasHumanGate = FLOW_STEPS[run.flowType]?.includes(PipelineSteps.HUMAN_GATE) ?? false;
  if (
    flowHasHumanGate &&
    (violation.type === 'waiting' || violation.type === 'idle') &&
    agentStatus === 'working'
  ) {
    return true;
  }

  return false;
}

/**
 * Rebuild sampler state from what a previous monitor persisted.
 *
 * Exported so the restore is testable end to end: the legacy migration below was once
 * computed here and then dropped on the floor, which no unit test of the migration alone
 * could have caught.
 */
export function restoreBudgetUsageState(
  persisted?: RunMonitorState['budgetUsage'],
): BudgetUsageSampleState {
  const legacy = migrateLegacyBudgetUsage(persisted);
  return persisted
    ? {
        path: persisted.path ?? null,
        size: persisted.size ?? 0,
        mtimeMs: persisted.mtimeMs ?? 0,
        offset: persisted.offset ?? 0,
        turns: legacy.turns,
        totalTokens: legacy.totalTokens,
        inputTokens: legacy.inputTokens,
        outputTokens: legacy.outputTokens,
        cacheCreation: legacy.cacheCreation,
        cacheRead: legacy.cacheRead,
        claudeMessageIds: persisted.claudeMessageIds,
        sampledAt: persisted.sampledAt,
        unavailableReason: persisted.unavailableReason,
        integrityFailureReason: persisted.integrityFailureReason,
        skippingOversizedRecord: persisted.skippingOversizedRecord,
        skippedOversizedRecords: persisted.skippedOversizedRecords,
        discardNextRecord: persisted.discardNextRecord,
        fileId: persisted.fileId,
        // A pin records its reference explicitly. State written before this field
        // existed has none, and `baselineCaptured` cannot tell a legacy cold run from a
        // legacy warm one — the old cold path set it too. Its persisted counters were
        // the session's position either way, so the migration derives the reference from
        // them. Inert for a runner whose records never restate totals.
        lastCumulative: persisted.lastCumulative ?? legacy.lastCumulative,
        baselineCaptured: persisted.baselineCaptured,
      }
    : emptyBudgetUsageSampleState();
}

export interface MonitorObservations {
  workerStatus?: typeof checkAgentLive;
  waitForWorker?: typeof waitForWorkerStart;
  violations?: typeof detectViolations;
  question?: typeof readOpenWorkerQuestion;
  /** Test seam for the resume that follows a cleared runner failure. */
  deliverResume?: typeof sendOneShotWorkerInstruction;
}

/**
 * Cards whose wait must NOT grant the worker a fresh stuck window.
 *
 * A max-nudges card is raised because the worker is already stuck; Continue
 * resets the nudge count so nudging resumes, and treating the operator's
 * reading time as inactivity grace would silence both the next nudge and the
 * timeout card for another full stuck window.
 */
const STUCK_GRACE_EXEMPT_DECISIONS = new Set(['max_nudges']);

export async function monitorRun(
  runId: string,
  slotId: string,
  signal: AbortSignal,
  observations: MonitorObservations = {},
): Promise<MonitorResult> {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const initialRun = run;
  const generation = run.engineState?.generation ?? 0;
  const observeWorker = observations.workerStatus ?? checkAgentLive;
  const waitForWorker = observations.waitForWorker ?? waitForWorkerStart;
  const observeViolations = observations.violations ?? detectViolations;
  const observeQuestion = observations.question ?? readOpenWorkerQuestion;
  const deliverInstruction = observations.deliverResume ?? sendOneShotWorkerInstruction;
  // Time spent waiting on a card the monitor raised is the monitor's own wait,
  // not the worker going quiet, so it is excluded from the execution timeout.
  // It cannot live in state.operatorWaitMs: that field is recomputed from the
  // worker's waitingForOperator signal on every poll, so anything added to it is
  // overwritten. Restored below from monitorState.gateWaitMs.
  const gateWait = { ms: 0 };
  // Assigned once `state` exists below. The wrapper runs only inside the poll
  // loop, so it is always set by then.
  let monitorState: MonitorState | undefined;
  const createMonitorDecision = async (
    id: string,
    reason: string,
    description: string,
    actions?: RunDecision['actions'],
    question?: HandoffQuestionProbe,
  ) => {
    const waitingSince = Date.now();
    // The card's id is allocated here, not inside the decision, so the wait
    // marker and the card an operator answers carry the same identity. (The
    // `id` parameter is the run.) Without that, Extend — which can only name
    // the decision it resolves — never matches the marker it should clear.
    const decisionId = randomUUID();
    // Persisted before the wait, so a restart while the operator is still
    // reading the card can credit the slice this process never finished.
    await persistGateWaitStart(runId, waitingSince, decisionId, {
      windowStartedAtMs: monitorState?.startedAt,
      generation,
    });
    try {
      return await createBlockedDecision(
        id,
        reason,
        description,
        actions,
        { signal, generation },
        question,
        decisionId,
      );
    } finally {
      gateWait.ms += Date.now() - waitingSince;
      // One durable write: the credit lands with the marker's removal, and only
      // the marker this wait wrote is removed.
      await commitGateWait(runId, gateWait.ms, {
        ownedDecisionId: decisionId,
        windowStartedAtMs: monitorState?.startedAt,
      });
      // The worker was idle for as long as the card was up, and that idleness
      // is ours, not its. Without this the next poll can see a stuck window
      // that elapsed entirely while a human was reading, and spend a nudge in
      // the same iteration as the answer.
      //
      // Not for `max_nudges`: there the worker is already stuck, Continue means
      // "resume nudging", and granting it a fresh stuck window would stop both
      // the next nudge and the timeout card for another full window.
      if (monitorState && !STUCK_GRACE_EXEMPT_DECISIONS.has(reason))
        monitorState.operatorResumedAt = Date.now();
    }
  };
  // A failure the runner itself reported (an expired login) waits for the operator in a
  // runner_unavailable decision with the worker kept, instead of failing the step (#1427, F328).
  // Continue answers that failed turn: its record stays until the next hook event, so it must not
  // ask again, and the stuck nudge continues the worker. A later failure raises its own card.
  let answeredFailureAt: number | undefined;
  const observeUntilRunnerAvailable = async (
    observe: () => Promise<AgentLiveStatus>,
  ): Promise<AgentLiveStatus | 'aborted'> => {
    for (;;) {
      try {
        return await observe();
      } catch (error) {
        if (!(error instanceof RunnerExecutionError)) throw error;
        if (error.observedAt !== undefined && error.observedAt === answeredFailureAt)
          return 'working';
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — runner failed its turn; blocking instead of failing: ${error.message}`,
        );
        const actionId = await createMonitorDecision(
          runId,
          'runner_unavailable',
          `${error.message} Restore the provider account or authentication in the retained runner pane, then choose Continue. The worktree and current task state are preserved.`,
        );
        if (actionId === 'abort') return 'aborted';
        // Continue answers the failed turn, and answering it has to reach the
        // worker. The pane is sitting on a turn that died mid-flight; without a
        // resume it stays there until some later violation happens to nudge it,
        // which is how 5424deb9 was re-blocked 11 s after Continue with its
        // session untouched.
        await deliverRunnerResume(error.message, error.observedAt);
        answeredFailureAt = error.observedAt;
      }
    }
  };
  // The monitor follows the flow-owned primary worker for this run. Secondary
  // roles such as review and ci-fix have their own watchers/signals and
  // must not retarget the main completion monitor mid-run.
  let monitorContext = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const currentMonitorContext = () => {
    const latestRun = getRun(runId) ?? initialRun;
    const next = selectAgentContext(latestRun, { role: primaryRoleForFlow(latestRun.flowType) });
    if (next) monitorContext = next;
    return monitorContext;
  };

  const config = await loadMonitorConfig(run.project, run.flowType);
  const terminalContract = await loadTerminalContractForRun(initialRun, slotId);
  const holdIfMissingSignal = (current: Pick<Run, 'flowType' | 'mode' | 'transport'>) =>
    shouldHoldForMissingTerminalSignal(terminalContract, current);
  const now = Date.now();

  // Accumulated metrics
  let pollCount = 0;
  const allViolations: MonitorResult['violations'] = [];
  const snapshots: MonitorSnapshot[] = [];
  let exitReason: MonitorResult['exitReason'] = 'worker-done';

  /**
   * Continue the worker after the operator cleared a runner failure.
   *
   * The stuck and idle branches deliver through `sendNudge`; a
   * `runner_unavailable` card used to fall through with nothing sent, so the
   * pane kept whatever half-finished turn it died on.
   */
  const deliverRunnerResume = async (message: string, failedAt?: number): Promise<void> => {
    const context = currentMonitorContext();
    // Not sendNudge: a provider outage the operator already fixed is not the
    // worker stalling, so it must not spend the stuck/idle escalation budget.
    //
    // A delivery that throws must not end the monitor either: the operator has
    // already cleared the failure, and a run that keeps being watched can still
    // be resumed by hand, while a dead monitor cannot.
    let delivery: WorkerInstructionDelivery = 'not-attempted';
    try {
      delivery = await deliverInstruction(
        runId,
        slotId,
        {
          text: buildNudgeMessage({
            slotId,
            role: context?.role,
            contextId: context?.id,
            type: 'error',
            message,
            nudgeSent: null,
            timestamp: new Date().toISOString(),
          }),
          key: 'runner-resume',
          channel: 'run-monitor-resume',
          acceptanceSinceMs: failedAt === undefined ? undefined : failedAt + 1,
        },
        context?.role,
        context?.id,
      );
    } catch (error) {
      console.warn(
        `[run-monitor] run ${runId.slice(0, 8)} — runner resume could not be sent: ${(error as Error).message}`,
      );
      return;
    }
    if (delivery === 'not-attempted') {
      // Nothing reached the pane. Say so rather than leaving the operator to
      // infer it from a run that does not move.
      console.warn(
        `[run-monitor] run ${runId.slice(0, 8)} — runner resume not delivered (${delivery}); the worker may still be waiting on its failed turn`,
      );
      return;
    }
    snapshots.push({ timestamp: new Date().toISOString(), trigger: 'nudge' });
  };

  // Restore from persisted state if available (gateway restart recovery)
  const persisted = run.monitorState;
  gateWait.ms = persisted?.gateWaitMs ?? 0;
  // A card that was still open when this process went down: the operator kept
  // reading it while nothing was watching, so that slice is gate wait too.
  // Without it a restart mid-card charges the downtime to the worker and the
  // first poll can re-raise the very timeout the operator was answering.
  const interruptedGateWaitAt = persisted?.gateWaitStartedAt
    ? Date.parse(persisted.gateWaitStartedAt)
    : Number.NaN;
  if (Number.isFinite(interruptedGateWaitAt)) {
    // Capped at the window itself: a marker written before the current window
    // (a clock stepped backwards between the two writes, then corrected) would
    // otherwise credit more than the window has elapsed and drive the timeout
    // check negative, so the run would never time out.
    const windowStartedAt = Date.parse(persisted?.startedAt ?? '') || Date.now();
    gateWait.ms += Math.min(
      Math.max(0, Date.now() - interruptedGateWaitAt),
      Math.max(0, Date.now() - windowStartedAt),
    );
    // Store the recovered slice before anything else can fail: another restart
    // in this window would otherwise drop it with the marker.
    await commitGateWait(runId, gateWait.ms, { ownedDecisionId: persisted?.gateWaitDecisionId });
  }
  const restoredBudgetUsage = restoreBudgetUsageState(persisted?.budgetUsage);
  const budgetWindowId = budgetWindowIdOf(persisted) ?? new Date(now).toISOString();

  const state: MonitorState = persisted
    ? {
        lastPaneHash: persisted.lastPaneHash ?? '',
        lastPaneChangeAt: new Date(persisted.lastPollAt).getTime(),
        lastStructuredProgressAt: restoreStructuredProgressAtMs(persisted),
        lastStepCount: 0,
        startedAt: new Date(persisted.startedAt).getTime(),
        operatorWaitMs: persisted.operatorWaitMs ?? 0,
        operatorResumedAt: persisted.operatorResumedAt
          ? Date.parse(persisted.operatorResumedAt)
          : 0,
        budgetWindowId,
        delivery: restoreBudgetDeliveryForWindow(persisted, budgetWindowId),
        budgetUsage: restoredBudgetUsage,
      }
    : {
        lastPaneHash: '',
        lastPaneChangeAt: now,
        lastStructuredProgressAt: now,
        lastStepCount: 0,
        startedAt: now,
        operatorWaitMs: 0,
        operatorResumedAt: 0,
        budgetWindowId,
        delivery: initialBudgetDeliveryState(),
        budgetUsage: emptyBudgetUsageSampleState(),
      };
  monitorState = state;
  // Also restore nudge count from persisted state
  if (persisted && persisted.nudgeCount > run.metrics.nudgeCount) {
    updateRun(runId, { metrics: { ...run.metrics, nudgeCount: persisted.nudgeCount } });
  }

  // Subscribe to push-based worker signals (SIGNAL.json via task-watcher)
  let pushedTerminalSignal = false;
  let latestSignal: WorkerSignal | undefined;
  let projectedWait: Run['waitingForOperator'];
  let signalResolve: (() => void) | undefined;
  let signalPromise: Promise<void> = Promise.resolve();
  const armSignalPromise = () => {
    signalPromise = new Promise<void>((resolve) => {
      signalResolve = resolve;
    });
  };
  armSignalPromise();
  const signalHandler = (sigSlotId: string, sigRunId: string | null, ws: WorkerSignal) => {
    if (sigSlotId !== slotId) return;
    if (sigRunId && sigRunId !== runId) return;
    const normalized = normalizeWorkerSignal(ws);
    if (!normalized.ok) {
      console.warn(
        `[run-monitor] run ${runId.slice(0, 8)} — ignoring invalid push signal: ${normalized.reason}`,
      );
      return;
    }
    const ctx = currentMonitorContext();
    const bound = bindSignalToMonitorContext(normalized.signal, ctx);
    if (!signalMatchesMonitorContext(bound, ctx)) return;
    if (isTerminalWorkerSignal(bound) || bound.waitingForOperator || bound.operatorWaitIntervals) {
      const latestRun = getRun(runId) ?? initialRun;
      if (!isWorkerSignalFreshForRun(latestRun, bound)) {
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — ignoring stale push signal: status=${bound.status} timestamp=${bound.timestamp}`,
        );
        return;
      }
      pushedTerminalSignal = true;
      console.log(
        `[run-monitor] run ${runId.slice(0, 8)} — push signal candidate: status=${bound.status} outcome=${bound.outcome ?? '-'}`,
      );
      signalResolve?.();
    }
  };
  const unsubSignal = onWorkerSignal(signalHandler);

  console.log(
    `[run-monitor] started for run ${runId.slice(0, 8)} slot=${slotId} poll=${config.pollIntervalMs / 60000}min${persisted ? ' (recovered)' : ''}`,
  );

  // The monitor owns this projection; the raw signal alone never establishes health.
  function recordOperatorWait(alive: boolean): boolean {
    const current = getRun(runId);
    if (signal.aborted || !current || (current.engineState?.generation ?? 0) !== generation)
      return false;
    const context = currentMonitorContext();
    const ownedSignal =
      latestSignal &&
      context?.signalAttemptId &&
      latestSignal.attemptId === context.signalAttemptId &&
      signalMatchesMonitorContext(latestSignal, context) &&
      isWorkerSignalFreshForRun(current, latestSignal)
        ? latestSignal
        : undefined;
    const policyWait =
      isLightweightInteractiveDevRun(current) && context?.id
        ? {
            who: 'operator' as const,
            reason: 'Interactive development is operator-driven',
            since: new Date(state.startedAt).toISOString(),
          }
        : undefined;
    const wait = ownedSignal?.waitingForOperator ?? policyWait;
    const waiting =
      alive && ['monitoring', 'reviewing', 'fixing'].includes(current.status) && context?.id && wait
        ? {
            ...wait,
            contextId: context.id,
            attemptId: ownedSignal?.attemptId ?? context.nativeSession?.leaseId ?? current.id,
          }
        : undefined;
    if (alive && policyWait && !ownedSignal?.waitingForOperator) {
      state.operatorWaitMs = Math.max(0, Date.now() - state.startedAt);
    } else if (alive && ownedSignal) {
      state.operatorWaitMs = operatorWaitDurationMs(ownedSignal, state.startedAt, Date.now());
      const resumed = ownedSignal.operatorWaitIntervals?.at(-1);
      if (resumed) {
        const resumedAt = Date.parse(resumed.until);
        if (resumedAt > state.operatorResumedAt) {
          state.operatorResumedAt = resumedAt;
          state.lastPaneChangeAt = Math.max(state.lastPaneChangeAt, resumedAt);
        }
      }
    }
    if (
      JSON.stringify(current.waitingForOperator) !== JSON.stringify(waiting) ||
      (waiting && current.waitingForOperator !== projectedWait)
    ) {
      updateRun(runId, { waitingForOperator: waiting });
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    }
    projectedWait = getRun(runId)?.waitingForOperator;
    return !!waiting;
  }

  let warnedNoSignalPath = false;
  let lastArtifactContractMessage: string | null = null;
  // How the notice for lastArtifactContractMessage was delivered; the card reports it.
  let artifactContractNotice: ArtifactContractNotice = 'not-attempted';
  async function notifyArtifactContractRejection(
    message: string,
    terminalCommand: ArtifactTerminalCommand,
  ): Promise<ArtifactContractNotice> {
    const currentRun = getRun(runId) ?? initialRun;
    if (currentRun.metrics.runner === 'scripted') return 'no-worker';
    const context = currentMonitorContext();
    try {
      return await sendOneShotWorkerInstruction(
        runId,
        slotId,
        {
          text: artifactContractWorkerInstruction(message, terminalCommand),
          key: 'artifact-contract',
          channel: 'artifact-contract',
        },
        context?.role,
        context?.id,
      );
    } catch (err) {
      // The durable blocked decision is the recovery path. A tmux throw here never
      // touched the pane; a native one may come after the host took the notice.
      console.warn(
        `[run-monitor] run ${runId.slice(0, 8)} — artifact-contract worker notification failed: ${(err as Error).message}`,
      );
      return currentRun.transport === 'native' ? 'attempted' : 'not-attempted';
    }
  }
  async function resolveSignalJsonPath(): Promise<string | undefined> {
    return resolveSignalJsonPathForRun(initialRun, slotId, currentMonitorContext());
  }

  // Helper: check SIGNAL.json directly via agent exec (fallback when push fails)
  async function checkSignalFile(): Promise<WorkerSignal | undefined> {
    try {
      const signalJsonPath = await resolveSignalJsonPath();
      if (!signalJsonPath) {
        if (!warnedNoSignalPath) {
          console.warn(
            `[run-monitor] no SIGNAL.json path resolved for run ${runId.slice(0, 8)}; relying on agent-liveness polling only`,
          );
          warnedNoSignalPath = true;
        }
        return undefined;
      }
      const probe = await probeWorkerSignalForRun(runId, slotId, currentMonitorContext());
      latestSignal = probe.ok || probe.code === 'non_terminal' ? probe.signal : undefined;
      if (
        !latestSignal &&
        getRun(runId)?.waitingForOperator &&
        !isLightweightInteractiveDevRun(getRun(runId)!)
      ) {
        recordOperatorWait(false);
      }
      if (!probe.ok && probe.code === 'artifact_contract') {
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — ${probe.message.replace(/\n/g, ' | ')}`,
        );
        updateRunStep(runId, 'monitor', {
          detail: `Completion artifact contract rejected: ${probe.message.slice(0, 1000)}`,
        });
        const terminalCommand = probe.signal
          ? (artifactTerminalCommandForSignal(probe.signal) ?? 'complete')
          : 'complete';
        if (lastArtifactContractMessage !== probe.message) {
          lastArtifactContractMessage = probe.message;
          artifactContractNotice = await notifyArtifactContractRejection(
            probe.message,
            terminalCommand,
          );
        }
        const actionId = await createMonitorDecision(
          runId,
          'interactive_handoff',
          `Completion is blocked by the worker artifact contract. ${artifactContractNoticeText(artifactContractNotice, terminalCommand)} The run will resume automatically after a valid fresh signal.\n\n${probe.message}`,
        );
        if (actionId === 'abort') return undefined;
        const retry = await probeWorkerSignalForRun(runId, slotId, currentMonitorContext());
        if (retry.ok) {
          lastArtifactContractMessage = null;
          return retry.signal;
        }
        return undefined;
      }
      if (!probe.ok && probe.code === 'terminal_contract_infrastructure') {
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — ${probe.message.replace(/\n/g, ' | ')}`,
        );
        updateRunStep(runId, 'monitor', {
          detail: `Terminal contract infrastructure unavailable: ${probe.message.slice(0, 1000)}`,
        });
        const actionId = await createMonitorDecision(
          runId,
          'interactive_handoff',
          `Completion is blocked by Farmslot slot infrastructure, not worker artifacts. Do not ask the worker to retry.\n\n${probe.message}`,
        );
        if (actionId === 'abort') return undefined;
        const retry = await probeWorkerSignalForRun(runId, slotId, currentMonitorContext());
        return retry.ok ? retry.signal : undefined;
      }
      if (probe.ok) lastArtifactContractMessage = null;
      return probe.ok ? probe.signal : undefined;
    } catch (err) {
      latestSignal = undefined;
      recordOperatorWait(false);
      console.warn(
        `[run-monitor] failed to read SIGNAL.json for run ${runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    }
    return undefined;
  }

  try {
    // Immediate first checks — worker may have finished while gateway was down
    const existingSignal = await checkSignalFile();
    if (existingSignal) {
      console.log(
        `[run-monitor] run ${runId.slice(0, 8)} — found existing signal on start: ${existingSignal.status}`,
      );
      return {
        pollCount: 0,
        exitReason: 'worker-done',
        violations: allViolations,
        snapshots,
        workerSignal: existingSignal,
      };
    }
    let ctx = currentMonitorContext();
    let startupAgent = await observeUntilRunnerAvailable(() =>
      observeWorker(slotId, run.metrics.runner, runId, ctx?.role, ctx?.id),
    );
    if (startupAgent !== 'working' && startupAgent !== 'aborted') {
      recordOperatorWait(false);
      ctx = currentMonitorContext();
      startupAgent = await observeUntilRunnerAvailable(() =>
        waitForWorker(slotId, run.metrics.runner, 10_000, runId, ctx?.role, ctx?.id),
      );
    }
    if (startupAgent === 'aborted')
      return { pollCount: 0, exitReason: 'aborted', violations: allViolations, snapshots };
    if (startupAgent === 'idle' || startupAgent === 'no-tmux') {
      // The worker can write its signal while the startup/liveness probes await.
      const terminalSignal = await checkSignalFile();
      if (terminalSignal)
        return {
          pollCount: 0,
          exitReason: 'worker-done',
          violations: allViolations,
          snapshots,
          workerSignal: terminalSignal,
        };
      console.log(
        `[run-monitor] run ${runId.slice(0, 8)} — worker already done on start (agent=${startupAgent})`,
      );
      if (holdIfMissingSignal(run)) {
        const actionId = await createMonitorDecision(
          runId,
          'interactive_handoff',
          INTERACTIVE_HANDOFF_DESCRIPTION,
        );
        if (actionId === 'abort') {
          return { pollCount: 0, exitReason: 'aborted', violations: allViolations, snapshots };
        }
        const postDecisionSignal = await checkSignalFile();
        if (postDecisionSignal) {
          return {
            pollCount: 0,
            exitReason: 'worker-done',
            violations: allViolations,
            snapshots,
            workerSignal: postDecisionSignal,
          };
        }
      }
      if (!holdIfMissingSignal(run)) {
        return { pollCount: 0, exitReason: 'worker-done', violations: allViolations, snapshots };
      }
    }

    recordOperatorWait(startupAgent === 'working');

    while (!signal.aborted) {
      // Race: poll interval vs push signal vs abort
      await Promise.race([sleep(config.pollIntervalMs, signal), signalPromise]).catch((err) => {
        if (!signal.aborted) throw err;
      });
      if (signal.aborted) break;

      // Push events are wake-ups, never completion authority. Re-read the
      // durable signal and run the artifact contract before accepting it.
      if (pushedTerminalSignal) {
        pushedTerminalSignal = false;
        const pushedSignal = await checkSignalFile();
        if (pushedSignal) {
          exitReason = 'worker-done';
          return {
            pollCount,
            exitReason,
            violations: allViolations,
            snapshots,
            workerSignal: pushedSignal,
          };
        }
        // The one-shot promise was consumed by this rejected candidate. Re-arm
        // it so a later ./mark completion can wake the monitor.
        armSignalPromise();
      }

      pollCount++;

      // Check SIGNAL.json directly (fallback for when task-watcher push fails)
      {
        const directSignal = await checkSignalFile();
        if (directSignal) {
          // Push handler is wired (signalHandler subscribed at start). The first poll
          // can legitimately catch a signal that was written during the brief watcher
          // setup window before chokidar attached. Subsequent polls catching a signal
          // means the watcher dropped a real event — that's the alert-worthy case.
          if (pollCount > 1) {
            console.warn(
              `[run-monitor] run ${runId.slice(0, 8)} — watcher missed SIGNAL.json (caught by poll ${pollCount} after ${(pollCount * config.pollIntervalMs) / 1000}s): ${directSignal.status}`,
            );
          } else {
            console.log(
              `[run-monitor] run ${runId.slice(0, 8)} — found signal via first poll (likely watcher startup race): ${directSignal.status}`,
            );
          }
          return {
            pollCount,
            exitReason: 'worker-done',
            violations: allViolations,
            snapshots,
            workerSignal: directSignal,
          };
        }
      }

      const currentRun = getRun(runId);
      if (!currentRun || currentRun.status === 'cancelled') {
        exitReason = 'cancelled';
        return { pollCount, exitReason, violations: allViolations, snapshots };
      }

      // 1. Confirm the owned worker is idle, including any native background work.
      const liveContext = currentMonitorContext();
      let agentStatus = await observeUntilRunnerAvailable(() =>
        observeWorker(slotId, run.metrics.runner, runId, liveContext?.role, liveContext?.id),
      );
      if (agentStatus === 'aborted') {
        exitReason = 'aborted';
        return { pollCount, exitReason, violations: allViolations, snapshots };
      }
      if (agentStatus === 'idle' || agentStatus === 'no-tmux') {
        recordOperatorWait(false);
        const recoveredContext = currentMonitorContext();
        const recoveredStatus = await observeUntilRunnerAvailable(() =>
          waitForWorker(
            slotId,
            run.metrics.runner,
            5_000,
            runId,
            recoveredContext?.role,
            recoveredContext?.id,
          ),
        );
        if (recoveredStatus === 'aborted') {
          exitReason = 'aborted';
          return { pollCount, exitReason, violations: allViolations, snapshots };
        }
        if (recoveredStatus === 'idle' || recoveredStatus === 'no-tmux') {
          // Re-read completion after confirming exit; the earlier read predates that probe.
          const terminalSignal = await checkSignalFile();
          if (terminalSignal)
            return {
              pollCount,
              exitReason: 'worker-done',
              violations: allViolations,
              snapshots,
              workerSignal: terminalSignal,
            };
          console.log(
            `[run-monitor] run ${runId.slice(0, 8)} — worker done (agent=${agentStatus}, confirmed=${recoveredStatus})`,
          );
          if (holdIfMissingSignal(currentRun)) {
            snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
            const actionId = await createMonitorDecision(
              runId,
              'interactive_handoff',
              INTERACTIVE_HANDOFF_DESCRIPTION,
            );
            if (actionId === 'abort') {
              exitReason = 'aborted';
              return { pollCount, exitReason, violations: allViolations, snapshots };
            }
            const postDecisionSignal = await checkSignalFile();
            if (postDecisionSignal) {
              return {
                pollCount,
                exitReason: 'worker-done',
                violations: allViolations,
                snapshots,
                workerSignal: postDecisionSignal,
              };
            }
            continue;
          }
          exitReason = 'worker-done';
          return { pollCount, exitReason, violations: allViolations, snapshots };
        }
        console.log(`[run-monitor] run ${runId.slice(0, 8)} — transient idle recovered to working`);
        agentStatus = recoveredStatus;
      }

      if (signal.aborted) break;
      const waitingForOperator = recordOperatorWait(agentStatus === 'working');

      // 2. Capture pane + detect violations
      const violationContext = currentMonitorContext();
      const violations = waitingForOperator
        ? []
        : await observeViolations(
            runId,
            slotId,
            state,
            config,
            violationContext?.role,
            violationContext?.id,
          );

      if (signal.aborted) break;

      // 2a. An open worker question waits for a person: hand it to the operator.
      // A question handoff an earlier monitor left pending (gateway restart) is adopted.
      if (waitingForOperator) state.openQuestion = undefined;
      const pendingQuestion = getRun(runId)?.decisions.find(
        (decision) =>
          !decision.resolvedAt &&
          decision.type === 'monitor_interactive_handoff' &&
          decision.context?.workerQuestion === true,
      );
      const openQuestion =
        state.openQuestion && state.openQuestion.polls >= 2 ? state.openQuestion.text : undefined;
      if (pendingQuestion || openQuestion !== undefined) {
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — worker question open; ${pendingQuestion ? 'adopting its pending handoff' : 'handing off to the operator'}`,
        );
        const question = workerQuestionProbe(runId, slotId, config.pollIntervalMs, observeQuestion);
        let actionId: string;
        if (pendingQuestion) {
          actionId = await waitForMonitorDecision(runId, pendingQuestion, generation, question);
        } else {
          snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
          actionId = await createMonitorDecision(
            runId,
            'interactive_handoff',
            workerQuestionHandoffDescription(openQuestion ?? ''),
            undefined,
            question,
          );
        }
        state.openQuestion = undefined;
        if (actionId === 'abort') {
          exitReason = 'aborted';
          return { pollCount, exitReason, violations: allViolations, snapshots };
        }
        const postDecisionSignal = await checkSignalFile();
        if (postDecisionSignal) {
          return {
            pollCount,
            exitReason: 'worker-done',
            violations: allViolations,
            snapshots,
            workerSignal: postDecisionSignal,
          };
        }
        // Time spent waiting on the answer is not worker inactivity.
        state.operatorResumedAt = Date.now();
        continue;
      }

      // 2b. Soft budget: sample every poll until warned; after warn, retry nudge
      // delivery while unconfirmed, but only up to MAX_BUDGET_NUDGE_ATTEMPTS — each
      // unconfirmed attempt types the warning into the runner composer, so an
      // indefinitely busy pane would otherwise stack copies of it.
      // Dispatch can correct metrics.runner after monitoring starts. A verdict reached
      // about the previous id says nothing about this one, so the guard is told rather
      // than kept in a second latch beside its own state.
      const budgetRunner = getRun(runId)?.metrics.runner ?? null;
      if (state.budgetRunnerId !== undefined && state.budgetRunnerId !== budgetRunner) {
        state.delivery = advanceBudgetDelivery(state.delivery, { kind: 'runner-changed' });
      }
      state.budgetRunnerId = budgetRunner;
      // The guard runs until it has nothing left to learn or say — `budgetGuardSettled`
      // is the single answer to that, rather than a conjunction of latches.
      if (hasUsageBudget(config) && !budgetGuardSettled(state.delivery)) {
        const priorPhase = state.delivery.phase;
        const tick = await pollRunBudgetGuard({
          runId,
          slotId,
          maxTurns: config.maxTurns,
          maxTotalTokens: config.maxTotalTokens,
          delivery: state.delivery,
          budgetUsage: state.budgetUsage,
          monitorStartedAt: new Date(state.startedAt).toISOString(),
          budgetWindowId: state.budgetWindowId,
          generation,
          agentStatus,
          sendNudge: true,
        });
        state.budgetUsage = tick.budgetUsage;
        state.delivery = tick.delivery;
        if (priorPhase !== 'unenforceable' && state.delivery.phase === 'unenforceable') {
          console.warn(
            `[run-monitor] run ${runId.slice(0, 8)} — usage budget not enforceable for runner ${budgetRunner ?? 'unknown'}: ${state.delivery.operatorMessage}`,
          );
        }
        if (priorPhase !== 'abandoned' && state.delivery.phase === 'abandoned') {
          console.warn(
            `[run-monitor] run ${runId.slice(0, 8)} — budget warning unconfirmed after ${state.delivery.attempts} attempts; giving up on pane delivery`,
          );
        }
        // A skipped record is real usage nobody counted. It cannot fail the run closed —
        // large tool output is routine — but it must not stay invisible either.
        if (
          (tick.budgetUsage.skippedOversizedRecords ?? 0) >
          (state.budgetUsage.skippedOversizedRecords ?? 0)
        ) {
          console.warn(
            `[run-monitor] run ${runId.slice(0, 8)} — ${tick.budgetUsage.skippedOversizedRecords} transcript record(s) too large to parse; their usage is uncounted`,
          );
        }
        if (tick.unavailableReason && tick.unavailableReasonChanged) {
          console.warn(
            `[run-monitor] run ${runId.slice(0, 8)} — budget usage unavailable: ${tick.unavailableReason}`,
          );
        }
        if (tick.violation) {
          allViolations.push({
            type: tick.violation.type,
            message: tick.violation.message,
            timestamp: tick.violation.timestamp,
          });
          snapshots.push({
            timestamp: tick.violation.timestamp,
            trigger: 'violation',
            violation: { type: tick.violation.type, message: tick.violation.message },
          });
          console.warn(`[run-monitor] run ${runId.slice(0, 8)} — ${tick.violation.message}`);
          if (tick.nudgeSent && tick.violation.nudgeSent) {
            snapshots.push({ timestamp: tick.violation.nudgeSent, trigger: 'nudge' });
          }
        }
      }

      // 3. Handle violations
      for (const v of violations) {
        broadcastFn(Events.MONITOR_VIOLATION, { violation: v });
        allViolations.push({ type: v.type, message: v.message, timestamp: v.timestamp });
        snapshots.push({
          timestamp: v.timestamp,
          trigger: 'violation',
          violation: { type: v.type, message: v.message },
        });

        if (v.type === 'error') {
          console.log(
            `[run-monitor] run ${runId.slice(0, 8)} — runner unavailable; blocking instead of nudging: ${v.message}`,
          );
          snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
          const actionId = await createMonitorDecision(
            runId,
            'runner_unavailable',
            `${v.message} Restore the provider account or authentication in the retained runner pane, then choose Continue. The worktree and current task state are preserved.`,
          );
          if (actionId === 'abort') {
            exitReason = 'aborted';
            return { pollCount, exitReason, violations: allViolations, snapshots };
          }
          // Same as the observed-failure path: Continue has to reach the worker.
          const failedAt = Date.parse(v.timestamp);
          await deliverRunnerResume(v.message, Number.isFinite(failedAt) ? failedAt : undefined);
          continue;
        }

        if (v.type === 'stuck' || v.type === 'idle' || v.type === 'waiting') {
          const latestRun = getRun(runId);
          if (!latestRun) {
            exitReason = 'error';
            return { pollCount, exitReason, violations: allViolations, snapshots };
          }

          if (shouldHoldForInteractivePrComplete(latestRun)) {
            console.log(
              `[run-monitor] run ${runId.slice(0, 8)} — interactive PR-complete handoff (${v.type}), blocking instead of nudging`,
            );
            snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
            const actionId = await createMonitorDecision(
              runId,
              'interactive_handoff',
              `${INTERACTIVE_HANDOFF_DESCRIPTION}\n\nMonitor note: ${v.message}`,
            );
            if (actionId === 'abort') {
              exitReason = 'aborted';
              return { pollCount, exitReason, violations: allViolations, snapshots };
            }
            const postDecisionSignal = await checkSignalFile();
            if (postDecisionSignal) {
              return {
                pollCount,
                exitReason: 'worker-done',
                violations: allViolations,
                snapshots,
                workerSignal: postDecisionSignal,
              };
            }
            continue;
          } else if (shouldSkipMonitorNudge(latestRun, v, agentStatus)) {
            console.log(
              `[run-monitor] run ${runId.slice(0, 8)} — skipping ${v.type} nudge (human gate or live worker)`,
            );
          } else if (
            latestRun.engineState?.evalExperiment?.blind &&
            isArtifactOnlyRun(latestRun) &&
            (latestRun.metrics.nudgeCount >= config.maxNudges ||
              !(await workerNudgesSupported(latestRun, slotId)))
          ) {
            // No operator answers a blind trial's decision: an idle worker that
            // nudges cannot move ends the trial as its blocked, measured output.
            const reason = `Blind trial worker went ${v.type} without a terminal mark and no nudge can move it: ${v.message}`;
            console.log(`[run-monitor] run ${runId.slice(0, 8)} — ${reason}`);
            return {
              pollCount,
              exitReason: 'worker-done',
              violations: allViolations,
              snapshots,
              workerSignal: {
                status: 'blocked',
                outcome: 'partial',
                disposition: 'blocked',
                reason,
                timestamp: new Date().toISOString(),
              },
            };
          } else if (latestRun.metrics.nudgeCount >= config.maxNudges) {
            // Max nudges exceeded — create decision
            console.log(
              `[run-monitor] run ${runId.slice(0, 8)} — max nudges (${config.maxNudges}), creating decision`,
            );
            snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
            const actionId = await createMonitorDecision(
              runId,
              'max_nudges',
              `Worker exceeded ${config.maxNudges} nudges — may need manual intervention`,
            );
            if (actionId === 'abort') {
              exitReason = 'aborted';
              return { pollCount, exitReason, violations: allViolations, snapshots };
            }
            // "continue" — reset nudge count and resume
            updateRun(runId, { metrics: { ...latestRun.metrics, nudgeCount: 0 } });
          } else if (await workerNudgesSupported(latestRun, slotId)) {
            const nudgeContext = currentMonitorContext();
            if (await sendNudge(runId, slotId, v, nudgeContext?.role, nudgeContext?.id)) {
              snapshots.push({ timestamp: new Date().toISOString(), trigger: 'nudge' });
            }
          } else {
            const description = runnerTmuxNudgeUnsupportedDescription(
              latestRun.metrics.runner,
              launchCommandForRun(latestRun),
              v.type,
              await loadSlotVars(slotId),
            );
            console.log(
              `[run-monitor] run ${runId.slice(0, 8)} — ${description}; escalating to decision`,
            );
            snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
            const actionId = await createMonitorDecision(runId, 'runner_waiting', description);
            if (actionId === 'abort') {
              exitReason = 'aborted';
              return { pollCount, exitReason, violations: allViolations, snapshots };
            }
          }
        }
      }

      // 4. Persist monitor state to Run (survives gateway restart)
      const currentForPersist = getRun(runId);
      // A replayed monitor owns this run's monitor state now. This loop's
      // snapshot — window start, nudge view, gate credit, progress timestamps —
      // describes a window nobody is in, so publishing it would hand the
      // replacement the retiring loop's accounting: a fresh window charged for
      // cards it never showed, or a restored old progress timestamp that makes
      // the replacement skip its own snapshots. The loop keeps observing until it
      // unwinds; it just stops writing.
      //
      // Replay clears monitorState outright and takes a new generation, so an
      // absent state is not proof that this loop may write: the generation is.
      const ownsMonitorState =
        (currentForPersist?.engineState?.generation ?? 0) === generation &&
        (!currentForPersist?.monitorState ||
          (monitorWindowMatches(currentForPersist.monitorState, state.startedAt) &&
            budgetWindowIdOf(currentForPersist.monitorState) === state.budgetWindowId));
      if (currentForPersist && ownsMonitorState) {
        const structuredProgressAt = new Date(state.lastStructuredProgressAt).toISOString();
        const announceProgress = structuredProgressMovedMinute(
          currentForPersist.monitorState?.lastStructuredProgressAt,
          structuredProgressAt,
        );
        updateRun(runId, {
          monitorState: {
            nudgeCount: currentForPersist.metrics.nudgeCount,
            lastPollAt: new Date().toISOString(),
            startedAt: new Date(state.startedAt).toISOString(),
            budgetWindowId: state.budgetWindowId,
            lastPaneHash: state.lastPaneHash,
            lastStructuredProgressAt: structuredProgressAt,
            operatorWaitMs: state.operatorWaitMs,
            // This loop's view of the gate credit is a snapshot, not the only
            // one: a replayed monitor sharing this window can be holding a card
            // open right now, and within one window the credit only grows, so the
            // larger total is the live one. The window itself is fenced above.
            gateWaitMs: Math.max(gateWait.ms, currentForPersist.monitorState?.gateWaitMs ?? 0),
            ...(currentForPersist.monitorState?.gateWaitStartedAt
              ? {
                  gateWaitStartedAt: currentForPersist.monitorState.gateWaitStartedAt,
                  ...(currentForPersist.monitorState.gateWaitDecisionId
                    ? { gateWaitDecisionId: currentForPersist.monitorState.gateWaitDecisionId }
                    : {}),
                }
              : {}),
            ...(state.operatorResumedAt
              ? { operatorResumedAt: new Date(state.operatorResumedAt).toISOString() }
              : {}),
            // The guard produces this record; this write must not delete it.
            // Rebuilding monitorState without it dropped the whole warn-once fact
            // on every poll, so a restart or a second Pause/Resume typed the same
            // warning into the same pane again. Carried, never merged: whatever the
            // guard last wrote for this window stands.
            ...(currentForPersist.monitorState?.budgetDelivery
              ? {
                  budgetDelivery: currentForPersist.monitorState.budgetDelivery,
                  budgetDeliveryWindow:
                    currentForPersist.monitorState.budgetDeliveryWindow ?? state.budgetWindowId,
                }
              : {}),
            budgetUsage: state.budgetUsage,
          },
        });
        // The monitor's own start seeds its stuck timer; it is not progress.
        if (state.lastStructuredProgressAt > state.startedAt) {
          mirrorMonitorStepProgress(currentForPersist, structuredProgressAt);
        }
        // The Runs list times worker progress from this; per-poll writes stay quiet.
        if (announceProgress) broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
      }

      // 5. Check total timeout. Elapsed time alone never stops a progressing worker:
      // it times out once it also has no structured activity for the stuck window.
      const elapsed = Date.now() - state.startedAt - state.operatorWaitMs - gateWait.ms;
      if (
        !waitingForOperator &&
        elapsed > config.totalTimeoutMs &&
        Date.now() - inactivityStartMs(state) > config.stuckTimeoutMs
      ) {
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — total timeout (${config.totalTimeoutMs / 60000}min)`,
        );
        snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
        const timeoutRun = getRun(runId);
        if (timeoutRun && holdIfMissingSignal(timeoutRun)) {
          const actionId = await createMonitorDecision(
            runId,
            'interactive_handoff',
            `${INTERACTIVE_HANDOFF_DESCRIPTION}\n\nMonitor note: exceeded ${config.totalTimeoutMs / 60000} minute timeout.`,
          );
          if (actionId === 'abort') {
            exitReason = 'aborted';
            return { pollCount, exitReason, violations: allViolations, snapshots };
          }
          const postDecisionSignal = await checkSignalFile();
          if (postDecisionSignal) {
            return {
              pollCount,
              exitReason: 'worker-done',
              violations: allViolations,
              snapshots,
              workerSignal: postDecisionSignal,
            };
          }
          // Avoid immediately reopening the same timeout decision if the operator resolved the
          // handoff but the signal read races with a file write/delete.
          state.startedAt = Date.now();
          gateWait.ms = 0;
          persistMonitorWindowStart(runId, state.startedAt);
          continue;
        }
        const actionId = await createMonitorDecision(
          runId,
          'timeout',
          `Run exceeded ${config.totalTimeoutMs / 60000} minute timeout`,
        );
        if (actionId === 'abort') {
          exitReason = 'aborted';
          return { pollCount, exitReason, violations: allViolations, snapshots };
        }
        // "continue" — extend by another full timeout period
        state.startedAt = Date.now();
        gateWait.ms = 0;
        persistMonitorWindowStart(runId, state.startedAt);
      }
    }
    exitReason = 'cancelled';
    return { pollCount, exitReason, violations: allViolations, snapshots };
  } finally {
    unsubSignal();
    const current = getRun(runId);
    // A replacement monitor may own the same attempt at the same generation.
    // Clear only the exact projection this instance published.
    if (
      projectedWait &&
      current?.waitingForOperator === projectedWait &&
      (current.engineState?.generation ?? 0) === generation
    ) {
      updateRun(runId, { waitingForOperator: undefined });
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    }
  }
}

// ─── Violation detection ───

async function detectViolations(
  runId: string,
  slotId: string,
  state: MonitorState,
  config: MonitorConfig,
  role?: AgentRole,
  contextId?: string,
): Promise<MonitorViolation[]> {
  const violations: MonitorViolation[] = [];
  const now = Date.now();

  try {
    if (getRun(runId)?.transport === 'native') {
      const snapshot = await readNativeWorkerSnapshot(runId, role, contextId);
      if (snapshot.session.state === 'running') state.lastStructuredProgressAt = now;
      // Permission/question requests belong to the user. A monitor nudge cannot answer them.
      const question = nativePendingRequestText(snapshot.pendingRequests);
      trackOpenQuestion(state, question, true);
      if (question !== null) return violations;
      if (
        snapshot.session.state === 'idle' &&
        !snapshot.pendingRequests.length &&
        now - inactivityStartMs(state) > config.stuckTimeoutMs
      )
        violations.push({
          slotId,
          role,
          contextId,
          type: 'stuck',
          message: `Native worker idle without a terminal task signal for ${Math.round((now - state.lastStructuredProgressAt) / 60000)} minutes`,
          nudgeSent: null,
          timestamp: new Date(now).toISOString(),
        });
      return violations;
    }
    const vars = await loadSlotVars(slotId);
    const runner = getRun(runId)?.metrics.runner;
    const target = await resolveAgentTarget(slotId, { runId, role, contextId });
    const questionReader = getRunnerObservability(target.runner ?? runner)?.getPendingQuestion;
    const reading = questionReader ? await questionReader(vars, target.target) : undefined;
    if (reading?.value) {
      trackOpenQuestion(state, reading.value, true);
      return violations;
    }
    const paneContent = await capturePaneContent(vars, runId, role, contextId);
    const runnerBlocker = monitorRunnerBlockerViolation({
      paneContent,
      runner,
      slotId,
      role,
      contextId,
      timestamp: new Date(now).toISOString(),
    });
    if (runnerBlocker) {
      state.openQuestion = undefined;
      return [runnerBlocker];
    }
    // No structured question does not rule out an existing permission gate.
    const question = paneOpenQuestion(paneContent);
    trackOpenQuestion(state, question);
    if (question !== null) return violations;
    const stuckState = await evaluateMonitorStuckForRunner({
      vars,
      target: target.target,
      runner,
      now,
      lastProgressAt: inactivityStartMs(state),
      stuckTimeoutMs: config.stuckTimeoutMs,
    });
    if (reportRunnerProgressWarning(runId, 'monitor', stuckState.turnState, now))
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    if (stuckState.kind === 'making-progress')
      state.lastStructuredProgressAt = stuckState.lastProgressAt;
    if (stuckState.stuck) {
      const sinceProgress = now - stuckState.lastProgressAt;
      violations.push({
        slotId,
        role,
        contextId,
        type: 'stuck',
        message: `No structured runner activity for ${Math.round(sinceProgress / 60000)} minutes`,
        nudgeSent: null,
        timestamp: new Date().toISOString(),
      });
    }

    const strippedContent = stripRunnerNoise(paneContent, runner);
    const paneHash = simpleHash(strippedContent);

    // Waiting still uses the composer prompt (permission / input gates). Stuck
    // never does — Cursor queues orchestrator text as a follow-ups overlay while
    // a tool is running, and that overlay is not idleness.
    if (paneHash !== state.lastPaneHash) {
      state.lastPaneHash = paneHash;
      state.lastPaneChangeAt = now;
    }

    const sincePaneChange = now - state.lastPaneChangeAt;

    // Waiting: input prompt visible in the last few content lines. Scan the
    // last 5 stripped lines rather than just the tail — Claude Code renders
    // `❯` inside a bordered prompt box, so the `❯` line isn't always last
    // even after footer stripping.
    const strippedLines = strippedContent
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const tailLines = strippedLines.slice(-5);
    const promptLine = tailLines.find((line) => runnerLineLooksWaiting(line, runner));
    if (
      promptLine &&
      sincePaneChange > 3 * 60_000 &&
      stuckState.kind !== 'making-progress' &&
      stuckState.kind !== 'unproven'
    ) {
      violations.push({
        slotId,
        role,
        contextId,
        type: 'waiting',
        message: `Agent waiting for input: "${promptLine.slice(0, 60)}"`,
        nudgeSent: null,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err) {
    state.openQuestion = undefined;
    console.warn(
      `[run-monitor] violation detection failed for run ${runId.slice(0, 8)} role=${role ?? '-'}: ${(err as Error).message}`,
    );
  }

  return violations;
}

interface MonitorLivenessReaders {
  turn: typeof readRunnerTurnState;
  native: typeof readNativeWorkerSnapshot;
  slot: typeof loadSlotVars;
  target: typeof resolveAgentTarget;
  exec: typeof execOnSlot;
  process: typeof probeRunnerDescendantPid;
}

/** A live worker can wait between turns without completing its task. */
export async function checkAgentLive(
  slotId: string,
  runner?: string | null,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
  readers: Partial<MonitorLivenessReaders> = {},
): Promise<AgentLiveStatus> {
  const source = {
    turn: readRunnerTurnState,
    native: readNativeWorkerSnapshot,
    slot: loadSlotVars,
    target: resolveAgentTarget,
    exec: execOnSlot,
    process: probeRunnerDescendantPid,
    ...readers,
  };
  try {
    if (runId && getRun(runId)?.transport === 'native')
      return nativeWorkerLiveStatus(await source.native(runId, role, contextId));
    const vars = await source.slot(slotId);
    if (!vars.session) return 'idle';
    const session = (await source.target(slotId, { runId, role, contextId })).target;
    const turn = await source.turn(vars, session, runner ?? '');

    if (
      turn?.confidence === 'high' &&
      turn.source !== 'pane' &&
      turn.source !== 'unknown' &&
      turn.failure
    ) {
      // A dropped model connection ends the turn, not the worker: the waiting and stuck nudges
      // continue it (F328). Without the runner's transport classification it is genuine.
      if (turn.failureKind !== 'transport')
        throw new RunnerExecutionError(turn.failure, turn.observedAt);
    }
    if (runId) {
      const currentRun = getRun(runId);
      if (currentRun) {
        const { captureRunnerReasoningReceipt } = await import('../runners/reasoning-receipt.js');
        await captureRunnerReasoningReceipt(
          currentRun,
          selectAgentContext(currentRun, { role, contextId }),
          vars,
        );
      }
    }
    const r = await source.exec(
      vars,
      tmuxShellSnippet(
        `list-panes -t ${shellQuote(session)} -F '#{pane_pid}' 2>/dev/null | head -1`,
      ),
    );
    if (r.exitCode !== 0) return 'unknown';
    const panePid = r.stdout.trim();
    if (!panePid) return 'no-tmux';
    const process = await source.process(vars, panePid, runner);
    return process.state === 'present'
      ? 'working'
      : process.state === 'absent'
        ? 'idle'
        : 'unknown';
  } catch (err) {
    if (err instanceof RunnerExecutionError) throw err;
    console.warn(
      `[run-monitor] live agent check failed for slot=${slotId} run=${runId?.slice(0, 8) ?? '-'} role=${role ?? '-'}: ${(err as Error).message}`,
    );
    return 'unknown';
  }
}

async function waitForWorkerStart(
  slotId: string,
  runner?: string | null,
  timeoutMs = 10_000,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
): Promise<AgentLiveStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: AgentLiveStatus = 'idle';
  while (Date.now() < deadline) {
    lastStatus = await checkAgentLive(slotId, runner, runId, role, contextId);
    if (lastStatus === 'working') return lastStatus;
    await sleep(500);
  }
  return lastStatus;
}

/** Reports whether the worker's question is still open, for the handoff watcher. */
function workerQuestionProbe(
  runId: string,
  slotId: string,
  pollMs: number,
  read: typeof readOpenWorkerQuestion = readOpenWorkerQuestion,
): HandoffQuestionProbe {
  return {
    pollMs,
    open: async () => {
      const run = getRun(runId);
      const ctx = run && selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
      return (await read(runId, slotId, ctx?.role, ctx?.id)) !== null;
    },
  };
}

/** The question the worker is waiting on now, or null. */
async function readOpenWorkerQuestion(
  runId: string,
  slotId: string,
  role?: AgentRole,
  contextId?: string,
): Promise<string | null> {
  if (getRun(runId)?.transport === 'native')
    return nativePendingRequestText(
      (await readNativeWorkerSnapshot(runId, role, contextId)).pendingRequests,
    );
  const vars = await loadSlotVars(slotId);
  const target = await resolveAgentTarget(slotId, { runId, role, contextId });
  const reader = getRunnerObservability(
    target.runner ?? getRun(runId)?.metrics.runner,
  )?.getPendingQuestion;
  if (reader) {
    const reading = await reader(vars, target.target);
    if (!reading) throw new Error('worker question state is unavailable');
    if (reading.value !== null) return reading.value;
  }
  const pane = await capturePaneContent(vars, runId, role, contextId);
  // A live runner pane always renders something; an empty capture is unreadable, not answered.
  if (!pane.trim()) throw new Error('worker pane capture is empty');
  return paneOpenQuestion(pane);
}

async function capturePaneContent(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
): Promise<string> {
  const session = (await resolveAgentTarget(vars.slotId, { runId, role, contextId })).target;
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`capture-pane -p -t ${shellQuote(session)} 2>/dev/null | tail -20`),
  );
  return result.stdout;
}

// ─── Nudge sending ───

async function sendNudge(
  runId: string,
  slotId: string,
  violation: MonitorViolation,
  role?: AgentRole,
  contextId?: string,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  if (!(await workerNudgesSupported(run, slotId))) {
    return false;
  }

  const nudgeMsg = buildNudgeMessage(violation);

  try {
    if (run.transport === 'native') {
      const result = await sendNativeWorkerInstruction({
        runId,
        slotId,
        role,
        contextId,
        key: `monitor:${violation.type}:${run.metrics.nudgeCount}`,
        text: nudgeMsg,
      });
      if (result !== 'confirmed') return false;
      const latest = getRun(runId);
      if (!latest) return false;
      updateRun(runId, {
        metrics: { ...latest.metrics, nudgeCount: latest.metrics.nudgeCount + 1 },
      });
      await persistRunNow(getRun(runId)!, 'native monitor nudge');
      violation.nudgeSent = new Date().toISOString();
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
      return true;
    }
    const vars = await loadSlotVars(slotId);
    const context = selectAgentContext(run, { role, contextId });
    const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;
    if (violation.type === 'stuck' || violation.type === 'idle') {
      const runner = run.metrics.runner ?? 'claude';
      const activity = await readRunnerActivityFromObservability(vars, session, runner);
      const turnState = await readRunnerTurnState(vars, session, runner);
      const kind = classifyMonitorProgress({
        activity,
        turnState,
        backgroundWork: await readRunnerBackgroundWorkState(vars, session, runner),
      });
      if (!shouldDeliverStuckNudge(kind)) {
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — skipping ${violation.type} nudge (${kind} runner activity)`,
        );
        return false;
      }
    }
    const retainedSession = resolveRunRetainedSessionBinding(run, context);
    const sent = await sendRunnerInstructionSafely(
      vars,
      session,
      run.metrics.runner ?? 'claude',
      nudgeMsg,
      'run-monitor',
      undefined,
      // ADR-032 Phase 3A: persist a hook-only degraded hold through the ADR-031 audit (not just a
      // console warning); broadcastFn flips the degraded-audit flag in the UI on write failure.
      {
        recovery: { runId, emit: broadcastFn },
        ...retainedSessionSendOption(retainedSession),
      },
    );
    if (!sent) return false;

    // Update nudge count
    const nudgeCount = run.metrics.nudgeCount + 1;
    updateRun(runId, { metrics: { ...run.metrics, nudgeCount } });
    violation.nudgeSent = new Date().toISOString();

    console.log(
      `[run-monitor] nudge #${nudgeCount} sent to run ${runId.slice(0, 8)}: ${violation.type}`,
    );
    broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    return true;
  } catch (err) {
    console.error(
      `[run-monitor] nudge failed for run ${runId.slice(0, 8)}: ${(err as Error).message}`,
    );
    return false;
  }
}

function buildNudgeMessage(violation: MonitorViolation): string {
  switch (violation.type) {
    case 'stuck':
      return '[Orchestrator] You appear stuck. Report your current status in TASK.md and continue from where you left off.';
    case 'idle':
      return '[Orchestrator] You appear idle. Report current status in TASK.md.';
    case 'waiting':
      return '[Orchestrator] Continue without waiting. Follow TASK.md exactly.';
    case 'budget':
      return buildUsageBudgetNudgeMessage(violation.message);
    case 'error':
      // The operator cleared the runner failure. The pane still holds the turn
      // that died, so say what to do with it rather than just "continue".
      return '[Orchestrator] The runner is available again. Continue the current task from where it stopped, per TASK.md; do not start over.';
    default:
      return '[Orchestrator] Continue working on the current task.';
  }
}

/**
 * Outcome of one one-shot pane instruction.
 *
 * `not-attempted` means the pane was never touched, so the attempt must not count
 * against MAX_BUDGET_NUDGE_ATTEMPTS — otherwise a few transient holds would burn the
 * cap and the worker would never hear about a real breach.
 */
export type WorkerInstructionDelivery = 'confirmed' | 'attempted' | 'queued' | 'not-attempted';

type ArtifactTerminalCommand = NonNullable<ReturnType<typeof artifactTerminalCommandForSignal>>;
/** A worker notice's delivery, or `no-worker` for a scripted run. */
type ArtifactContractNotice = WorkerInstructionDelivery | 'no-worker';

/** What the artifact-contract card says about the notice it sent the worker. */
function artifactContractNoticeText(
  notice: ArtifactContractNotice,
  terminalCommand: ArtifactTerminalCommand,
): string {
  switch (notice) {
    case 'confirmed':
      return 'The worker was notified.';
    case 'attempted':
    case 'queued':
      return 'The notice may not have reached the worker yet: check the worker before sending it again.';
    case 'no-worker':
      return 'This scripted run has no worker to notify.';
    case 'not-attempted':
      return `The worker was not notified: tell it to fix the problem below and run ./mark ${terminalCommand} again.`;
  }
}

/**
 * One-shot instruction into the worker pane: a usage-budget warning, the resume
 * that follows an operator clearing a runner failure, or an artifact-contract
 * notice. Does not increment metrics.nudgeCount (stuck/idle max_nudges is a
 * separate escalation budget, and a provider outage the operator fixed must not
 * burn it).
 *
 * The caller owns the exact text, the dedup key and the send channel. This used
 * to wrap every message as a usage-budget warning, which told a worker being
 * resumed after a provider outage to `mark` the current checklist item.
 *
 * Returns `confirmed` only when the instruction was accepted and submitted. Expected
 * unavailability (missing run, non-tmux-nudgeable runner) returns `not-attempted`
 * without throwing. Unexpected delivery failures propagate so callers do not stamp a
 * false nudgeSent.
 */
export async function sendOneShotWorkerInstruction(
  runId: string,
  slotId: string,
  instruction: { text: string; key: string; channel: string; acceptanceSinceMs?: number },
  role?: AgentRole,
  contextId?: string,
): Promise<WorkerInstructionDelivery> {
  const run = getRun(runId);
  if (!run) return 'not-attempted';
  if (!(await workerNudgesSupported(run, slotId))) {
    return 'not-attempted';
  }

  if (run.transport === 'native')
    return sendNativeWorkerInstruction({
      runId,
      slotId,
      role,
      contextId,
      key: instruction.key,
      text: instruction.text,
    });
  const vars = await loadSlotVars(slotId);
  const context = selectAgentContext(run, { role, contextId });
  const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;

  const retainedSession = resolveRunRetainedSessionBinding(run, context);
  const outcome = await sendRunnerInstructionWithOutcome(
    vars,
    session,
    run.metrics.runner ?? 'claude',
    instruction.text,
    instruction.channel,
    undefined,
    {
      recovery: { runId, emit: broadcastFn },
      acceptanceSinceMs: instruction.acceptanceSinceMs,
      ...retainedSessionSendOption(retainedSession),
    },
  );
  // A hold that never reached the composer left nothing behind, so it must not spend an
  // attempt — three of them would otherwise exhaust the budget during a hook lapse and
  // the worker would never be told. Text that landed unconfirmed is a spent attempt.
  if (outcome === 'held-untouched') {
    console.log(
      `[run-monitor] ${instruction.key} instruction held without reaching the composer for run ${runId.slice(0, 8)}`,
    );
    return 'not-attempted';
  }
  if (outcome === 'typed-unconfirmed') return 'attempted';
  console.log(
    `[run-monitor] ${instruction.key} instruction sent to run ${runId.slice(0, 8)}: ${instruction.text.slice(0, 120)}`,
  );
  broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
  return 'confirmed';
}

/**
 * Pure warn-once budget decision used by the monitor and focused tests.
 * When usage exceeds the ceiling and not yet warned, returns the violation
 * message and next budgetWarned=true; otherwise no emission.
 */
export function applyBudgetWarnOnce(input: {
  turns: number | null;
  totalTokens: number | null;
  maxTurns: number | null;
  maxTotalTokens: number | null;
  budgetWarned: boolean;
  flowType?: string;
}):
  | { emit: false; budgetWarned: boolean }
  | { emit: true; budgetWarned: true; message: string; reasons: string[] } {
  if (input.budgetWarned) return { emit: false, budgetWarned: true };
  const evaluation = evaluateFlowUsageBudget(
    { turns: input.turns, totalTokens: input.totalTokens },
    { maxTurns: input.maxTurns, maxTotalTokens: input.maxTotalTokens },
  );
  if (!evaluation.exceeded) return { emit: false, budgetWarned: false };
  return {
    emit: true,
    budgetWarned: true,
    message: formatUsageBudgetMessage(input.flowType, evaluation),
    reasons: evaluation.reasons,
  };
}

export type PollBudgetGuardStepResult = {
  /** The guard's state after this poll. The only carrier of delivery progress. */
  delivery: BudgetDeliveryState;
  budgetUsage: BudgetUsageSampleState;
  sampleTurns: number | null;
  sampleTotalTokens: number | null;
  /** Turns charged toward the soft ceiling. Identical to the sample: see budgetUsage. */
  chargeTurns: number | null;
  chargeTotalTokens: number | null;
  availability: string;
  unavailableReason?: string;
  unavailableReasonChanged: boolean;
  violation: MonitorViolation | null;
  nudgeSent: boolean;
  /** The runner exposes no session usage, so ceilings can never be enforced for it. */
  unsupportedRunner: boolean;
};

export { MAX_BUDGET_NUDGE_ATTEMPTS, MAX_BUDGET_NUDGE_DEFERRAL_MS };

/**
 * Whether the runner is mid-turn, from its structured progress verdict.
 *
 * Read here rather than inside the send so the guard has exactly one place that decides
 * whether it may deliver. Splitting that decision across the policy layer and the sender
 * is how two busy detectors came to disagree about which holds counted.
 */
async function isRunnerMidTurn(
  runId: string,
  slotId: string,
  role?: AgentRole,
  contextId?: string,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  try {
    if (run.transport === 'native') {
      const snapshot = await readNativeWorkerSnapshot(runId, role, contextId);
      return snapshot.session.state !== 'idle' || snapshot.pendingRequests.length > 0;
    }
    const vars = await loadSlotVars(slotId);
    const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;
    const runner = run.metrics.runner ?? 'claude';
    const progress = classifyMonitorProgress({
      activity: await readRunnerActivityFromObservability(vars, session, runner),
      turnState: await readRunnerTurnState(vars, session, runner),
      backgroundWork: await readRunnerBackgroundWorkState(vars, session, runner),
    });
    return progress === 'making-progress';
  } catch (error) {
    // An unreadable progress signal is not evidence the runner is busy. Treating it as
    // busy would hold the warning behind a hook lapse; the send helper owns its own
    // degraded window and the attempt cap bounds the result.
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — runner progress unreadable: ${(error as Error).message}`,
    );
    return run.transport === 'native';
  }
}

/**
 * One monitor poll of the soft usage budget. Runner resolution and persistence
 * are owned by pollRunBudgetGuard, the production entry used by monitorRun.
 */
export async function pollBudgetGuardStep(params: {
  runId: string;
  slotId: string;
  flowType: FlowType;
  runner?: string | null;
  runnerSessionPath?: string | null;
  maxTurns: number | null;
  maxTotalTokens: number | null;
  /** Guard state carried from the previous poll. */
  delivery: BudgetDeliveryState;
  budgetUsage: BudgetUsageSampleState;
  agentStatus: AgentLiveStatus;
  /** When false, skip tmux nudge (CLI/local proof without a live pane). */
  sendNudge: boolean;

  /**
   * Optional local host stub for focused tests. Production monitor always loads real vars.
   */
  localVarsStub?: { host: string; machine: string; slotId: string; remoteRepo?: string };
  /** Test seam for confirmed-delivery retry behavior; production uses sendOneShotWorkerInstruction. */
  deliverNudge?: typeof sendOneShotWorkerInstruction;
  /** Test seam for the runner's turn state; production reads runner observability. */
  runnerMidTurnStub?: boolean;
}): Promise<PollBudgetGuardStepResult> {
  const vars = params.localVarsStub
    ? (params.localVarsStub as Awaited<ReturnType<typeof loadSlotVars>>)
    : await loadSlotVars(params.slotId);
  const priorUnavailable = params.budgetUsage.unavailableReason;
  const sample: BudgetUsageSampleResult =
    getRun(params.runId)?.transport === 'native'
      ? {
          turns: null,
          totalTokens: null,
          availability: 'unavailable',
          unavailableReason: 'Native worker usage accounting is unavailable',
          enforcementFailure: true,
          unsupportedRunner: true,
          nextState: {
            ...params.budgetUsage,
            unavailableReason: 'Native worker usage accounting is unavailable',
          },
        }
      : await sampleBudgetUsage({
          slotId: params.slotId,
          vars,
          runner: params.runner,
          runnerSessionPath: params.runnerSessionPath,
          prior: params.budgetUsage,
        });
  let violation: MonitorViolation | null = null;
  let nudgeSent = false;

  // Counters already measure only this run: providers report increments and a warm
  // handoff starts them at the pin. There is nothing left to subtract.
  const budgetUsage: BudgetUsageSampleState = sample.nextState;

  // What this poll observed, as one event. Nothing else in here may change the guard's
  // mind — the transition function owns that, so a later observation cannot silently
  // overwrite an earlier conclusion the way a shared message variable could.
  let event: BudgetDeliveryEvent;
  if (sample.enforcementFailure) {
    // Neither a runner without a session-usage provider (cursor, grok, …) nor a
    // transcript that moved under us is something the worker did, so both are recorded
    // for the operator rather than turned into a scope accusation.
    const reason = sample.unsupportedRunner
      ? `usage budget enforcement unsupported (${sample.unavailableReason ?? 'runner exposes no session usage'}). ` +
        'Budget ceilings are not enforced for this runner; no worker action is implied.'
      : `usage budget accounting lost (${sample.unavailableReason ?? 'transcript continuity broken'}). ` +
        'Ceilings are no longer enforced for this run; no worker action is implied.';
    // A runner with no provider can never gain one, and lost transcript integrity is
    // latched by the sampler. Anything that can clear must not retire the run.
    event = {
      kind: 'accounting-unenforceable',
      message: reason,
      permanent: sample.unsupportedRunner === true || sample.accountingIntegrityLost === true,
    };
  } else if (sample.availability !== 'unavailable') {
    const evaluation = evaluateFlowUsageBudget(
      { turns: sample.turns, totalTokens: sample.totalTokens },
      { maxTurns: params.maxTurns, maxTotalTokens: params.maxTotalTokens },
    );
    event = evaluation.exceeded
      ? { kind: 'usage-breached', message: formatUsageBudgetMessage(params.flowType, evaluation) }
      : { kind: 'usage-within-budget' };
  } else {
    // Unavailable without an enforcement failure is a transient read; nothing learned.
    event = { kind: 'usage-within-budget' };
  }

  const priorDelivery = params.delivery;
  let delivery = advanceBudgetDelivery(priorDelivery, event);

  const runForContext = getRun(params.runId);
  const context = runForContext
    ? selectAgentContext(runForContext, { role: primaryRoleForFlow(params.flowType) })
    : undefined;
  const raiseViolation = (message: string): MonitorViolation => ({
    slotId: params.slotId,
    role: context?.role,
    contextId: context?.id,
    type: 'budget',
    message,
    nudgeSent: null,
    timestamp: new Date().toISOString(),
  });

  // A phase leaving `ok` is the one-shot: it is what the operator is told about.
  if (priorDelivery.phase === 'ok' && delivery.phase !== 'ok') {
    violation = raiseViolation(
      delivery.pendingMessage ?? delivery.operatorMessage ?? 'usage budget',
    );
  }

  if (params.sendNudge) {
    const runnerMidTurn =
      params.runnerMidTurnStub ??
      (await isRunnerMidTurn(params.runId, params.slotId, context?.role, context?.id));
    const decision = budgetDeliveryDecision(delivery, { runnerMidTurn, now: Date.now() });
    if (decision.deliver) {
      const run = getRun(params.runId);
      const deliveryViolation = violation ?? raiseViolation(decision.message);
      if (run && !(await workerNudgesSupported(run, params.slotId))) {
        // Waiting cannot help: this runner will never accept a pane instruction.
        delivery = advanceBudgetDelivery(delivery, {
          kind: 'delivery-impossible',
          message: `runner ${run.metrics.runner ?? 'unknown'} cannot receive pane instructions`,
        });
      } else if (run && !shouldSkipMonitorNudge(run, deliveryViolation, params.agentStatus)) {
        try {
          const outcome = await (params.deliverNudge ?? sendOneShotWorkerInstruction)(
            params.runId,
            params.slotId,
            {
              text: buildUsageBudgetNudgeMessage(decision.message),
              key: 'budget',
              channel: 'run-monitor-budget',
            },
            context?.role,
            context?.id,
          );
          nudgeSent = outcome === 'confirmed';
          delivery = advanceBudgetDelivery(
            delivery,
            outcome === 'confirmed'
              ? { kind: 'delivery-confirmed' }
              : outcome === 'attempted'
                ? { kind: 'delivery-typed' }
                : { kind: 'delivery-held', now: Date.now() },
          );
          if (nudgeSent && violation) violation.nudgeSent = new Date().toISOString();
        } catch (err) {
          // The send helper reports a mutated pane as `attempted` rather than throwing,
          // so a throw here is a fault around it and the pane state is unknown. Treat it
          // as a hold: it starts the bound without spending an attempt.
          console.warn(
            `[run-monitor] budget nudge delivery failed for run ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
          );
          delivery = advanceBudgetDelivery(delivery, { kind: 'delivery-held', now: Date.now() });
        }
      }
    } else if (delivery.phase === 'breach-pending') {
      // Owed but not now — the runner is mid-turn. Recording the hold is what bounds it.
      delivery = advanceBudgetDelivery(delivery, { kind: 'delivery-held', now: Date.now() });
    }
  }

  return {
    delivery,
    budgetUsage,
    sampleTurns: sample.turns,
    sampleTotalTokens: sample.totalTokens,
    chargeTurns: sample.turns,
    chargeTotalTokens: sample.totalTokens,
    availability: sample.availability,
    unavailableReason: sample.unavailableReason,
    unavailableReasonChanged: Boolean(
      sample.availability === 'unavailable' &&
      sample.unavailableReason &&
      sample.unavailableReason !== priorUnavailable,
    ),
    violation,
    nudgeSent,
    unsupportedRunner: sample.unsupportedRunner === true,
  };
}

const budgetNudgesInFlight = new Set<string>();

interface RunBudgetGuardPoll {
  runId: string;
  slotId: string;
  maxTurns: number | null;
  maxTotalTokens: number | null;
  /** Guard state to continue from; falls back to whatever the run persisted. */
  delivery?: BudgetDeliveryState;
  budgetUsage?: BudgetUsageSampleState;
  monitorStartedAt?: string;
  budgetWindowId?: string;
  /** The caller's engine generation; its write is dropped once that has moved. */
  generation?: number;
  agentStatus: AgentLiveStatus;
  sendNudge: boolean;
}

/**
 * Production budget tick: resolve the run's live session, execute the bounded
 * guard, and durably persist warning/delivery state before returning. Scripted
 * runner validation calls this same entry point against a real runner session.
 */
export async function pollRunBudgetGuard(
  params: RunBudgetGuardPoll,
  pollBudget = pollBudgetGuardStep,
): Promise<PollBudgetGuardStepResult> {
  // Pause can leave a send unwinding as Resume starts another monitor. Keep
  // this run's send slot until the first transport outcome is persisted.
  const ownsSend = params.sendNudge && !budgetNudgesInFlight.has(params.runId);
  if (ownsSend) budgetNudgesInFlight.add(params.runId);
  try {
    return await pollRunBudgetGuardState(params, pollBudget, ownsSend);
  } finally {
    if (ownsSend) budgetNudgesInFlight.delete(params.runId);
  }
}

async function pollRunBudgetGuardState(
  params: RunBudgetGuardPoll,
  pollBudget: typeof pollBudgetGuardStep,
  sendNudge: boolean,
): Promise<PollBudgetGuardStepResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const monitorStateAtStart = run.monitorState;
  const vars = await loadSlotVars(params.slotId);
  const context = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const retainedSession = resolveRunRetainedSessionBinding(run, context);
  const resolvedSession =
    run.transport === 'native' || retainedSession.binding
      ? null
      : await resolveRunnerSessionForRun(run, vars);
  // A warning the worker has already been told about is a durable fact about a
  // session a Resume keeps. A replacement monitor starts from the snapshot it
  // read at startup, which can predate the retiring tick's write, so trusting
  // that snapshot types the same warning into the same pane a second time. A
  // settled record on the run therefore wins over this caller's view; an
  // unsettled one does not, because the caller's is then the fresher sample.
  // The window this tick measures. Whoever owns the persisted state owns its
  // clock, so a tick whose own window is not the persisted one is retired and
  // its result belongs to nobody.
  const tickWindow =
    params.budgetWindowId ?? params.monitorStartedAt ?? budgetWindowIdOf(monitorStateAtStart);
  const callerDelivery =
    params.delivery ?? restoreBudgetDeliveryForWindow(monitorStateAtStart, tickWindow);
  const persistedBefore = restoreBudgetDeliveryForWindow(monitorStateAtStart, tickWindow);
  const startingDelivery =
    (budgetGuardSettled(persistedBefore) && !budgetGuardSettled(callerDelivery)) ||
    persistedBefore.attempts > callerDelivery.attempts
      ? persistedBefore
      : callerDelivery;
  const tick = await pollBudget({
    runId: params.runId,
    slotId: params.slotId,
    flowType: run.flowType,
    runner: run.metrics.runner,
    runnerSessionPath:
      retainedSession.binding?.runnerSessionPath ??
      resolvedSession?.runnerSessionPath ??
      run.metrics.runnerSessionPath ??
      null,
    maxTurns: params.maxTurns,
    maxTotalTokens: params.maxTotalTokens,
    delivery: startingDelivery,
    budgetUsage:
      params.budgetUsage ?? monitorStateAtStart?.budgetUsage ?? emptyBudgetUsageSampleState(),
    agentStatus: params.agentStatus,
    sendNudge,
    deliverNudge: (...args) => {
      const state = getRun(params.runId)?.monitorState;
      if (state) {
        const live = restoreBudgetDeliveryForWindow(state, tickWindow);
        if (budgetWindowIdOf(state) !== tickWindow || budgetGuardSettled(live))
          return Promise.resolve('not-attempted');
      }
      return sendOneShotWorkerInstruction(...args);
    },
  });

  const current = getRun(params.runId);
  if (!current) throw new Error(`Run disappeared during budget poll: ${params.runId}`);
  const now = new Date().toISOString();
  // This guard owns its delivery and usage state and nothing else. Rebuilding
  // the record from a field list dropped whatever it does not name — the
  // operator-wait and gate-wait accounting, including the open-card marker — and
  // stamped the window from this caller's memory, which hands a retiring loop's
  // window back to a run a replay has already moved on. Keep the record and
  // override only what this tick produced.
  const prev = current.monitorState;
  // The tick above read a remote transcript, which takes long enough for a
  // replay or a pause/resume to land: a new generation, sometimes monitorState
  // cleared with it. The *samples* that tick produced describe a window nobody
  // is in, and its clock would put this caller's window back, so neither is
  // written once this caller is retired.
  //
  // Its DELIVERY state is different, and dropping that was a second bug: a
  // warning this tick confirmed into the worker's own pane is a fact about a
  // retained session, which a resume keeps. Forgetting it lets the replacement
  // type the same warning again. So a retired tick still records what it
  // delivered, and nothing else.
  const retired =
    params.generation !== undefined && (current.engineState?.generation ?? 0) !== params.generation;
  // A new baseline can keep startedAt. Fence both live and retired polls by
  // the actual budget window, and never recreate cleared state from a retired poll.
  if ((prev && budgetWindowIdOf(prev) !== tickWindow) || (retired && !prev)) {
    console.warn(
      `[run-monitor] run ${params.runId.slice(0, 8)} — dropped a budget tick from a replaced accounting window`,
    );
    return tick;
  }
  const windowId = tickWindow ?? now;
  const persistedDelivery = restoreBudgetDeliveryForWindow(prev, windowId);
  const attemptsSpent = tick.delivery.attempts - startingDelivery.attempts;
  let delivery = tick.delivery;
  if (!isDeepStrictEqual(persistedBefore, persistedDelivery)) {
    // A replacement poll may already have spent another attempt. Retain its
    // state and apply only this poll's confirmed or newly typed delivery.
    if (tick.nudgeSent) {
      delivery = { ...tick.delivery, attempts: persistedDelivery.attempts };
    } else if (attemptsSpent > 0) {
      delivery = advanceBudgetDelivery(persistedDelivery, { kind: 'delivery-typed' });
    } else {
      delivery = persistedDelivery;
    }
  }
  updateRun(params.runId, {
    monitorState:
      retired && prev
        ? { ...prev, budgetDelivery: delivery, budgetDeliveryWindow: windowId }
        : {
            ...prev,
            nudgeCount: current.metrics.nudgeCount,
            lastPollAt: now,
            startedAt: prev?.startedAt ?? params.monitorStartedAt ?? now,
            budgetWindowId: windowId,
            budgetDelivery: delivery,
            budgetDeliveryWindow: windowId,
            budgetUsage: tick.budgetUsage,
          },
  });
  // Flush when an attempt was actually spent. Run writes persist in the background, so
  // a crash in that window would forget the attempt and buy the pane more typed copies.
  if (delivery.attempts > persistedDelivery.attempts || tick.nudgeSent) {
    const flushed = getRun(params.runId);
    if (flushed) await persistRunNow(flushed, 'budget-nudge-attempt');
  }
  if (tick.violation) {
    broadcastFn(Events.MONITOR_VIOLATION, { violation: tick.violation });
  }
  return { ...tick, delivery };
}

// ─── Decision creation + wait ───

const HANDOFF_AUTO_RECOVERY_POLL_MS = 60_000;

export const HANDOFF_AUTO_RESOLVE_ACTION = 'signal-written';

/**
 * Auto-resolution gate for a pending interactive_handoff. When `signal` is a fresh
 * terminal signal matching the monitor context, stamps the auto-resolution onto the
 * decision context and returns true (the caller then resolves the decision). Stale
 * terminal signals and non-terminal signals (`status: running`) return false and
 * leave the decision untouched. Pure aside from the passed-in `nowIso`.
 */
export function applyHandoffAutoResolution(
  run: FreshnessRunContext,
  decision: Pick<RunDecision, 'context'>,
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
  nowIso: string = new Date().toISOString(),
): boolean {
  if (!isFreshTerminalHandoffSignal(run, signal, monitorContext)) return false;
  const bound = bindSignalToMonitorContext(signal, monitorContext);
  decision.context = {
    ...decision.context,
    autoResolved: true,
    autoResolvedBy: 'terminal-signal',
    autoResolvedAt: nowIso,
    autoResolvedStatus: bound.status,
  };
  return true;
}

/**
 * While an interactive_handoff decision is pending, watch the run's signal file. A
 * fresh terminal signal (same freshness rule as the signal-written action) resolves
 * the decision as `signal-written` and records the auto-resolution on the decision,
 * so the run resumes without an operator round-trip. Returns a disarm cleanup.
 */
/**
 * A watcher can outlive its decision when the operator resolves the handoff
 * manually and no fresh terminal signal ever arrives (consider() then never
 * runs). Both delivery paths check this FIRST so a dead decision disarms the
 * watcher on the next push event or poll tick instead of leaking the interval
 * and subscription until process exit. Exported for tests.
 */
export function handoffDecisionStillPending(runId: string, decisionId: string): boolean {
  const decision = getRun(runId)?.decisions.find((d) => d.id === decisionId);
  return Boolean(decision && !decision.resolvedAt);
}

/** Reports whether the worker question behind a handoff is still open. */
interface HandoffQuestionProbe {
  open: () => Promise<boolean>;
  pollMs: number;
}

function armInteractiveHandoffAutoRecovery(
  runId: string,
  slotId: string,
  decision: RunDecision,
  resolve: (actionId: string) => void,
  question?: HandoffQuestionProbe,
): () => void {
  let settled = false;
  let poll: ReturnType<typeof setInterval> | undefined;
  let questionPoll: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;

  const cleanup = (): void => {
    settled = true;
    unsub?.();
    if (poll) clearInterval(poll);
    if (questionPoll) clearInterval(questionPoll);
  };

  // A question handoff ends when the worker's question closes. An unreadable
  // pane or session keeps it open.
  let probing = false;
  let probeFailureLogged = false;
  if (question)
    questionPoll = setInterval(() => {
      if (settled || probing) return;
      probing = true;
      void question
        .open()
        .catch((err: unknown) => {
          if (!probeFailureLogged)
            console.warn(
              `[run-monitor] run ${runId.slice(0, 8)} — worker question probe failed; keeping the handoff open: ${(err as Error).message}`,
            );
          probeFailureLogged = true;
          return true;
        })
        .then((open) => {
          probing = false;
          if (open || settled) return;
          if (!handoffDecisionStillPending(runId, decision.id)) {
            cleanup();
            return;
          }
          cleanup();
          console.log(
            `[run-monitor] run ${runId.slice(0, 8)} — worker question closed; resuming monitoring`,
          );
          resolve(WORKER_QUESTION_CLOSED_ACTION);
        });
    }, question.pollMs);

  const consider = (signal: WorkerSignal): void => {
    if (settled) return;
    const latestRun = getRun(runId);
    if (!latestRun) return;
    // Re-read the decision from the store: after a manual resolve this
    // watcher is stale (its disposer may have been lost across a restart),
    // so disarm instead of stamping an already-resolved decision.
    const liveDecision = latestRun.decisions.find((d) => d.id === decision.id);
    if (!liveDecision || liveDecision.resolvedAt) {
      cleanup();
      return;
    }
    const ctx = selectAgentContext(latestRun, { role: primaryRoleForFlow(latestRun.flowType) });
    if (applyHandoffAutoResolution(latestRun, liveDecision, signal, ctx)) {
      cleanup();
      console.log(
        `[run-monitor] run ${runId.slice(0, 8)} — interactive handoff auto-resolved by fresh terminal signal (status=${signal.status})`,
      );
      resolve(HANDOFF_AUTO_RESOLVE_ACTION);
    }
  };

  const handlePush = (sigSlotId: string, sigRunId: string | null, ws: WorkerSignal): void => {
    if (settled) return;
    if (!handoffDecisionStillPending(runId, decision.id)) {
      cleanup();
      return;
    }
    if (sigSlotId !== slotId) return;
    if (sigRunId && sigRunId !== runId) return;
    const normalized = normalizeWorkerSignal(ws);
    if (!normalized.ok) return;
    // A watcher push is only a wake-up. Re-read the durable signal through
    // the same freshness + artifact-contract probe as the normal monitor;
    // otherwise an invalid terminal push could auto-resolve the handoff that
    // was created specifically because its artifacts were rejected.
    void readFreshTerminalSignalForRun(runId, slotId)
      .then((signal) => {
        if (signal) consider(signal);
      })
      .catch((err) => {
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — handoff push verification failed: ${(err as Error).message}`,
        );
      });
  };
  unsub = onWorkerSignal(handlePush);

  // Fallback poll — the task-watcher push can miss a write and the operator hold may
  // outlive the watcher, so re-read the file directly on the monitor's poll cadence.
  poll = setInterval(() => {
    void (async () => {
      if (settled) return;
      if (!handoffDecisionStillPending(runId, decision.id)) {
        cleanup();
        return;
      }
      try {
        const signal = await readFreshTerminalSignalForRun(runId, slotId);
        if (signal) consider(signal);
      } catch (err) {
        // A failed probe must not become an unhandled rejection (which can
        // kill the gateway); the poll retries on the next tick and the
        // operator path stays available, so warn-and-continue is safe.
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — handoff auto-recovery poll failed: ${(err as Error).message}`,
        );
      }
    })();
  }, HANDOFF_AUTO_RECOVERY_POLL_MS);

  return cleanup;
}

/**
 * Restart path: the engine promise that owned a pending interactive_handoff
 * died with the previous gateway process, taking its auto-recovery watcher
 * with it. Recovery re-arms the watcher here. Resolution cannot use the dead
 * promise's resolver, so it routes through the injected decision resolver
 * (the public resolve path), whose restart fallback resumes the pipeline.
 */
export function rearmInteractiveHandoffAutoRecovery(
  run: Run,
  resolveDecision: (runId: string, decisionId: string, actionId: string) => Promise<void>,
  readers: { question?: typeof readOpenWorkerQuestion; pollMs?: number } = {},
): (() => void) | undefined {
  const slotId = run.slotId;
  if (!slotId) return undefined;
  const decision = run.decisions.find(
    (d) => !d.resolvedAt && d.type === 'monitor_interactive_handoff',
  );
  if (!decision) return undefined;
  const question =
    decision.context?.workerQuestion === true
      ? workerQuestionProbe(
          run.id,
          slotId,
          readers.pollMs ?? HANDOFF_AUTO_RECOVERY_POLL_MS,
          readers.question,
        )
      : undefined;
  return armInteractiveHandoffAutoRecovery(
    run.id,
    slotId,
    decision,
    (actionId) => {
      resolveDecision(run.id, decision.id, actionId).catch((err) => {
        // The watcher disarmed itself before this resolve ran, so a transient
        // failure (e.g. the signal file momentarily unreadable, or losing the
        // race to a concurrent operator resolve) would otherwise permanently
        // strand auto-recovery. Warn and re-arm: if the decision is already
        // resolved the re-arm declines, otherwise the next poll retries.
        console.warn(
          `[run-monitor] run ${run.id.slice(0, 8)} — auto-resolve of interactive handoff failed after restart: ${(err as Error).message}`,
        );
        const latest = getRun(run.id);
        if (latest) rearmInteractiveHandoffAutoRecovery(latest, resolveDecision, readers);
      });
    },
    question,
  );
}

// A question handoff offers a way back to monitoring ahead of Abort.
function withWorkerQuestionAction(
  actions: RunDecision['actions'],
  question: HandoffQuestionProbe | undefined,
): RunDecision['actions'] {
  if (!question) return actions;
  const abort = actions.findIndex((action) => action.id === 'abort');
  return abort === -1
    ? [...actions, WORKER_QUESTION_RESUME_ACTION]
    : [...actions.slice(0, abort), WORKER_QUESTION_RESUME_ACTION, ...actions.slice(abort)];
}

async function createBlockedDecision(
  runId: string,
  reason: string,
  description: string,
  actions: RunDecision['actions'] = [
    { id: 'continue', label: 'Continue', style: 'primary' },
    { id: 'abort', label: 'Abort Run', style: 'danger' },
  ],
  owner: { signal: AbortSignal; generation: number },
  question?: HandoffQuestionProbe,
  /** Pre-allocated so a caller can record the card's identity before it exists. */
  decisionId: string = randomUUID(),
): Promise<string> {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  // Async status/signal probes can finish after cancellation, pause or a newer
  // engine loop. A retired monitor cannot create a decision or rewrite run status.
  const current = () =>
    getRun(runId) === run &&
    !owner.signal.aborted &&
    (run.engineState?.generation ?? 0) === owner.generation &&
    !['done', 'failed', 'cancelled', 'paused'].includes(run.status);
  if (!current()) return 'abort';

  const monitorCtx = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  let resumeNativeWorker = false;
  let resumeUnavailableReason: string | undefined;
  if (
    run.transport === 'native' &&
    reason === 'interactive_handoff' &&
    runnerSupportsNativeTaskReuse(monitorCtx?.runner ?? run.metrics.runner) &&
    monitorCtx?.runnerSessionId &&
    monitorCtx.nativeSession?.generation
  ) {
    const { session } = await readNativeWorkerSnapshot(runId, undefined, monitorCtx.id);
    if (!current()) return 'abort';
    resumeNativeWorker = session.capabilities.resume && session.processStopped === true;
    resumeUnavailableReason = session.capabilities.resumeUnavailableReason;
  }
  const generation = run.engineState?.generation ?? 0;
  const extendMinutes =
    reason === 'interactive_handoff'
      ? parseInteractiveHandoffTimeoutMinutes(description)
      : undefined;

  const decision: RunDecision = {
    id: decisionId,
    type: `monitor_${reason}`,
    title: `Run ${runId.slice(0, 8)} — ${reason.replace('_', ' ')}`,
    description:
      run.transport === 'native' && reason === 'interactive_handoff'
        ? description.replace(
            INTERACTIVE_HANDOFF_DESCRIPTION,
            literalReplacement(
              resumeNativeWorker
                ? 'The worker has not reported task completion. Resume its saved conversation to continue, or check for a completion report.'
                : `The worker has not reported task completion. ${resumeUnavailableReason ?? 'Check for a completion report or continue through its available task controls.'}`,
            ),
          )
        : description,
    actions:
      reason === 'interactive_handoff'
        ? withWorkerQuestionAction(
            interactiveHandoffDecisionActions({
              extendMinutes,
              resumeNativeWorker,
            }),
            question,
          )
        : actions,
    createdAt: new Date().toISOString(),
    context:
      reason === 'interactive_handoff'
        ? {
            signalFile: monitorCtx?.signalFile ?? null,
            ...(extendMinutes != null ? { extendMinutes } : {}),
            ...(question ? { workerQuestion: true } : {}),
          }
        : undefined,
  };

  const progress = await readRunProgress(run);
  if (!current()) return 'abort';
  run.decisions.push(decision);
  updateRun(runId, {
    status: runDecisionWaitingStatus(run, progress, reason),
    decisions: run.decisions,
  });
  broadcastFn(Events.RUN_DECISION_NEW, {
    runId,
    decision: pendingDecisionForRun(run, decision),
    slotId: run.slotId,
  });
  broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });

  // ADR-075: reconcile operator-wait posture when a monitored run enters a
  // `blocked`/`human-gating` decision wait so `waitPolicy: 'free-slot'` (or
  // constrained-machine default) parks the slot without deadlocking synchronous
  // decision waiters.
  if (run.slotId) {
    void import('./resource-posture.js')
      .then(({ reconcileRunPosture }) => reconcileRunPosture({ runId, boundary: 'operator-wait' }))
      .catch((error: unknown) => {
        console.warn(
          `[run-monitor] operator-wait posture for ${runId.slice(0, 8)} deferred: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  return waitForMonitorDecision(
    runId,
    decision,
    generation,
    reason === 'interactive_handoff' ? question : undefined,
  );
}

/** Wait for a monitor decision, then settle it and resume monitoring. */
async function waitForMonitorDecision(
  runId: string,
  decision: RunDecision,
  generation: number,
  question?: HandoffQuestionProbe,
): Promise<string> {
  const slotId = getRun(runId)?.slotId;
  // Wait for resolution. Interactive handoffs also auto-resolve when a fresh
  // terminal signal lands on the slot — no operator round-trip required.
  let disarmAutoRecovery: (() => void) | undefined;
  const actionId = await new Promise<string>((resolve) => {
    decisionResolvers.set(decision.id, resolve);
    if (decision.type === 'monitor_interactive_handoff' && slotId) {
      disarmAutoRecovery = armInteractiveHandoffAutoRecovery(
        runId,
        slotId,
        decision,
        resolve,
        question,
      );
    }
  });
  disarmAutoRecovery?.();
  decisionResolvers.delete(decision.id);

  // Recovery may replace the decision array while this waiter is suspended.
  // Settle the current record, preserving its durable recovery intent and newer decisions.
  const latest = getRun(runId);
  const currentDecision = latest?.decisions.find((candidate) => candidate.id === decision.id);
  if (
    !latest ||
    !currentDecision ||
    (latest.engineState?.generation ?? 0) !== generation ||
    isTerminalRunStatus(latest.status) ||
    (currentDecision.resolvedAt && currentDecision.resolvedAction !== actionId)
  )
    return 'abort';
  updateRun(runId, {
    status: 'monitoring',
    decisions: latest.decisions.map((candidate) =>
      candidate.id === decision.id
        ? {
            ...candidate,
            resolvedAt: candidate.resolvedAt ?? new Date().toISOString(),
            resolvedAction: actionId,
          }
        : candidate,
    ),
  });
  broadcastFn(Events.RUN_DECISION_RESOLVED, { runId, decisionId: decision.id, actionId });
  broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });

  return actionId;
}

// ─── Helpers ───

function simpleHash(s: string): string {
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return hash.toString(36);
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
