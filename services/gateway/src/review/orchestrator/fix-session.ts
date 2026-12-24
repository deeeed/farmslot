import { type AgentContext, isTerminalRunStatus, primaryRoleForFlow } from '@farmslot/protocol';

import { selectAgentContext, upsertAgentContext } from '../../agents/contexts.js';
import { resolveExactTmuxWindowPane } from '../../core/tmux.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import { resolvePersistedRunnerSessionBinding } from '../../runners/session-process.js';
import {
  captureAndRecordRunnerSession,
  clearedRunnerSessionContextPatch,
  recordRunnerSessionForRole,
} from '../../runners/session-record.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { type WorkerPaneRediscovery } from '../worker-lifecycle.js';

import {
  type FixDeliveryRetryResult,
  type FixPromptRecoveryContext,
  REVIEW_DELIVERY_PROBE_POLL_MS,
  REVIEW_DELIVERY_PROBE_TIMEOUT_MS,
  REVIEW_DELIVERY_RETRY_INTERVAL_MS,
  REVIEW_DELIVERY_RETRY_WINDOW_MS,
  type SlotVars,
} from './types.js';

export async function recordReviewFixDeliveryBoundary(
  runId: string,
  expected: FixPromptRecoveryContext,
  startedAt: string | undefined,
  generation: number,
): Promise<void> {
  const context = await upsertAgentContext(
    runId,
    'review-fix',
    { id: expected.id },
    {
      guard: async () => !runSupersededSince(getRun(runId), generation),
      resolvePatch: (current) =>
        current &&
        current.attemptStartedAt === expected.attemptStartedAt &&
        current.taskFile === expected.taskFile &&
        current.signalFile === expected.signalFile
          ? { promptDeliveryStartedAt: startedAt, promptAcceptance: undefined }
          : null,
      mirrorIf: (slot) => slot.current_run_id === runId,
    },
  );
  if (!context) throw new Error('Review fix attempt changed before delivery');
  const latest = getRun(runId);
  if (!latest || runSupersededSince(latest, generation))
    throw new Error('Review fix attempt changed before delivery');
  await persistRunNow(latest, 'review-fix prompt delivery boundary');
  if (runSupersededSince(getRun(runId), generation))
    throw new Error('Review fix attempt changed before delivery');
}

/** Kept apart from the send boundary and command id, which exist before anything is sent. */
export async function recordReviewFixDelivered(runId: string): Promise<void> {
  const run = getRun(runId);
  const fix = run && selectAgentContext(run, { role: 'review-fix' });
  if (fix)
    await upsertAgentContext(runId, 'review-fix', {
      id: fix.id,
      promptDeliveredAt: new Date().toISOString(),
    });
}

/** Whether anything proves the worker took this attempt's prompt. */
export const reviewFixWasDelivered = (fix: AgentContext): boolean =>
  Boolean(fix.promptDeliveredAt ?? fix.promptAcceptance ?? fix.lastSignalAt);

/** Retain the existing delivery receipt so later gate reads can bind the same turn. */
export async function rememberReviewFixTurn(
  runId: string,
  runner: string,
  turnToken: string,
  deliveryStartedAt: string,
  generation: number,
): Promise<void> {
  const run = getRun(runId);
  const fix = run && selectAgentContext(run, { role: 'review-fix' });
  if (!run || !fix?.runnerSessionId || !fix.runnerSessionPath) return;
  if (runSupersededSince(run, generation)) return;
  const promptAcceptance = {
    runner,
    deliveryStartedAt,
    turnToken,
    observedAt: Date.now(),
    sessionId: fix.runnerSessionId,
    sessionPath: fix.runnerSessionPath,
  };
  await upsertAgentContext(
    runId,
    'review-fix',
    { id: fix.id },
    {
      guard: async () => !runSupersededSince(getRun(runId), generation),
      resolvePatch: (current) =>
        current?.promptDeliveryStartedAt === deliveryStartedAt &&
        current.runnerSessionId === fix.runnerSessionId &&
        current.runnerSessionPath === fix.runnerSessionPath
          ? { promptAcceptance }
          : null,
      mirrorIf: (slot) => slot.current_run_id === runId,
    },
  );
}

/** Polls the worker's fix signal, the only acknowledgement left without a prompt receipt. */
export async function workerAcknowledgesFixTask(
  signalChanged: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + REVIEW_DELIVERY_PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, REVIEW_DELIVERY_PROBE_POLL_MS));
    if (await signalChanged()) return true;
  }
  return signalChanged();
}

/**
 * Bind the review-fix role to the runner session that just accepted the
 * fix prompt. A retained worker keeps its own session, so the fix role adopts
 * it. A fix relaunch, or a delivery that respawned the runner with the prompt
 * (`runnerReplaced`), started a new session: it is captured against the
 * delivery pane and bound to the worker role as well, so each fix round's
 * session gets its own usage receipt on the run.
 */
