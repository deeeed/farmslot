import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
} from '../rpc/native-session.js';

const NATIVE_ANALYTICS_MAX_TURN_KEYS = 32;
const NATIVE_ANALYTICS_MAX_COMPACTION_BOUNDARIES = 64;

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function turnKeyForEvent(event: NativeSessionEvent): string | undefined {
  const rawTurnId = event.commandId ?? event.turnId;
  return rawTurnId ? `${event.generation}:${rawTurnId}` : undefined;
}

export function recordAssistantTurn(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  clearActiveFlag: boolean,
): Pick<
  NativeSessionAnalyticsAccumulator,
  'totalAssistantMessages' | 'assistantTurnKeys' | 'activeTurnHasAssistantText'
> {
  const turnKey = turnKeyForEvent(event);
  const existingKeys = base.assistantTurnKeys ?? [];
  const baseCount = base.totalAssistantMessages ?? 0;
  if (turnKey) {
    const nextKeys = existingKeys.includes(turnKey)
      ? existingKeys
      : [...existingKeys, turnKey].slice(-NATIVE_ANALYTICS_MAX_TURN_KEYS);
    return {
      totalAssistantMessages: existingKeys.includes(turnKey) ? baseCount : baseCount + 1,
      assistantTurnKeys: nextKeys,
      ...(clearActiveFlag
        ? { activeTurnHasAssistantText: undefined }
        : base.activeTurnHasAssistantText
          ? { activeTurnHasAssistantText: true }
          : {}),
    };
  }
  const alreadyCounted = base.activeTurnHasAssistantText === true;
  return {
    totalAssistantMessages: alreadyCounted ? baseCount : baseCount + 1,
    ...(existingKeys.length ? { assistantTurnKeys: existingKeys } : {}),
    activeTurnHasAssistantText: clearActiveFlag ? undefined : true,
  };
}

export function applyTurnCompletedCounters(
  acc: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const assistant = recordAssistantTurn(acc, event, true);
  return {
    ...acc,
    sessionId: event.sessionId || acc.sessionId,
    totalTurns: (acc.totalTurns ?? 0) + 1,
    ...assistant,
  };
}

export function foldCompactionEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const compaction = event.compaction;
  const boundaryId = nonEmptyString(compaction?.boundaryId ?? event.nativeId);
  const existingIds = base.compactionBoundaryIds ?? [];
  if (boundaryId && existingIds.includes(boundaryId)) {
    return { ...base, sessionId: event.sessionId || base.sessionId, lastSequence: event.sequence };
  }
  const pre = finiteNonNegative(compaction?.preTokens);
  const post = finiteNonNegative(compaction?.postTokens);
  const reclaimed =
    pre !== undefined && post !== undefined && pre > post ? Math.round(pre - post) : 0;
  const candidateLatest = {
    ...(event.at ? { at: event.at } : {}),
    ...(compaction?.trigger ? { trigger: compaction.trigger } : {}),
    ...(boundaryId ? { boundaryId } : {}),
    ...(pre !== undefined ? { preTokens: Math.round(pre) } : {}),
    ...(post !== undefined ? { postTokens: Math.round(post) } : {}),
  };
  const shouldReplaceLatest =
    !base.latestCompaction ||
    !base.latestCompaction.at ||
    Boolean(event.at && event.at >= base.latestCompaction.at);
  return {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    lastSequence: event.sequence,
    compactionCount: (base.compactionCount ?? 0) + 1,
    compactionTokensReclaimed: (base.compactionTokensReclaimed ?? 0) + reclaimed,
    latestCompaction: shouldReplaceLatest ? candidateLatest : base.latestCompaction,
    ...(boundaryId
      ? {
          compactionBoundaryIds: [...existingIds, boundaryId].slice(
            -NATIVE_ANALYTICS_MAX_COMPACTION_BOUNDARIES,
          ),
        }
      : {}),
  };
}
