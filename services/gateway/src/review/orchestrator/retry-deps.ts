import {
  type ReviewIssue,
  type ReviewMode,
  type ReviewValidationDepth,
  type RunStatus,
} from '@farmslot/protocol';

import { markAgentContextStatus } from '../../agents/contexts.js';
import { getRun, updateRun } from '../../runs/store.js';
import { restoreWorkerChecklistTargetFromSlot } from '../../tasks/checklist-target.js';
import { unwatchContext } from '../../tasks/watcher.js';
import {
  captureNativeReviewOperationCheck,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { startProgressWatcher } from '../progress.js';
import {
  type ReReviewContinuation,
  type ReviewAgentResult,
  runReviewAgent,
} from '../review-agent.js';
import { noteReviewInputsAtLaunch, readReviewedInputs } from '../reviewed-inputs.js';
import {
  captureCurrentHeadSha,
  captureCurrentReviewSnapshot,
  captureFixDeltaSnapshot,
} from '../snapshots.js';
import { isWorkerAlive } from '../worker-lifecycle.js';

import { sendFeedbackToWorker } from './fix-feedback.js';
import { resumeReviewFixPromptDelivery } from './fix-prompt-recovery.js';
import {
  readWorkerContextPct,
  reviewFixHasActivity,
  reviewFixTurnIsActive,
  waitForWorkerSignal,
} from './fix-signals.js';
import { type FixDeliveryAcceptance, setReviewProgressDetail, type SlotVars } from './types.js';
import { relaunchWorkerForFix } from './worker-relaunch.js';

// Dep surface for runReviewRetryLoop. Real production wiring lives in
// PRODUCTION_DEPS below; tests pass a struct of mocks to exercise the
// retry boundary without standing up tmux/worker infrastructure.
export interface ReviewRetryDeps {
  isWorkerAlive: (vars: SlotVars, runner: string, runId?: string) => Promise<boolean>;
  relaunchWorkerForFix: (
    vars: SlotVars,
    runner: string,
    model: string,
    runId: string,
  ) => Promise<boolean>;
  resumeFixPromptDelivery: typeof resumeReviewFixPromptDelivery;
  sendFeedbackToWorker: (
    vars: SlotVars,
    issues: ReviewIssue[],
    taskDir: string,
    runId: string,
    fixBaseSha: string | null,
    findingsArtifactScope?: string | null,
  ) => Promise<FixDeliveryAcceptance>;
  startProgressWatcher: (
    vars: SlotVars,
    filePath: string,
    runId: string,
    label?: string,
  ) => { stop(): void | Promise<void> };
  waitForWorkerSignal: typeof waitForWorkerSignal;
  // Loop never reads the return values — narrow to Promise<void> so test mocks don't have to
  // synthesize the production AgentContext shape just to satisfy the type checker.
  markAgentContextStatus: (...args: Parameters<typeof markAgentContextStatus>) => Promise<void>;
  unwatchContext: (slotId: string, role: 'review-fix') => Promise<void>;
  runReviewAgent: (
    vars: SlotVars,
    runner: string,
    model: string,
    taskDir: string,
    slotId: string,
    runId: string,
    reviewTimeoutMs: number,
    loopNumber: number,
    validationDepth: ReviewValidationDepth,
    artifactScope?: string | null,
    mode?: ReviewMode,
    effort?: string | null,
    reviewId?: string | null,
    rereview?: ReReviewContinuation | null,
  ) => Promise<ReviewAgentResult>;
  captureFixDelta: (
    vars: SlotVars,
    taskDir: string,
    loopNumber: number,
    fixBaseSha: string | null,
    artifactScope?: string | null,
  ) => ReturnType<typeof captureFixDeltaSnapshot>;
  captureHeadSha: (vars: SlotVars) => Promise<string | null>;
  captureFixedSnapshot: typeof captureCurrentReviewSnapshot;
  readFixedInputs: typeof readReviewedInputs;
  noteFixedInputs: typeof noteReviewInputsAtLaunch;
  /** Optional: worker context-window usage (%) read before each fix delivery. */
  getWorkerContextPct?: (vars: SlotVars, runner: string, runId: string) => Promise<number | null>;
  restoreWorkerChecklistTargetFromSlot: (
    vars: SlotVars,
    taskDir: string,
    terminal?: { flowType: string; mode?: string | null },
  ) => Promise<void>;
  setProgressDetail?: (runId: string, detail: string) => void;
  setRunStatus?: (runId: string, status: RunStatus) => void;
  fixTurnIsActive?: typeof reviewFixTurnIsActive;
  fixHasActivity?: typeof reviewFixHasActivity;
  getRun: typeof getRun;
}

// Module-level constant — wiring is fixed at module load. Tests pass their own deps struct
// instead of reassigning here.
export const PRODUCTION_DEPS: ReviewRetryDeps = {
  isWorkerAlive,
  relaunchWorkerForFix,
  resumeFixPromptDelivery: resumeReviewFixPromptDelivery,
  sendFeedbackToWorker,
  startProgressWatcher: (vars, file, runId, label) =>
    startProgressWatcher(vars, file, runId, label, {
      isCurrent: captureNativeReviewOperationCheck(),
    }),
  waitForWorkerSignal,
  markAgentContextStatus: (...args) =>
    withNativeReviewMutation(() => markAgentContextStatus(...args)),
  unwatchContext: (...args) => withNativeReviewMutation(() => unwatchContext(...args)),
  runReviewAgent,
  captureFixDelta: (...args) => withNativeReviewMutation(() => captureFixDeltaSnapshot(...args)),
  captureHeadSha: captureCurrentHeadSha,
  captureFixedSnapshot: captureCurrentReviewSnapshot,
  readFixedInputs: readReviewedInputs,
  noteFixedInputs: noteReviewInputsAtLaunch,
  getWorkerContextPct: readWorkerContextPct,
  restoreWorkerChecklistTargetFromSlot,
  setProgressDetail: setReviewProgressDetail,
  setRunStatus: (runId, status) => {
    updateRun(runId, { status });
  },
  fixTurnIsActive: reviewFixTurnIsActive,
  fixHasActivity: reviewFixHasActivity,
  getRun,
};