export async function recordReviewFixRunnerSession(
  vars: SlotVars,
  runId: string,
  runner: string,
  deliveryTarget: string,
  { runnerReplaced = false }: { runnerReplaced?: boolean } = {},
): Promise<void> {
  const latest = getRun(runId);
  const workerRole = primaryRoleForFlow(latest?.flowType);
  const workerContext = latest?.agentContexts?.find((ctx) => ctx.role === workerRole);
  const retained = resolvePersistedRunnerSessionBinding([
    {
      label: 'retained review worker context',
      runnerSessionId: workerContext?.runnerSessionId,
      runnerSessionPath: workerContext?.runnerSessionPath,
    },
  ]);
  if (retained.binding && !runnerReplaced) {
    await recordRunnerSessionForRole({
      runId,
      role: 'review-fix',
      session: retained.binding,
      captureLabel: 'retained review worker session',
    });
    return;
  }
  if (runnerReplaced) {
    // The bound session no longer receives the prompt. A capture that finds no transcript yet
    // must leave the roles unbound, not on the replaced session.
    await upsertAgentContext(runId, 'review-fix', clearedRunnerSessionContextPatch());
    if (workerContext)
      await upsertAgentContext(runId, workerRole, clearedRunnerSessionContextPatch());
  }
  const deliveryPane = await resolveExactTmuxWindowPane(vars, deliveryTarget);
  const relaunched = await captureAndRecordRunnerSession({
    vars,
    runner,
    runId,
    role: 'review-fix',
    captureLabel: 'review fix relaunch',
    capture: {
      paneId: deliveryPane?.paneId ?? null,
      slotId: vars.slotId,
      excludedSessionId: retained.binding?.runnerSessionId,
      excludedSessionPath: retained.binding?.runnerSessionPath,
    },
  });
  if (workerContext) {
    await recordRunnerSessionForRole({
      runId,
      role: workerRole,
      session: relaunched,
      paneId: deliveryPane?.paneId,
      captureLabel: 'review fix relaunch',
    });
  }
}

/**
 * Retry a deferred fix-task send until it lands or the window closes. Before
 * each retry the worker pane is re-resolved until a prompt might have been
 * sent, then retries remain bound to that pane. Bails early when the run
 * reaches a terminal status underneath the loop.
 */
export async function retryDeferredFixDelivery({
  runId,
  target,
  send,
  rediscover,
  persistTarget,
  getRun: getRunDep,
  shouldAbort = () => false,
  isTargetBound = () => false,
  deferredReason,
  turnInProgress = async () => false,
  retryIntervalMs = REVIEW_DELIVERY_RETRY_INTERVAL_MS,
  retryWindowMs = REVIEW_DELIVERY_RETRY_WINDOW_MS,
}: {
  runId: string;
  target: string;
  send: (target: string) => Promise<boolean>;
  rediscover: (storedTarget: string) => Promise<WorkerPaneRediscovery>;
  persistTarget: (target: string, window: string | null) => Promise<void>;
  getRun: typeof getRun;
  shouldAbort?: () => boolean;
  isTargetBound?: () => boolean;
  deferredReason?: () => string | null;
  /** The worker is mid-turn: its busy time does not count against the retry window. */
  turnInProgress?: (target: string) => Promise<boolean>;
  retryIntervalMs?: number;
  retryWindowMs?: number;
}): Promise<FixDeliveryRetryResult> {
  let deadline = Date.now() + retryWindowMs;
  let currentTarget = target;
  let sent = false;
  let attempt = 1;
  let seenWindows: string[] = [];
  while (!sent && !shouldAbort() && Date.now() < deadline) {
    const current = getRunDep(runId);
    if (!current || isTerminalRunStatus(current.status)) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — abandoning fix delivery retries: run is ${current?.status ?? 'gone'}`,
      );
      break;
    }
    attempt += 1;
    console.warn(
      `[review] run ${runId.slice(0, 8)} — fix task send deferred (attempt ${attempt - 1}); ${deferredReason?.() || 'delivery not yet acknowledged'}, retrying in ${retryIntervalMs / 1000}s`,
    );
    await new Promise((r) => setTimeout(r, retryIntervalMs));
    if (!isTargetBound()) {
      const rediscovery = await rediscover(currentTarget);
      if (rediscovery.seenWindows.length > 0) seenWindows = rediscovery.seenWindows;
      if (rediscovery.target && rediscovery.target !== currentTarget) {
        console.warn(
          `[review] run ${runId.slice(0, 8)} — fix delivery target ${currentTarget} no longer hosts the runner; adopting ${rediscovery.target}`,
        );
        currentTarget = rediscovery.target;
        await persistTarget(currentTarget, rediscovery.window);
      }
    }
    sent = await send(currentTarget);
    // A worker mid-turn is not refusing the task: the window restarts, so it lands at turn end.
    if (!sent && (await turnInProgress(currentTarget))) deadline = Date.now() + retryWindowMs;
  }
  return { sent, target: currentTarget, attempts: attempt, seenWindows };
}
