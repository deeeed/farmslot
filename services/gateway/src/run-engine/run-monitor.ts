// run-monitor.ts — Per-run monitoring: violation detection, nudge sending, decision creation
// Ported from farm-monitor skill logic to be gateway-resident and persistent.
// Thin public facade preserving 100% of existing exports; implementations live in ./run-monitor/*.ts.

export {
  MAX_BUDGET_NUDGE_ATTEMPTS,
  MAX_BUDGET_NUDGE_DEFERRAL_MS,
} from './budget-delivery-state.js';
export { pollRunBudgetGuard } from './run-monitor/budget-guard.js';
export { pollBudgetGuardStep } from './run-monitor/budget-guard-step.js';
export {
  applyBudgetWarnOnce,
  migrateLegacyBudgetUsage,
  restoreBudgetDeliveryForWindow,
  restoreBudgetDeliveryState,
  restoreBudgetUsageState,
  restoreStructuredProgressAtMs,
} from './run-monitor/budget-state.js';
export { prepareWarmBudgetBaselineForHandoff, resolveMonitorConfig } from './run-monitor/config.js';
export {
  applyHandoffAutoResolution,
  handoffDecisionStillPending,
  rearmInteractiveHandoffAutoRecovery,
} from './run-monitor/handoff-recovery.js';
export { checkAgentLive } from './run-monitor/liveness.js';
export { monitorRun } from './run-monitor/loop.js';
export type { MonitorObservations } from './run-monitor/loop-context.js';
export {
  monitorRunnerBlockerViolation,
  runHasOpenHumanGate,
  sendOneShotWorkerInstruction,
  shouldSkipMonitorNudge,
} from './run-monitor/nudges.js';
export {
  initRunMonitor,
  mirrorMonitorStepProgress,
  resolveMonitorDecision,
  structuredProgressMovedMinute,
} from './run-monitor/runtime.js';
export {
  bindSignalToMonitorContext,
  isFreshTerminalHandoffSignal,
  isWorkerSignalFreshForRun,
  shouldHoldForInteractivePrComplete,
  shouldHoldForMissingTerminalSignal,
  signalMatchesMonitorContext,
} from './run-monitor/signal-freshness.js';
export { probeWorkerSignalForRun, readFreshTerminalSignalForRun } from './run-monitor/signals.js';
export { persistMonitorWindowStart } from './run-monitor/state-persistence.js';
export {
  HANDOFF_AUTO_RESOLVE_ACTION,
  INTERACTIVE_HANDOFF_DESCRIPTION,
  type MonitorNudgeRunView,
  type MonitorResult,
  type PollBudgetGuardStepResult,
  type WorkerInstructionDelivery,
} from './run-monitor/types.js';
