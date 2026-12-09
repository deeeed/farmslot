import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvictedSubagentSnapshot,
  NativeSessionEvictedSubagentTotals,
  NativeSessionSubagentMetric,
} from '../rpc/native-session.js';

import {
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
  resolveChildSubagentMetric,
} from './session-analytics-subagent-classify.js';

const MAX_EVICTED_ACTIVE_SNAPSHOTS = 64;

function applyEvictedContribution(
  target: NativeSessionEvictedSubagentTotals,
  snap: NativeSessionEvictedSubagentSnapshot,
  sign: 1 | -1,
): void {
  if (snap.tokens !== undefined) {
    target.tokens = Math.max(0, target.tokens + sign * snap.tokens);
    if (sign > 0) target.hasTokens = true;
  }
  if (snap.costUsd !== undefined) {
    target.costUsd = Math.max(0, target.costUsd + sign * snap.costUsd);
    if (sign > 0) target.hasCost = true;
  }
  if (snap.usageIncludedInParent !== false) return;
  target.unincludedInputTokens = Math.max(
    0,
    target.unincludedInputTokens + sign * (snap.inputTokens ?? 0),
  );
  target.unincludedOutputTokens = Math.max(
    0,
    target.unincludedOutputTokens + sign * (snap.outputTokens ?? 0),
  );
  target.unincludedCacheReadTokens = Math.max(
    0,
    target.unincludedCacheReadTokens + sign * (snap.cacheReadTokens ?? 0),
  );
  target.unincludedCacheWriteTokens = Math.max(
    0,
    target.unincludedCacheWriteTokens + sign * (snap.cacheWriteTokens ?? 0),
  );
  target.unincludedReasoningTokens = Math.max(
    0,
    target.unincludedReasoningTokens + sign * (snap.reasoningTokens ?? 0),
  );
  target.unincludedTotalTokens = Math.max(
    0,
    target.unincludedTotalTokens + sign * (snap.tokens ?? 0),
  );
  if (snap.costUsd === undefined) {
    if ((snap.tokens ?? 0) > 0) {
      target.unincludedUnpricedCount = Math.max(0, (target.unincludedUnpricedCount ?? 0) + sign);
    }
    return;
  }
  if (snap.costEstimated) {
    target.unincludedEstimatedCostUsd = Math.max(
      0,
      target.unincludedEstimatedCostUsd + sign * snap.costUsd,
    );
    if (sign > 0) target.hasUnincludedEstimatedCost = true;
  } else {
    target.unincludedReportedCostUsd = Math.max(
      0,
      target.unincludedReportedCostUsd + sign * snap.costUsd,
    );
    if (sign > 0) target.hasUnincludedReportedCost = true;
  }
}

