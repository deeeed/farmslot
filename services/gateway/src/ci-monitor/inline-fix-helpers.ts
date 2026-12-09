import { type AgentContext, primaryRoleForFlow, type Run } from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { runnerActivityIsBusy } from '../runners/observability-files.js';
import { isObservabilityReadingAuthoritative } from '../runners/observability-send-decision.js';
import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import type { runnerRetainedSessionHandoff } from '../runners/registry.js';
import { resolveRunRetainedSessionBinding } from '../runners/session-process.js';

export const INLINE_FIX_TIMEOUT_MS = 10 * 60_000;

/**
 * Whether the inline-fix worker is still busy on its task. With a turn token the
 * exact runner turn is the proof; a delivery recovered after a gateway restart
 * has none, and then the runner hook's activity reading stands in, because the
 * alternative (declaring the turn inactive) abandons a worker mid-tool and lets
 * a chained follow-up tear it down.
 */
export function inlineFixRunnerStillBusy(
  hasTurnToken: boolean,
  turnState: { value: string; confidence: string } | null | undefined,
  activity: ObservabilityReading<RunnerActivity> | null | undefined,
): boolean {
  if (hasTurnToken) return turnState?.value === 'active' && turnState.confidence === 'high';
  return (
    isObservabilityReadingAuthoritative(activity) &&
    activity.value !== 'unknown' &&
    runnerActivityIsBusy(activity.value)
  );
}

export interface InlineFixProgress {
  lastProgressAt: number;
  toolProgressAt?: number | null;
  stalled: boolean;
}

export function advanceInlineFixProgress(
  previous: InlineFixProgress,
  turnState: ObservabilityReading<RunnerSessionDeliveryState> | null,
  now: number,
): InlineFixProgress {
  const toolProgressAt =
    turnState?.lastToolProgressAt !== undefined
      ? turnState.lastToolProgressAt
      : previous.toolProgressAt;
  const advanced =
    typeof toolProgressAt === 'number' &&
    (previous.toolProgressAt == null || toolProgressAt > previous.toolProgressAt);
  const lastProgressAt = advanced ? now : previous.lastProgressAt;
  return {
    toolProgressAt,
    lastProgressAt,
    stalled:
      inlineFixRunnerStillBusy(true, turnState, null) &&
      toolProgressAt !== undefined &&
      now - lastProgressAt >= INLINE_FIX_TIMEOUT_MS,
  };
}

export function resolveCiFixRetainedSession(run: Run | undefined) {
  if (!run) return { binding: null, reason: null };
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  return resolveRunRetainedSessionBinding(run, primaryContext);
}

export function resolveCiFixReplacementOwner(
  run: Run | undefined,
  target: string,
): AgentContext | null {
  if (!run) return null;
  const candidates = (run.agentContexts ?? []).filter((context) => {
    const stored = context.target;
    if (!stored || !context.signalFile) return false;
    return (
      stored.target === target ||
      stored.pane === target ||
      (stored.session && stored.window && `${stored.session}:${stored.window}` === target)
    );
  });
  const primaryRole = primaryRoleForFlow(run.flowType);
  const followups = candidates
    .filter(
      (context) =>
        context.role !== 'ci-fix' && context.role !== primaryRole && context.role !== 'primary',
    )
    .sort((left, right) => Date.parse(right.updatedAt ?? '') - Date.parse(left.updatedAt ?? ''));
  const activeFollowups = followups.filter(
    (context) => context.status === 'working' || context.status === 'launching',
  );
  if (activeFollowups.length > 1) return null;
  return (
    activeFollowups[0] ??
    followups[0] ??
    candidates.find((context) => context.role === primaryRole) ??
    null
  );
}

export function recoveredCiFixHasDeliveryProof(
  context: AgentContext | null,
  handoff: ReturnType<typeof runnerRetainedSessionHandoff>,
  currentPanePid: string | null,
): boolean {
  return Boolean(
    context &&
    handoff === 'argv-relaunch' &&
    context.promptDeliveryStartedAt &&
    currentPanePid &&
    currentPanePid !== context.deliveryBaselinePanePid,
  );
}

export function ciFixAttemptPrompt(
  prompt: string,
  runId: string,
  attempt: number,
  headSha: string,
): string {
  return `CI fix attempt ${attempt} for run ${runId} at ${headSha}. ${prompt.replace(/\s*\r?\n\s*/g, ' ')}`;
}

export function ciFixPromptForRecovery(
  prompt: string,
  recoveredContext: Pick<AgentContext, 'ciFixPrompt' | 'promptDeliveryStartedAt'> | null,
  runId: string,
  attempt: number,
  headSha: string,
): string {
  if (recoveredContext?.ciFixPrompt) return recoveredContext.ciFixPrompt;
  return recoveredContext?.promptDeliveryStartedAt
    ? prompt
    : ciFixAttemptPrompt(prompt, runId, attempt, headSha);
}

export function ciFixHasUnconfirmedPromptSend(sent: boolean, sendAttempted: boolean): boolean {
  return !sent && sendAttempted;
}
