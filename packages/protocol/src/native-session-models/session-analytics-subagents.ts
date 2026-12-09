import { nativeEventSubagentId } from '../client-cache/native-subagent-coalesce.js';
import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
  NativeSessionSubagentEvent,
  NativeSessionSubagentMetric,
  NativeSessionTool,
} from '../rpc/native-session.js';

import {
  asRecord,
  computeElapsedMs,
  extractSubagentAgentType,
  extractSubagentDescription,
  extractSubagentLabel,
  extractSubagentUsageFromToolEvent,
  extractToolModelSelection,
  finiteNonNegative,
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  mergeUsageFields,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
  nonEmptyString,
  normalizeUsageObject,
  resolveModelSelection,
  SUBAGENT_ACTIVITY_MAX_CHARS,
  SUBAGENT_DESCRIPTION_MAX_CHARS,
  truncateLabel,
  truncateText,
} from './session-analytics-subagent-classify.js';
import {
  evictSettledSubagents,
  findEvictedSubagentMetric,
  reclaimEvictedSubagentSnapshot,
  settleEvictedSubagentSnapshots,
} from './session-analytics-subagent-eviction.js';

export { inferSubagentActivityFromTool, isSubagentToolCall, NATIVE_ANALYTICS_MAX_SUBAGENTS };

function scopedId(generation: string | undefined, rawId: string): string {
  return generation ? `${generation}:${rawId}` : rawId;
}

function sameGenerationOrUnscoped(itemId: string, generation: string | undefined): boolean {
  if (!generation || !itemId.includes(':')) return true;
  return itemId.startsWith(`${generation}:`);
}

function findSubagentIndex(
  list: readonly NativeSessionSubagentMetric[],
  keys: {
    id?: string;
    scoped?: string;
    childSessionId?: string;
    spawnToolCallId?: string;
    generation?: string;
  },
): number {
  const scopedSpawn = keys.spawnToolCallId
    ? scopedId(keys.generation, keys.spawnToolCallId)
    : undefined;
  const scopedChild = keys.childSessionId
    ? scopedId(keys.generation, keys.childSessionId)
    : undefined;
  return list.findIndex((item) => {
    if (keys.scoped && item.id === keys.scoped) return true;
    // Cross-generation correlation is allowed ONLY via confirmed childSessionId.
    if (
      keys.childSessionId &&
      (item.childSessionId === keys.childSessionId ||
        item.id === keys.childSessionId ||
        (scopedChild !== undefined && item.id === scopedChild))
    ) {
      return true;
    }
    if (keys.id && item.childSessionId === keys.id) return true;
    if (!sameGenerationOrUnscoped(item.id, keys.generation)) return false;
    if (keys.id && item.id === keys.id) return true;
    if (
      keys.spawnToolCallId &&
      (item.spawnToolCallId === keys.spawnToolCallId ||
        item.id === keys.spawnToolCallId ||
        (scopedSpawn !== undefined && item.id === scopedSpawn))
    ) {
      return true;
    }
    return false;
  });
}

function upsertSubagent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  entry: NativeSessionSubagentMetric,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  const reclaimed =
    existingIdx < 0
      ? reclaimEvictedSubagentSnapshot(base.evictedSubagentTotals, entry)
      : { reclaimed: false, totals: base.evictedSubagentTotals };
  const subagentCount =
    existingIdx >= 0 || reclaimed.reclaimed ? base.subagentCount : base.subagentCount + 1;
  if (existingIdx >= 0) list[existingIdx] = entry;
  else list.push(entry);
  const { retained, evictedSubagentTotals } = evictSettledSubagents(list, {
    ...base,
    evictedSubagentTotals: reclaimed.totals,
  });
  return {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    lastSequence: event.sequence,
    subagentCount,
    subagents: retained,
    ...(evictedSubagentTotals ? { evictedSubagentTotals } : {}),
  };
}

function isAsyncToolInput(tool: NativeSessionTool | undefined): boolean {
  const input = asRecord(tool?.input);
  return input?.run_in_background === true || input?.background === true;
}