export function foldEvictedSubagent(
  prev: NativeSessionEvictedSubagentTotals | undefined,
  child: NativeSessionSubagentMetric,
  fallbackModel: string | undefined,
  fallbackAt: string | undefined,
): NativeSessionEvictedSubagentTotals {
  const next: NativeSessionEvictedSubagentTotals = prev
    ? {
        ...prev,
        ...(prev.evictedActiveSnapshots
          ? { evictedActiveSnapshots: { ...prev.evictedActiveSnapshots } }
          : {}),
      }
    : {
        tokens: 0,
        costUsd: 0,
        unincludedInputTokens: 0,
        unincludedOutputTokens: 0,
        unincludedCacheReadTokens: 0,
        unincludedCacheWriteTokens: 0,
        unincludedReasoningTokens: 0,
        unincludedTotalTokens: 0,
        unincludedReportedCostUsd: 0,
        unincludedEstimatedCostUsd: 0,
      };
  const { metric, costWasEstimated } = resolveChildSubagentMetric(child, fallbackModel, fallbackAt);
  const snap: NativeSessionEvictedSubagentSnapshot = {
    id: metric.id,
    status: metric.status,
    label: metric.label,
    ...(metric.childSessionId ? { childSessionId: metric.childSessionId } : {}),
    ...(metric.spawnToolCallId ? { spawnToolCallId: metric.spawnToolCallId } : {}),
    ...(metric.agentType ? { agentType: metric.agentType } : {}),
    ...(metric.model ? { model: metric.model } : {}),
    ...(metric.modelInherited ? { modelInherited: true } : {}),
    ...(metric.startedAt ? { startedAt: metric.startedAt } : {}),
    ...(metric.async !== undefined ? { async: metric.async } : {}),
    ...(metric.tokens !== undefined ? { tokens: metric.tokens } : {}),
    ...(metric.inputTokens !== undefined ? { inputTokens: metric.inputTokens } : {}),
    ...(metric.outputTokens !== undefined ? { outputTokens: metric.outputTokens } : {}),
    ...(metric.cacheReadTokens !== undefined ? { cacheReadTokens: metric.cacheReadTokens } : {}),
    ...(metric.cacheWriteTokens !== undefined ? { cacheWriteTokens: metric.cacheWriteTokens } : {}),
    ...(metric.reasoningTokens !== undefined ? { reasoningTokens: metric.reasoningTokens } : {}),
    ...(metric.costUsd !== undefined ? { costUsd: metric.costUsd } : {}),
    ...(costWasEstimated && metric.costUsd !== undefined ? { costEstimated: true } : {}),
    ...(metric.usageIncludedInParent !== undefined
      ? { usageIncludedInParent: metric.usageIncludedInParent }
      : {}),
  };
  applyEvictedContribution(next, snap, 1);
  if (child.status === 'running' || child.async === true) {
    const map = next.evictedActiveSnapshots ?? {};
    map[snap.id] = snap;
    const keys = Object.keys(map);
    if (keys.length > MAX_EVICTED_ACTIVE_SNAPSHOTS) delete map[keys[0]!];
    next.evictedActiveSnapshots = map;
  }
  return next;
}

function matchEvictedKey(
  snapshots: Record<string, NativeSessionEvictedSubagentSnapshot>,
  keys: { id?: string; scoped?: string; childSessionId?: string },
): string | undefined {
  return Object.keys(snapshots).find((key) => {
    const snap = snapshots[key]!;
    if (keys.scoped && snap.id === keys.scoped) return true;
    if (keys.id && (snap.id === keys.id || snap.childSessionId === keys.id)) return true;
    if (
      keys.childSessionId &&
      (snap.childSessionId === keys.childSessionId || snap.id === keys.childSessionId)
    ) {
      return true;
    }
    return false;
  });
}

function snapshotToMetric(snap: NativeSessionEvictedSubagentSnapshot): NativeSessionSubagentMetric {
  return {
    id: snap.id,
    label: snap.label ?? 'Subagent',
    status: snap.status ?? 'running',
    ...(snap.childSessionId ? { childSessionId: snap.childSessionId } : {}),
    ...(snap.spawnToolCallId ? { spawnToolCallId: snap.spawnToolCallId } : {}),
    ...(snap.agentType ? { agentType: snap.agentType } : {}),
    ...(snap.model ? { model: snap.model } : {}),
    ...(snap.modelInherited ? { modelInherited: true } : {}),
    ...(snap.startedAt ? { startedAt: snap.startedAt } : {}),
    ...(snap.async !== undefined ? { async: snap.async } : {}),
    ...(snap.tokens !== undefined ? { tokens: snap.tokens } : {}),
    ...(snap.inputTokens !== undefined ? { inputTokens: snap.inputTokens } : {}),
    ...(snap.outputTokens !== undefined ? { outputTokens: snap.outputTokens } : {}),
    ...(snap.cacheReadTokens !== undefined ? { cacheReadTokens: snap.cacheReadTokens } : {}),
    ...(snap.cacheWriteTokens !== undefined ? { cacheWriteTokens: snap.cacheWriteTokens } : {}),
    ...(snap.reasoningTokens !== undefined ? { reasoningTokens: snap.reasoningTokens } : {}),
    ...(snap.costUsd !== undefined ? { costUsd: snap.costUsd } : {}),
    ...(snap.costEstimated ? { costEstimated: true } : {}),
    ...(snap.usageIncludedInParent !== undefined
      ? { usageIncludedInParent: snap.usageIncludedInParent }
      : {}),
  };
}

