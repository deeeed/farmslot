// chat-summary.ts — session summary projection and inline live cost enrichment for `farmslot chat`.

import {
  type CopilotRuntimeSession,
  type CopilotRuntimeStatus,
  deriveNativeSessionAnalytics,
  formatInlineLiveSessionCost,
  type NativeCommandReceipt,
  type NativeSessionAnalytics,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

export interface ChatQueuedMessage extends Pick<
  NativeCommandReceipt,
  'commandId' | 'state' | 'text' | 'textTruncated' | 'attachmentCount'
> {
  queued: true;
  steered: boolean;
}

export function summarizeQueuedMessages(
  commands: readonly NativeCommandReceipt[],
  generation: string,
): ChatQueuedMessage[] {
  return commands
    .filter(
      (command) =>
        command.generation === generation &&
        !command.outcome &&
        isNativeReceiptActivelyQueued(command),
    )
    .map(({ commandId, state, steered, text, textTruncated, attachmentCount }) => ({
      commandId,
      state,
      queued: true,
      steered: Boolean(steered),
      text,
      textTruncated,
      attachmentCount,
    }));
}

export interface ChatSessionSummary {
  id: string;
  name?: string;
  runner: string;
  model?: string;
  executionNodeId: string;
  cwd: string;
  status: NativeSessionInfo['state'];
  queuedCount?: number | null;
  slotId?: string;
  mode: NativeSessionInfo['mode'];
  approvalMode?: NativeSessionInfo['approvalMode'];
  /** The session was launched with the Observable Work rule. */
  observableWorkGuidance?: true;
  costUsd?: number;
  costSource?: 'reported' | 'estimated';
  costLabel?: string;
  isCopilot?: true;
  copilotStatus?: CopilotRuntimeStatus;
}

export function isActiveNativeSession(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return session.state !== 'closed' && session.state !== 'failed';
}

export function copilotExecutionNodeId(
  copilot: Pick<CopilotRuntimeSession, 'nativeSession'>,
): string {
  return copilot.nativeSession?.executionNodeId ?? 'local';
}

export function copilotEffectiveRunnerModel(
  copilot: Pick<CopilotRuntimeSession, 'runner' | 'model' | 'activeFallback'>,
): { runner: string; model?: string } {
  const runner = copilot.activeFallback?.runner ?? copilot.runner;
  const model = copilot.activeFallback?.model ?? copilot.model;
  return {
    runner,
    ...(model && model !== 'unknown' ? { model } : {}),
  };
}

export function matchesCopilotNativeSession(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  copilot: Pick<CopilotRuntimeSession, 'nativeSession'> | undefined,
): boolean {
  if (!copilot?.nativeSession?.sessionId) return false;
  return (
    session.id === copilot.nativeSession.sessionId &&
    session.executionNodeId === copilotExecutionNodeId(copilot)
  );
}

export function chatSessionScopeKey(executionNodeId: string | undefined, cwd: string): string {
  return `${executionNodeId ?? 'local'}:${cwd.replace(/\/+$/, '') || '/'}`;
}

function copilotStatusToNativeState(status: CopilotRuntimeStatus): NativeSessionInfo['state'] {
  if (status === 'running') return 'running';
  if (status === 'starting' || status === 'reconnecting') return 'starting';
  if (status === 'failed' || status === 'ambiguous') return 'failed';
  return 'closed';
}

export function summarizeChatSession(
  session: NativeSessionInfo,
  slotByScope?: ReadonlyMap<string, string>,
  copilot?: CopilotRuntimeSession,
  analytics?: Pick<NativeSessionAnalytics, 'costUsd' | 'costSource'> | null,
): ChatSessionSummary {
  const slotId = slotByScope?.get(chatSessionScopeKey(session.executionNodeId, session.cwd));
  const isCopilot = matchesCopilotNativeSession(session, copilot);
  const inlineCost = formatInlineLiveSessionCost({
    analytics,
    liveUsage: session.liveUsage,
    model: session.observedModel ?? session.model,
  });
  return {
    id: session.id,
    ...(session.name ? { name: session.name } : {}),
    runner: session.runner,
    ...(session.observedModel || session.model
      ? { model: session.observedModel ?? session.model }
      : {}),
    executionNodeId: session.executionNodeId,
    cwd: session.cwd,
    status: session.state,
    // Dormant sessions and older hosts can lack a queue index.
    queuedCount: session.queuedCount ?? null,
    ...(slotId ? { slotId } : {}),
    mode: session.mode,
    ...(session.approvalMode ? { approvalMode: session.approvalMode } : {}),
    ...(session.observableWorkGuidance ? { observableWorkGuidance: true } : {}),
    ...(inlineCost
      ? {
          costUsd: inlineCost.costUsd,
          costSource: inlineCost.costSource,
          costLabel: inlineCost.label,
        }
      : {}),
    ...(isCopilot && copilot ? { isCopilot: true as const, copilotStatus: copilot.status } : {}),
  };
}

export function summarizeChatSnapshotSession(
  snapshot: {
    session: NativeSessionInfo;
    events: readonly NativeSessionEvent[];
    analytics?: NativeSessionAnalyticsAccumulator;
  },
  slotByScope?: ReadonlyMap<string, string>,
  copilot?: CopilotRuntimeSession,
): ChatSessionSummary {
  const analytics = deriveNativeSessionAnalytics({
    session: snapshot.session,
    events: snapshot.events,
    cumulative: snapshot.analytics,
  });
  return summarizeChatSession(snapshot.session, slotByScope, copilot, analytics);
}

export function summarizeCopilotRuntime(
  copilot: CopilotRuntimeSession,
  matchedSession?: NativeSessionInfo,
  slotByScope?: ReadonlyMap<string, string>,
): ChatSessionSummary {
  if (matchedSession) {
    return {
      ...summarizeChatSession(matchedSession, slotByScope),
      isCopilot: true,
      copilotStatus: copilot.status,
    };
  }
  const executionNodeId = copilotExecutionNodeId(copilot);
  const cwd = copilot.checkout.path;
  const slotId = slotByScope?.get(chatSessionScopeKey(executionNodeId, cwd));
  const { runner, model } = copilotEffectiveRunnerModel(copilot);
  return {
    id: copilot.nativeSession?.sessionId ?? copilot.runtimeId,
    runner,
    ...(model ? { model } : {}),
    executionNodeId,
    cwd,
    status: copilotStatusToNativeState(copilot.status),
    queuedCount: copilot.nativeSession ? null : 0,
    ...(slotId ? { slotId } : {}),
    mode: 'default',
    approvalMode: copilot.safetyTier === 'dangerous' ? 'bypass' : 'ask',
    isCopilot: true,
    copilotStatus: copilot.status,
  };
}

export function buildChatSessionList(
  sessions: readonly NativeSessionInfo[],
  options: {
    all?: boolean;
    executionNodeId?: string;
    copilot?: CopilotRuntimeSession;
    slotByScope?: ReadonlyMap<string, string>;
  } = {},
): ChatSessionSummary[] {
  const includeCopilot =
    Boolean(options.copilot) &&
    (!options.executionNodeId ||
      copilotExecutionNodeId(options.copilot!) === options.executionNodeId);

  const matchedCopilot = includeCopilot
    ? sessions.find((session) => matchesCopilotNativeSession(session, options.copilot))
    : undefined;

  const copilotSummary = includeCopilot
    ? summarizeCopilotRuntime(options.copilot!, matchedCopilot, options.slotByScope)
    : undefined;

  const scoped = options.executionNodeId
    ? sessions.filter((session) => session.executionNodeId === options.executionNodeId)
    : sessions;

  const withoutCopilot = matchedCopilot
    ? scoped.filter(
        (session) =>
          !(
            session.id === matchedCopilot.id &&
            session.executionNodeId === matchedCopilot.executionNodeId
          ),
      )
    : scoped;

  const visible = options.all ? withoutCopilot : withoutCopilot.filter(isActiveNativeSession);
  const summaries = visible.map((session) => summarizeChatSession(session, options.slotByScope));
  return copilotSummary ? [copilotSummary, ...summaries] : summaries;
}