/** Settle running subagents on `turn.completed` (sync only) or `session.closed` (all unfinished -> failed). */
export function settleRunningSubagents(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  includeAsync: boolean,
): NativeSessionAnalyticsAccumulator {
  const list = base.subagents;
  const hasEvictedActive = Boolean(base.evictedSubagentTotals?.evictedActiveSnapshots);
  if (!list?.some((item) => item.status === 'running') && !hasEvictedActive) return base;
  const terminalStatus: NativeSessionSubagentMetric['status'] =
    event.type === 'session.closed' || event.status === 'failed' || event.status === 'interrupted'
      ? 'failed'
      : 'completed';
  const genPrefix = event.generation ? `${event.generation}:` : '';
  let changed = false;
  const settled = (list ?? []).map((item) => {
    if (item.status !== 'running') return item;
    if (!includeAsync && item.async === true) return item;
    if (!includeAsync && genPrefix && item.id.includes(':') && !item.id.startsWith(genPrefix)) {
      return item;
    }
    changed = true;
    const elapsedMs = computeElapsedMs(item.startedAt, event.at, item.elapsedMs);
    const { currentActivity: _cleared, ...rest } = item;
    return {
      ...rest,
      status: terminalStatus,
      ...(event.at ? { completedAt: event.at } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    };
  });
  const evictedSettled = settleEvictedSubagentSnapshots(
    base.evictedSubagentTotals,
    includeAsync,
    genPrefix,
    terminalStatus,
  );
  if (evictedSettled.changed) changed = true;
  return changed
    ? {
        ...base,
        ...(list ? { subagents: settled } : {}),
        ...(evictedSettled.totals ? { evictedSubagentTotals: evictedSettled.totals } : {}),
      }
    : base;
}

/** Update live `currentActivity` of a tracked child subagent from a child-scoped tool event. */
export function foldChildToolActivityEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator | undefined {
  const childId = nativeEventSubagentId(event);
  if (!childId) return undefined;
  const list = [...(base.subagents ?? [])];
  const existingIdx = findSubagentIndex(list, {
    id: childId,
    childSessionId: childId,
    generation: event.generation,
  });
  if (existingIdx < 0) return undefined;
  const existing = list[existingIdx]!;
  if (existing.status !== 'running') {
    return { ...base, sessionId: event.sessionId || base.sessionId, lastSequence: event.sequence };
  }
  const nextActivity =
    event.type === 'tool.started' ? inferSubagentActivityFromTool(event.tool) : 'Generating';
  list[existingIdx] = { ...existing, currentActivity: nextActivity };
  return {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    lastSequence: event.sequence,
    subagents: list,
  };
}

function foldSubagentToolStarted(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  rawId: string,
  id: string,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  if (!isSubagentToolCall(event.tool)) return { ...base, lastSequence: event.sequence };
  const existing = existingIdx >= 0 ? list[existingIdx]! : undefined;
  const label = extractSubagentLabel(event.tool);
  const agentType = extractSubagentAgentType(event.tool) ?? existing?.agentType;
  const modelSelection = extractToolModelSelection(event, base.activeModel, existing);
  const description = extractSubagentDescription(event.tool, label) ?? existing?.description;
  const asyncChild =
    existing?.async === true || isAsyncToolInput(event.tool) || event.data?.asyncSubagent === true;
  const started: NativeSessionSubagentMetric = {
    ...(existing ?? {}),
    id: existing?.id ?? id,
    spawnToolCallId: existing?.spawnToolCallId ?? rawId,
    label,
    ...(agentType ? { agentType } : {}),
    status: 'running',
    ...(existing?.startedAt
      ? { startedAt: existing.startedAt }
      : event.at
        ? { startedAt: event.at }
        : {}),
    currentActivity: existing?.currentActivity ?? 'Generating',
    ...(asyncChild ? { async: true } : {}),
    ...modelSelection,
    ...(description ? { description } : {}),
  };
  return upsertSubagent(base, event, started, existingIdx, list);
}

function isFailedToolEvent(event: NativeSessionEvent): boolean {
  const toolStatus = event.tool?.status?.toLowerCase();
  return toolStatus === 'failed' || toolStatus === 'error' || event.status === 'failed';
}

function isAsyncToolCompletion(
  event: NativeSessionEvent,
  existing: NativeSessionSubagentMetric | undefined,
  failed: boolean,
): boolean {
  if (failed) return false;
  return (
    existing?.async === true || isAsyncToolInput(event.tool) || event.data?.asyncSubagent === true
  );
}

function resolveCompletedToolLifecycle(
  matchedExisting: NativeSessionSubagentMetric | undefined,
  event: NativeSessionEvent,
  failed: boolean,
): {
  status: NativeSessionSubagentMetric['status'];
  asyncLaunch: boolean;
  completedAt?: string;
  elapsedMs?: number;
} {
  const alreadySettled =
    matchedExisting?.async === true &&
    (matchedExisting.status === 'completed' || matchedExisting.status === 'failed');
  if (alreadySettled) {
    return {
      status: matchedExisting.status,
      asyncLaunch: false,
      completedAt: matchedExisting.completedAt,
      elapsedMs: matchedExisting.elapsedMs,
    };
  }
  const asyncLaunch = isAsyncToolCompletion(event, matchedExisting, failed);
  return {
    status: failed ? 'failed' : asyncLaunch ? 'running' : 'completed',
    asyncLaunch,
    completedAt: asyncLaunch ? undefined : event.at,
    elapsedMs: asyncLaunch
      ? matchedExisting?.elapsedMs
      : computeElapsedMs(matchedExisting?.startedAt, event.at, event.durationMs),
  };
}

function foldSubagentToolCompleted(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  rawId: string,
  id: string,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  const matchedExisting = existingIdx >= 0 ? list[existingIdx] : undefined;
  if (!matchedExisting && !isSubagentToolCall(event.tool)) {
    return { ...base, lastSequence: event.sequence };
  }
  const lifecycle = resolveCompletedToolLifecycle(matchedExisting, event, isFailedToolEvent(event));
  const childSessionId =
    nonEmptyString(event.data?.childSessionId) ?? matchedExisting?.childSessionId;
  const label = matchedExisting?.label ?? extractSubagentLabel(event.tool);
  const agentType = matchedExisting?.agentType ?? extractSubagentAgentType(event.tool);
  const modelSelection = extractToolModelSelection(event, base.activeModel, matchedExisting);
  const description = matchedExisting?.description ?? extractSubagentDescription(event.tool, label);
  const usageFields = mergeUsageFields(matchedExisting, extractSubagentUsageFromToolEvent(event));
  const updated: NativeSessionSubagentMetric = {
    id: matchedExisting?.id ?? id,
    spawnToolCallId: matchedExisting?.spawnToolCallId ?? rawId,
    label,
    status: lifecycle.status,
    ...usageFields,
    ...modelSelection,
  };
  if (childSessionId) updated.childSessionId = childSessionId;
  if (agentType) updated.agentType = agentType;
  if (matchedExisting?.startedAt) updated.startedAt = matchedExisting.startedAt;
  if (lifecycle.completedAt) updated.completedAt = lifecycle.completedAt;
  if (lifecycle.elapsedMs !== undefined) updated.elapsedMs = lifecycle.elapsedMs;
  if (lifecycle.asyncLaunch) {
    updated.currentActivity = matchedExisting?.currentActivity ?? 'Generating';
  }
  if (lifecycle.asyncLaunch || matchedExisting?.async) updated.async = true;
  if (description) updated.description = description;
  return upsertSubagent(base, event, updated, existingIdx, list);
}

/** Fold `tool.started` / `tool.completed` for spawn tools and child-scoped tool activity. */
export function foldSubagentToolEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const childActivityUpdate = foldChildToolActivityEvent(base, event);
  if (childActivityUpdate) return childActivityUpdate;

  const rawId = event.nativeId?.trim() || `seq-${event.sequence}`;
  const id = scopedId(event.generation, rawId);
  const list = [...(base.subagents ?? [])];
  const childSessionId = nonEmptyString(event.data?.childSessionId);
  const existingIdx = findSubagentIndex(list, {
    id: rawId,
    scoped: id,
    childSessionId,
    spawnToolCallId: rawId,
    generation: event.generation,
  });
  if (event.type === 'tool.started') {
    return foldSubagentToolStarted(base, event, rawId, id, existingIdx, list);
  }
  return foldSubagentToolCompleted(base, event, rawId, id, existingIdx, list);
}

