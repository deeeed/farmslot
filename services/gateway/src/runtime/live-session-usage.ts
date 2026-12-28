import {
  type AgentContext,
  isTerminalRunStatus,
  type LiveSessionUsage,
  liveSessionUsageFromAnalytics,
  type LiveUsageThrottleOptions,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  reconcileLiveSessionUsage,
  shouldAcceptLiveSessionUsageUpdate,
} from '@farmslot/protocol';

import type { ObservabilityReading } from '../runners/observability-types.js';
import { accountUsageForLive } from '../runs/account-attribution.js';
import { getRun, updateRun } from '../runs/store.js';

/**
 * In-memory last-accepted ingest clock per `(runId, sessionKey)` to guard throttling
 * against duplicate timestamps or node clock skew without extra disk I/O.
 */
const lastAcceptedBySession = new Map<string, number>();

function throttleKey(runId: string, sessionKey: string): string {
  return `${runId}\u0000${sessionKey}`;
}

/** Clear throttle state for one run (on settlement/cleanup) or all runs (in tests). */
export function clearLiveSessionUsageThrottle(runId?: string): void {
  if (!runId) {
    lastAcceptedBySession.clear();
    return;
  }
  const prefix = `${runId}\u0000`;
  for (const key of lastAcceptedBySession.keys()) {
    if (key.startsWith(prefix)) lastAcceptedBySession.delete(key);
  }
}

export interface RecordLiveSessionUsageOptions extends Omit<
  LiveUsageThrottleOptions,
  'lastAcceptedAtMs'
> {
  /** Override wall-clock timestamp in ms (used in deterministic tests). */
  nowMs?: number;
}

/**
 * Find an existing live entry for the same session — either by exact `sessionKey` or by
 * matching `nativeSessionId` (when `runnerSessionId` binds mid-session and upgrades the key).
 */
function findMatchingLiveEntry(
  liveMap: Readonly<Record<string, LiveSessionUsage>> | undefined,
  incoming: LiveSessionUsage,
): { key: string; entry: LiveSessionUsage } | undefined {
  if (!liveMap) return undefined;
  const exact = liveMap[incoming.sessionKey];
  if (exact) return { key: incoming.sessionKey, entry: exact };
  if (incoming.nativeSessionId) {
    for (const [key, entry] of Object.entries(liveMap)) {
      if (entry.runner === incoming.runner && entry.nativeSessionId === incoming.nativeSessionId) {
        return { key, entry };
      }
    }
  }
  return undefined;
}

/**
 * Single runner-agnostic gateway ingest path for provisional live session usage.
 *
 * Guarantees:
 * - Never overwrites or double-counts a session that already has a finalized receipt.
 * - Never writes on every turn: throttles updates to `>= 60s` per session OR `>= $0.05` cost delta.
 * - Never introduces per-runner branches or extra polling loops.
 */
export function recordLiveSessionUsage(
  runId: string,
  usage: LiveSessionUsage,
  options: RecordLiveSessionUsageOptions = {},
): boolean {
  const run = getRun(runId);
  if (!run || isTerminalRunStatus(run.status)) return false;

  // Final end-of-session receipts are always source of truth.
  if (reconcileLiveSessionUsage({ [usage.sessionKey]: usage }, run.sessionUsage).length === 0) {
    if (run.liveSessionUsage?.[usage.sessionKey]) {
      const remaining = { ...run.liveSessionUsage };
      delete remaining[usage.sessionKey];
      updateRun(runId, {
        liveSessionUsage: Object.keys(remaining).length > 0 ? remaining : undefined,
      });
    }
    return false;
  }

  const matched = findMatchingLiveEntry(run.liveSessionUsage, usage);
  const nowMs =
    options.nowMs ??
    (Number.isFinite(Date.parse(usage.observedAt)) ? Date.parse(usage.observedAt) : Date.now());
  const keyForThrottle = throttleKey(runId, usage.sessionKey);
  const previousThrottleKey = matched ? throttleKey(runId, matched.key) : keyForThrottle;
  const lastAcceptedAtMs =
    lastAcceptedBySession.get(keyForThrottle) ?? lastAcceptedBySession.get(previousThrottleKey);

  if (
    !shouldAcceptLiveSessionUsageUpdate(matched?.entry, usage, {
      ...options,
      nowMs,
      lastAcceptedAtMs,
    })
  ) {
    return false;
  }

  const nextLive: Record<string, LiveSessionUsage> = { ...(run.liveSessionUsage ?? {}) };
  if (matched && matched.key !== usage.sessionKey) {
    delete nextLive[matched.key];
    lastAcceptedBySession.delete(previousThrottleKey);
  }
  nextLive[usage.sessionKey] = usage;
  lastAcceptedBySession.set(keyForThrottle, nowMs);
  updateRun(runId, {
    liveSessionUsage: nextLive,
    ...accountUsageForLive(run, usage, matched?.key),
  });
  return true;
}