/** Restore an evicted running child's saved metric before folding a subsequent update onto it. */
export function findEvictedSubagentMetric(
  prev: NativeSessionEvictedSubagentTotals | undefined,
  keys: { id?: string; scoped?: string; childSessionId?: string },
): NativeSessionSubagentMetric | undefined {
  const snapshots = prev?.evictedActiveSnapshots;
  if (!snapshots) return undefined;
  const matchKey = matchEvictedKey(snapshots, keys);
  return matchKey ? snapshotToMetric(snapshots[matchKey]!) : undefined;
}

export function reclaimEvictedSubagentSnapshot(
  prev: NativeSessionEvictedSubagentTotals | undefined,
  entry: NativeSessionSubagentMetric,
): { reclaimed: boolean; totals: NativeSessionEvictedSubagentTotals | undefined } {
  const snapshots = prev?.evictedActiveSnapshots;
  if (!prev || !snapshots) return { reclaimed: false, totals: prev };
  const matchKey = matchEvictedKey(snapshots, {
    id: entry.id,
    scoped: entry.id,
    childSessionId: entry.childSessionId,
  });
  if (!matchKey) return { reclaimed: false, totals: prev };
  const nextSnapshots = { ...snapshots };
  const snap = nextSnapshots[matchKey]!;
  delete nextSnapshots[matchKey];
  const next: NativeSessionEvictedSubagentTotals = { ...prev };
  applyEvictedContribution(next, snap, -1);
  if (Object.keys(nextSnapshots).length > 0) next.evictedActiveSnapshots = nextSnapshots;
  else delete next.evictedActiveSnapshots;
  return { reclaimed: true, totals: next };
}

/** Cap retained subagent rows to `NATIVE_ANALYTICS_MAX_SUBAGENTS`, evicting settled rows first. */
export function evictSettledSubagents(
  list: NativeSessionSubagentMetric[],
  base: NativeSessionAnalyticsAccumulator,
): {
  retained: NativeSessionSubagentMetric[];
  evictedSubagentTotals: NativeSessionAnalyticsAccumulator['evictedSubagentTotals'];
} {
  let evictedSubagentTotals = base.evictedSubagentTotals;
  if (list.length <= NATIVE_ANALYTICS_MAX_SUBAGENTS) {
    return { retained: list, evictedSubagentTotals };
  }
  let overflow = list.length - NATIVE_ANALYTICS_MAX_SUBAGENTS;
  const afterSettledEviction: NativeSessionSubagentMetric[] = [];
  for (const item of list) {
    if (overflow > 0 && item.status !== 'running') {
      evictedSubagentTotals = foldEvictedSubagent(
        evictedSubagentTotals,
        item,
        base.activeModel,
        base.lastUsageAt,
      );
      overflow -= 1;
      continue;
    }
    afterSettledEviction.push(item);
  }
  if (overflow <= 0) {
    return { retained: afterSettledEviction, evictedSubagentTotals };
  }
  for (let i = 0; i < overflow; i += 1) {
    evictedSubagentTotals = foldEvictedSubagent(
      evictedSubagentTotals,
      afterSettledEviction[i]!,
      base.activeModel,
      base.lastUsageAt,
    );
  }
  return { retained: afterSettledEviction.slice(overflow), evictedSubagentTotals };
}

/** Settle evicted running snapshots on `turn.completed` (sync only) or `session.closed` (all). */
export function settleEvictedSubagentSnapshots(
  evicted: NativeSessionEvictedSubagentTotals | undefined,
  includeAsync: boolean,
  genPrefix: string,
  terminalStatus: NativeSessionSubagentMetric['status'],
): { changed: boolean; totals: NativeSessionEvictedSubagentTotals | undefined } {
  if (!evicted?.evictedActiveSnapshots) return { changed: false, totals: evicted };
  if (includeAsync) {
    const { evictedActiveSnapshots: _cleared, ...rest } = evicted;
    return { changed: true, totals: rest };
  }
  let changed = false;
  const updated = { ...evicted.evictedActiveSnapshots };
  for (const [key, snap] of Object.entries(updated)) {
    if ((snap.status ?? 'running') !== 'running' || snap.async === true) continue;
    if (genPrefix && snap.id.includes(':') && !snap.id.startsWith(genPrefix)) continue;
    updated[key] = { ...snap, status: terminalStatus };
    changed = true;
  }
  return changed
    ? { changed: true, totals: { ...evicted, evictedActiveSnapshots: updated } }
    : { changed: false, totals: evicted };
}