function sanitizeActivity(raw: string | undefined): string | undefined {
  const trimmed = nonEmptyString(raw);
  return trimmed ? truncateText(trimmed, SUBAGENT_ACTIVITY_MAX_CHARS) : undefined;
}

function resolveLifecycleStatus(
  eventType: NativeSessionEvent['type'],
  existingStatus: NativeSessionSubagentMetric['status'] | undefined,
): NativeSessionSubagentMetric['status'] {
  if (eventType === 'subagent.failed') return 'failed';
  if (eventType === 'subagent.completed') return 'completed';
  if (eventType === 'subagent.started') return 'running';
  return existingStatus ?? 'running';
}

function resolveLifecycleIdentity(
  event: NativeSessionEvent,
  payload: NativeSessionSubagentEvent,
  existing: NativeSessionSubagentMetric | undefined,
) {
  const rawId =
    nonEmptyString(payload.id) ?? nonEmptyString(event.nativeId) ?? `seq-${event.sequence}`;
  const labelText = nonEmptyString(payload.label);
  const agentTypeText = nonEmptyString(payload.agentType);
  const descText = nonEmptyString(payload.description);
  return {
    id: existing?.id ?? scopedId(event.generation, rawId),
    childSessionId: nonEmptyString(payload.childSessionId) ?? existing?.childSessionId,
    spawnToolCallId: nonEmptyString(payload.spawnToolCallId) ?? existing?.spawnToolCallId,
    label: labelText ? truncateLabel(labelText) : (existing?.label ?? 'Subagent'),
    agentType: agentTypeText ? truncateLabel(agentTypeText) : existing?.agentType,
    description: descText
      ? truncateText(descText, SUBAGENT_DESCRIPTION_MAX_CHARS)
      : existing?.description,
  };
}

