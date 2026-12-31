// Shared types, constants, and pure helpers for run-monitor submodules.
import type {
  AgentContext,
  MonitorSnapshot,
  MonitorViolation,
  Run,
  RunDecision,
  RunMonitorState,
  RunStep,
  WorkerSignal,
} from '@farmslot/protocol';

import type { RawProjectJson } from '../../core/config.js';
import type { artifactTerminalCommandForSignal } from '../../tasks/worker-terminal-contract.js';
import type { BudgetDeliveryState } from '../budget-delivery-state.js';
import type { BudgetUsageSampleState } from '../budget-usage-sample.js';

export type BroadcastFn = (event: string, payload: unknown) => void;

export interface MonitorConfig {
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

export type MonitoringSection = NonNullable<RawProjectJson['monitoring']>;

export interface MonitorState {
  lastPaneHash: string;
  lastPaneChangeAt: number;
  /** Last time runner observability proved the turn was still making progress. */
  lastStructuredProgressAt: number;
  lastStepCount: number;
  startedAt: number;
  operatorWaitMs: number;
  operatorResumedAt: number;
  /** See RunMonitorState.hostLoss. */
  hostLoss?: RunMonitorState['hostLoss'];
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

export interface MonitorResult {
  pollCount: number;
  exitReason: 'worker-done' | 'cancelled' | 'timeout' | 'aborted' | 'error';
  violations: Array<{ type: string; message: string; timestamp: string }>;
  snapshots: MonitorSnapshot[];
  workerSignal?: WorkerSignal;
  /** The worker is gone without a terminal signal and nobody is asked: the run fails with this. */
  failureReason?: string;
}

export type FreshnessAgentContext = Pick<
  AgentContext,
  'id' | 'role' | 'startedAt' | 'attemptStartedAt' | 'signalAttemptId' | 'nativeSession'
>;

export type FreshnessRunContext = {
  status?: Run['status'];
  steps: Array<
    Pick<Run['steps'][number], 'name' | 'startedAt' | 'completedAt' | 'outputs'> &
      Partial<Pick<Run['steps'][number], 'status'>>
  >;
  monitorState?: Pick<RunMonitorState, 'startedAt'>;
  agentContexts?: FreshnessAgentContext[];
};

export type MonitorContextIdentity = Pick<AgentContext, 'id' | 'role'>;

export type AgentLiveStatus = 'working' | 'idle' | 'no-tmux' | 'unknown';

/** Minimal run fields the monitor nudge helpers read — accepts partial test fixtures. */
export type MonitorNudgeRunView = {
  flowType: Run['flowType'];
  status: Run['status'];
  steps?: ReadonlyArray<Pick<RunStep, 'name' | 'status'>>;
  decisions?: ReadonlyArray<Pick<RunDecision, 'type' | 'resolvedAt'>>;
  engineState?: Run['engineState'];
};

/**
 * Outcome of one one-shot pane instruction.
 *
 * `not-attempted` means the pane was never touched, so the attempt must not count
 * against MAX_BUDGET_NUDGE_ATTEMPTS — otherwise a few transient holds would burn the
 * cap and the worker would never hear about a real breach.
 */
export type WorkerInstructionDelivery = 'confirmed' | 'attempted' | 'queued' | 'not-attempted';

export type ArtifactTerminalCommand = NonNullable<
  ReturnType<typeof artifactTerminalCommandForSignal>
>;

/** A worker notice's delivery, or `no-worker` for a scripted run. */
export type ArtifactContractNotice = WorkerInstructionDelivery | 'no-worker';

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

export interface RunBudgetGuardPoll {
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

/** Reports whether the worker question behind a handoff is still open. */
export interface HandoffQuestionProbe {
  open: () => Promise<boolean>;
  pollMs: number;
}

export const INTERACTIVE_HANDOFF_DESCRIPTION =
  'The agent did not write a terminal signal. Finish the PR work in the slot (or verify the signal file), then resume the run.';

export const HANDOFF_AUTO_RECOVERY_POLL_MS = 60_000;

export const HANDOFF_AUTO_RESOLVE_ACTION = 'signal-written';

/**
 * Cards whose wait must NOT grant the worker a fresh stuck window.
 *
 * A max-nudges card is raised because the worker is already stuck; Continue
 * resets the nudge count so nudging resumes, and treating the operator's
 * reading time as inactivity grace would silence both the next nudge and the
 * timeout card for another full stuck window.
 */
export const STUCK_GRACE_EXEMPT_DECISIONS = new Set(['max_nudges']);

export const DEFAULT_CONFIG: MonitorConfig = {
  pollIntervalMs: 60_000, // 1 min — fallback for missed SIGNAL.json push events
  stuckTimeoutMs: 20 * 60_000, // 20 min
  idleTimeoutMs: 15 * 60_000, // 15 min
  totalTimeoutMs: 90 * 60_000, // 90 min
  maxNudges: 5,
  maxTurns: null,
  maxTotalTokens: null,
};

/** The worker's inactivity window starts at its last structured progress or operator resume. */
export function inactivityStartMs(state: MonitorState): number {
  return Math.max(state.lastStructuredProgressAt, state.operatorResumedAt);
}

export function simpleHash(s: string): string {
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return hash.toString(36);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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
