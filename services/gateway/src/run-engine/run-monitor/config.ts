// Monitor threshold resolution and pre-delivery warm budget baseline pinning.
import { randomUUID } from 'node:crypto';

import { type FlowType, primaryRoleForFlow, type RunMonitorState } from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { loadProjectVars, loadSlotVars } from '../../core/config.js';
import { getRunnerSessionUsageProvider } from '../../runners/registry.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { captureBudgetUsageBaselinePin } from '../budget-usage-sample.js';
import { FLOW_USAGE_BUDGET_DEFAULTS, hasUsageBudget } from '../flow-usage-budget.js';

import { DEFAULT_CONFIG, type MonitorConfig, type MonitoringSection } from './types.js';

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

export async function loadMonitorConfig(
  project: string,
  flowType?: FlowType,
): Promise<MonitorConfig> {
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

export function budgetWindowIdOf(state?: RunMonitorState): string | undefined {
  return state?.budgetWindowId ?? state?.startedAt;
}

/**
 * Whether persisted monitor state still belongs to the window a caller measured.
 *
 * A caller with no window to name (startup recovery, which adopts whatever the
 * persisted window is) matches by definition.
 */
export function monitorWindowMatches(
  state: { startedAt: string },
  windowStartedAtMs: number | undefined,
): boolean {
  if (windowStartedAtMs === undefined) return true;
  return state.startedAt === new Date(windowStartedAtMs).toISOString();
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