type LiveUsageContext =
  | Pick<AgentContext, 'id' | 'role' | 'runner' | 'runnerSessionId' | 'model'>
  | null
  | undefined;

/**
 * Adapt a `NativeSessionInfo` + `NativeSessionAnalyticsAccumulator` into the single
 * standardized `LiveSessionUsage` contract and feed it into `recordLiveSessionUsage`.
 */
export function recordNativeAnalyticsLiveUsage(
  runId: string,
  context: LiveUsageContext,
  session: Pick<NativeSessionInfo, 'id' | 'runner' | 'nativeSessionId' | 'model'>,
  analytics: NativeSessionAnalyticsAccumulator | undefined,
  options?: RecordLiveSessionUsageOptions,
): boolean {
  const runner = session.runner || context?.runner;
  if (!runner) return false;
  const live = liveSessionUsageFromAnalytics(analytics, {
    runner,
    runnerSessionId: session.nativeSessionId ?? context?.runnerSessionId ?? null,
    nativeSessionId: session.id,
    role: context?.role,
    contextId: context?.id,
    model: session.model ?? context?.model ?? null,
    ...(options?.nowMs !== undefined ? { observedAt: new Date(options.nowMs).toISOString() } : {}),
  });
  if (!live) return false;
  return recordLiveSessionUsage(runId, live, options);
}

/**
 * Reuse the existing `readNativeWorkerSnapshot` response to ingest live session usage
 * across every native runner (`pi`, `claude`, `codex`, `cursor`, and ACP runners).
 */
export function recordNativeSnapshotLiveUsage(
  runId: string,
  context: LiveUsageContext,
  snapshot: {
    session: Pick<NativeSessionInfo, 'id' | 'runner' | 'nativeSessionId' | 'model'>;
    analytics?: NativeSessionReadResult['analytics'];
  },
  options?: RecordLiveSessionUsageOptions,
): boolean {
  return recordNativeAnalyticsLiveUsage(
    runId,
    context,
    snapshot.session,
    snapshot.analytics,
    options,
  );
}

/** Observe a live native worker conversation update and ingest throttled provisional usage. */
export function observeNativeWorkerConversationLiveUsage(
  worker: { runId: string; contextId: string } | undefined,
  session: Pick<NativeSessionInfo, 'id' | 'runner' | 'nativeSessionId' | 'model'>,
  analytics: NativeSessionAnalyticsAccumulator | undefined,
  events?: ReadonlyArray<{ type: string }>,
): boolean {
  if (!worker) return false;
  if (events && !events.some((e) => e.type === 'turn.usage' || e.type === 'turn.completed')) {
    return false;
  }
  const run = getRun(worker.runId);
  const context = run?.agentContexts?.find((item) => item.id === worker.contextId);
  return recordNativeAnalyticsLiveUsage(worker.runId, context, session, analytics);
}

/**
 * Reuse an existing tmux runner observability reading (`ObservabilityReading.liveUsage`)
 * and feed it into the single standardized `recordLiveSessionUsage` path.
 */
export function recordObservabilityLiveUsage(
  runId: string,
  context: LiveUsageContext,
  reading: Pick<ObservabilityReading<unknown>, 'liveUsage'> | null | undefined,
  options?: RecordLiveSessionUsageOptions,
): boolean {
  const raw = reading?.liveUsage;
  if (!raw) return false;
  const enriched: LiveSessionUsage = {
    ...raw,
    ...(context?.role && !raw.role ? { role: context.role } : {}),
    ...(context?.id && !raw.contextId ? { contextId: context.id } : {}),
    ...(context?.runnerSessionId && !raw.runnerSessionId
      ? { runnerSessionId: context.runnerSessionId }
      : {}),
    ...(context?.model && !raw.model ? { model: context.model } : {}),
  };
  return recordLiveSessionUsage(runId, enriched, options);
}
