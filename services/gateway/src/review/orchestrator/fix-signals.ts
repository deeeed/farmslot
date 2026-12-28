import { type ReviewIssue, type WorkerSignal } from '@farmslot/protocol';

import { resolveAgentTarget, selectAgentContext } from '../../agents/contexts.js';
import {
  isNodeRequestNotAcceptedError,
  isNodeTransportUnavailableError,
} from '../../fleet/node-transport-errors.js';
import {
  readReviewFixChecklistFile,
  readReviewFixSignalFile,
} from '../../host-services/review-slot-ops.js';
import { reportRunnerProgressWarning } from '../../run-engine/progress-warning.js';
import { getRunnerStatusProvider } from '../../runners/status-provider.js';
import { getRun } from '../../runs/store.js';
import { REVIEW_FIX_CHECKLIST_TARGET, slotTaskRelPath } from '../../tasks/checklist-target.js';
import { normalizeWorkerSignal, terminalWorkerSignalFromRaw } from '../../tasks/worker-signals.js';
import { parseReviewIssueBullets } from '../issues.js';
import { nativeFixTurnIsActive } from '../native-fix.js';
import { assertNativeReviewOperationCurrent } from '../native-review-operation.js';
import { broadcastReviewRun } from '../progress.js';
import { runnerTurnIsActive, runnerTurnLeaseIsActive } from '../worker-lifecycle.js';

import { FEEDBACK_MAX_ACTIVE_MS, type SlotVars } from './types.js';

export async function readReviewFixIssues(
  vars: SlotVars,
  taskDir: string,
): Promise<ReviewIssue[] | null> {
  const checklistPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  const content = await readReviewFixChecklistFile(vars, checklistPath);
  if (content === null) return null;
  return parseReviewIssueBullets(content);
}

export async function readOptionalReviewFixSignal(
  vars: SlotVars,
  signalPath: string,
): Promise<string | null> {
  return readReviewFixSignalFile(vars, signalPath);
}

export async function reviewFixTurnIsActive(
  vars: SlotVars,
  runId: string,
  workerRunner: string,
  expectedTurnToken: string,
): Promise<boolean> {
  const run = getRun(runId);
  const fixContext = run ? selectAgentContext(run, { role: 'review-fix' }) : null;
  if (run?.transport === 'native') return nativeFixTurnIsActive(runId, expectedTurnToken);
  if (fixContext?.status !== 'working') return false;
  const target = fixContext?.target?.target;
  if (!target) return false;
  const runner = fixContext.runner ?? workerRunner;
  // The worker's own later turns count only while this is still the current delivery: a newer
  // delivery moves the boundary and replaces this acceptance.
  const accepted = fixContext.promptAcceptance;
  const followContinuations =
    accepted?.turnToken === expectedTurnToken &&
    accepted.deliveryStartedAt === fixContext.promptDeliveryStartedAt;
  return runnerTurnLeaseIsActive(vars, target, runner, expectedTurnToken, followContinuations);
}

/** Activity postpones an inactivity failure; it does not acknowledge delivery of the fix. */
export async function reviewFixHasActivity(
  vars: SlotVars,
  runId: string,
  workerRunner: string,
  expectedTurnToken?: string,
): Promise<boolean> {
  const run = getRun(runId);
  const context = run && selectAgentContext(run, { role: 'review-fix' });
  if (!run || !context || !['working', 'launching', 'waiting'].includes(context.status))
    return false;
  if (run.transport === 'native') {
    const command = expectedTurnToken ?? context.nativeCommandId;
    return command ? nativeFixTurnIsActive(runId, command) : false;
  }
  const target = context.target?.target;
  return target
    ? runnerTurnIsActive(
        vars,
        target,
        context.runner ?? workerRunner,
        undefined,
        undefined,
        (state) => {
          if (reportRunnerProgressWarning(runId, 'review', state)) broadcastReviewRun(runId);
        },
      )
    : false;
}

export async function readWorkerContextPct(
  vars: SlotVars,
  runner: string,
  runId: string,
): Promise<number | null> {
  if (getRun(runId)?.transport === 'native') return null;
  const provider = getRunnerStatusProvider(runner);
  if (!provider) return null;
  try {
    const resolved = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
    return await provider.getContextPct(vars, resolved.target);
  } catch (err) {
    // The ctx reading is an optional pre-check: null means "unknown" and the
    // post-send responsiveness probe still guards the wedged-REPL case, so a
    // failed probe must not abort the fix loop.
    console.warn(
      `[review] run ${runId.slice(0, 8)} — context-pct probe failed: ${(err as Error).message}`,
    );
    return null;
  }
}