function resolveLifecycleTiming(
  event: NativeSessionEvent,
  payload: NativeSessionSubagentEvent,
  existing: NativeSessionSubagentMetric | undefined,
  isTerminal: boolean,
) {
  const startedAt =
    existing?.startedAt ?? (event.type === 'subagent.started' || !existing ? event.at : undefined);
  const completedAt = isTerminal
    ? (event.at ?? existing?.completedAt)
    : event.type === 'subagent.started'
      ? undefined
      : existing?.completedAt;
  const explicitDuration = payload.elapsedMs ?? event.durationMs;
  const elapsedMs = isTerminal
    ? computeElapsedMs(startedAt, event.at, explicitDuration)
    : (finiteNonNegative(explicitDuration) ?? existing?.elapsedMs);
  return { startedAt, completedAt, elapsedMs };
}

function buildLifecycleMetric(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  payload: NativeSessionSubagentEvent,
  existing: NativeSessionSubagentMetric | undefined,
): NativeSessionSubagentMetric {
  const identity = resolveLifecycleIdentity(event, payload, existing);
  const isTerminal = event.type === 'subagent.completed' || event.type === 'subagent.failed';
  const timing = resolveLifecycleTiming(event, payload, existing, isTerminal);
  const currentActivity = isTerminal
    ? undefined
    : (sanitizeActivity(payload.currentActivity) ?? existing?.currentActivity ?? 'Generating');
  const modelSelection = resolveModelSelection(
    payload.model,
    payload.modelInherited,
    base.activeModel,
    existing,
  );
  const normalizedUsage = payload.usage
    ? normalizeUsageObject(payload.usage as Record<string, unknown>)
    : undefined;
  const metric: NativeSessionSubagentMetric = {
    id: identity.id,
    label: identity.label,
    status: resolveLifecycleStatus(event.type, existing?.status),
    ...mergeUsageFields(existing, normalizedUsage),
    ...modelSelection,
  };
  if (identity.childSessionId) metric.childSessionId = identity.childSessionId;
  if (identity.spawnToolCallId) metric.spawnToolCallId = identity.spawnToolCallId;
  if (identity.agentType) metric.agentType = identity.agentType;
  if (timing.startedAt) metric.startedAt = timing.startedAt;
  if (timing.completedAt) metric.completedAt = timing.completedAt;
  if (timing.elapsedMs !== undefined) metric.elapsedMs = timing.elapsedMs;
  if (currentActivity) metric.currentActivity = currentActivity;
  const asyncFlag = payload.async ?? existing?.async;
  if (asyncFlag !== undefined) metric.async = asyncFlag;
  if (identity.description && identity.description !== identity.label) {
    metric.description = identity.description;
  }
  return metric;
}

/** Fold canonical `subagent.started` / `subagent.updated` / `subagent.completed` / `subagent.failed`. */
export function foldSubagentLifecycleEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const payload = event.subagent;
  if (!payload) {
    return { ...base, sessionId: event.sessionId || base.sessionId, lastSequence: event.sequence };
  }
  const rawId =
    nonEmptyString(payload.id) ?? nonEmptyString(event.nativeId) ?? `seq-${event.sequence}`;
  const scoped = scopedId(event.generation, rawId);
  const childSessionId = nonEmptyString(payload.childSessionId);
  const list = [...(base.subagents ?? [])];
  const existingIdx = findSubagentIndex(list, {
    id: rawId,
    scoped,
    childSessionId,
    spawnToolCallId: nonEmptyString(payload.spawnToolCallId),
    generation: event.generation,
  });
  const existing =
    existingIdx >= 0
      ? list[existingIdx]
      : findEvictedSubagentMetric(base.evictedSubagentTotals, {
          id: rawId,
          scoped,
          childSessionId,
        });
  const skipSettledEvictedUpdate =
    existingIdx < 0 && existing?.status !== 'running' && event.type !== 'subagent.started';
  if (payload.updateOnly === true && (!existing || skipSettledEvictedUpdate)) {
    return { ...base, sessionId: event.sessionId || base.sessionId, lastSequence: event.sequence };
  }
  const nextEntry = buildLifecycleMetric(base, event, payload, existing);
  return upsertSubagent(base, event, nextEntry, existingIdx, list);
}