function signalAttemptMatchesExpected(
  expectedAttemptId: string | (() => string | undefined) | undefined,
  expected: string | undefined,
  observedAttemptId: string | undefined,
): boolean {
  // A direct wait owns the changed file boundary and accepts its new attempt id.
  // Recovery waits are stricter: match the persisted id, or accept an id-less
  // legacy signal only while no id has been adopted by the durable context.
  if (typeof expectedAttemptId === 'function') {
    return expected ? observedAttemptId === expected : !observedAttemptId;
  }
  return !expected || observedAttemptId === expected;
}

/**
 * Poll for this pass's terminal fix signal. A node that is draining, restarting or briefly
 * unreachable says nothing about the worker, so an unanswered poll is repeated and its time does
 * not count as inactivity. A drain bounds its own refusals; any other silence fails the wait
 * after `timeoutMs`.
 */
export async function waitForWorkerSignal(
  vars: SlotVars,
  taskDir: string,
  timeoutMs: number,
  baseline: string,
  turnActive?: () => Promise<boolean>,
  expectedAttemptId?: string | (() => string | undefined),
  onTimeout?: (expiredAttemptId: string | undefined) => void,
  pollMs = 2000,
): Promise<WorkerSignal | undefined> {
  const signalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);

  let start = Date.now();
  let lastProgressAt = start;
  let answeredAt = start;
  let deferred = false;
  let lastObservedSignal = baseline;
  let lastExpectedAttemptId =
    typeof expectedAttemptId === 'function' ? expectedAttemptId() : expectedAttemptId;
  let nextTurnStateCheckAt = start;
  const turnStatePollMs = Math.min(10_000, Math.max(2_000, Math.floor(timeoutMs / 2)));
  const maxActiveMs = Math.max(timeoutMs, Math.min(FEEDBACK_MAX_ACTIVE_MS, timeoutMs * 4));
  const deferPoll = (error: unknown, polledAt: number) => {
    assertNativeReviewOperationCurrent();
    if (!isNodeTransportUnavailableError(error)) throw error;
    // A refusal is an answer: the node is there, and its drain or shutdown bounds it.
    if (isNodeRequestNotAcceptedError(error)) answeredAt = Date.now();
    else if (Date.now() - answeredAt >= timeoutMs) throw error;
    if (!deferred) console.warn(`[review] fix signal reads deferred: ${error.message}`);
    deferred = true;
    const unanswered = Date.now() - polledAt;
    start += unanswered;
    lastProgressAt += unanswered;
  };
  while (Date.now() - start < maxActiveMs && Date.now() - lastProgressAt < timeoutMs) {
    const polledAt = Date.now();
    await new Promise((r) => setTimeout(r, Math.min(pollMs, timeoutMs)));
    assertNativeReviewOperationCurrent();
    const expected =
      typeof expectedAttemptId === 'function' ? expectedAttemptId() : expectedAttemptId;
    if (expected !== lastExpectedAttemptId) {
      // Reconsider the current file when the context watcher adopts a new attempt.
      // The terminal write can race that persisted adoption and otherwise look unchanged.
      lastObservedSignal = baseline;
      lastExpectedAttemptId = expected;
    }
    let raw: string | null;
    try {
      raw = await readOptionalReviewFixSignal(vars, signalPath);
    } catch (error) {
      deferPoll(error, polledAt);
      continue;
    }
    assertNativeReviewOperationCurrent();
    if (raw && raw !== lastObservedSignal) {
      lastObservedSignal = raw;
      try {
        const parsed: unknown = JSON.parse(raw);
        const normalized = normalizeWorkerSignal(parsed);
        const observed = normalized.ok ? normalized.signal : undefined;
        const attemptMatches = signalAttemptMatchesExpected(
          expectedAttemptId,
          expected,
          observed?.attemptId,
        );
        if (attemptMatches) lastProgressAt = Date.now();
        const signal = observed ? terminalWorkerSignalFromRaw(raw) : undefined;
        if (signal && attemptMatches) return signal;
      } catch (err) {
        console.warn(`[review] failed to parse ${signalPath}: ${(err as Error).message}`);
      }
    }
    if (turnActive && Date.now() >= nextTurnStateCheckAt) {
      try {
        if (await turnActive()) lastProgressAt = Date.now();
      } catch (error) {
        deferPoll(error, polledAt);
        continue;
      }
      nextTurnStateCheckAt = Date.now() + turnStatePollMs;
    }
    answeredAt = Date.now();
    deferred = false;
  }
  onTimeout?.(lastExpectedAttemptId);
  return undefined;
}
