import type {
  LiveSessionUsage,
  LiveSessionUsageCostSource,
  RunnerSessionUsage,
} from '../contracts/runs/session-usage.js';
import { deriveNativeSessionAnalytics } from '../native-session-models/session-analytics-derive.js';
import type { NativeSessionAnalyticsAccumulator } from '../rpc/native-session.js';

/** Default minimum interval between persisted provisional live-usage updates per session. */
export const LIVE_SESSION_USAGE_THROTTLE_MS = 60_000;

/** Cost change threshold (USD) that bypasses the time throttle so meaningful spend surfaces fast. */
export const LIVE_SESSION_USAGE_COST_DELTA_USD = 0.05;

const UNMEASURED_PLACEHOLDER_ERRORS = new Set([
  'Session usage has not been measured',
  'Native conversation has not been returned',
]);

const VALID_COST_SOURCES = new Set<LiveSessionUsageCostSource>([
  'reported',
  'estimated',
  'local-free',
  'unavailable',
]);

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface LiveSessionIdentity {
  runner: string;
  runnerSessionId?: string | null;
  nativeSessionId?: string | null;
  contextId?: string;
}

/** Canonical key identifying one active session inside `Run.liveSessionUsage`. */
export function liveSessionUsageKey(identity: LiveSessionIdentity): string | null {
  const runner = nonEmptyString(identity.runner);
  if (!runner) return null;
  const runnerSessionId = nonEmptyString(identity.runnerSessionId);
  if (runnerSessionId) return JSON.stringify([runner, runnerSessionId]);
  const nativeSessionId = nonEmptyString(identity.nativeSessionId);
  if (nativeSessionId) return JSON.stringify([runner, 'native', nativeSessionId]);
  const contextId = nonEmptyString(identity.contextId);
  if (contextId) return JSON.stringify([runner, 'context', contextId]);
  return null;
}

export interface CreateLiveSessionUsageInput extends LiveSessionIdentity {
  sessionKey?: string;
  role?: string;
  model?: string | null;
  available?: boolean;
  unavailableReason?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  turns?: number | null;
  costUsd?: number | null;
  costSource?: LiveSessionUsageCostSource;
  observedAt?: string;
}

/** Construct a normalized, runner-agnostic `LiveSessionUsage` record (`final: false`). */
export function createLiveSessionUsage(input: CreateLiveSessionUsageInput): LiveSessionUsage {
  const sessionKey =
    input.sessionKey ?? liveSessionUsageKey(input) ?? JSON.stringify([input.runner]);
  const available = input.available !== false;
  const rawCost = available ? finiteNonNegative(input.costUsd) : undefined;
  const costUsd = rawCost !== undefined ? Number(rawCost.toFixed(10)) : null;
  const costSource: LiveSessionUsageCostSource = !available
    ? 'unavailable'
    : (input.costSource ?? (costUsd !== null ? 'reported' : 'unavailable'));

  return {
    sessionKey,
    runner: input.runner,
    ...(input.runnerSessionId !== undefined ? { runnerSessionId: input.runnerSessionId } : {}),
    ...(input.nativeSessionId !== undefined ? { nativeSessionId: input.nativeSessionId } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.contextId ? { contextId: input.contextId } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    final: false,
    available,
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
    ...(available
      ? {
          inputTokens: finiteNonNegative(input.inputTokens) ?? null,
          outputTokens: finiteNonNegative(input.outputTokens) ?? null,
          cacheReadTokens: finiteNonNegative(input.cacheReadTokens) ?? null,
          cacheWriteTokens: finiteNonNegative(input.cacheWriteTokens) ?? null,
          reasoningTokens: finiteNonNegative(input.reasoningTokens) ?? null,
          totalTokens: finiteNonNegative(input.totalTokens) ?? null,
          turns: finiteNonNegative(input.turns) ?? null,
        }
      : {
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          turns: finiteNonNegative(input.turns) ?? null,
        }),
    costUsd,
    costSource,
    observedAt: input.observedAt ?? new Date().toISOString(),
  };
}

/** Explicit `available: false` live-usage record for runners/modes without live usage totals. */
export function createUnavailableLiveSessionUsage(
  input: LiveSessionIdentity & {
    sessionKey?: string;
    role?: string;
    model?: string | null;
    turns?: number | null;
    reason?: string;
    observedAt?: string;
  },
): LiveSessionUsage {
  return createLiveSessionUsage({
    ...input,
    available: false,
    costUsd: null,
    costSource: 'unavailable',
    unavailableReason: input.reason ?? 'Runner does not report live usage for this session',
  });
}

export interface LiveSessionUsageAnalyticsMeta extends LiveSessionIdentity {
  role?: string;
  model?: string | null;
  observedAt?: string;
  /** Explicit unavailability reason if this runner/mode is known not to emit live usage. */
  unavailableReason?: string;
}

function buildAvailableLiveUsage(
  derived: ReturnType<typeof deriveNativeSessionAnalytics>,
  meta: LiveSessionUsageAnalyticsMeta,
  sessionKey: string,
  effectiveModel: string | null,
  lastUsageAt: string | undefined,
): LiveSessionUsage {
  const unpriced = derived.costUsd === undefined && derived.costSource === 'unavailable';
  return createLiveSessionUsage({
    ...meta,
    sessionKey,
    model: effectiveModel,
    available: true,
    inputTokens: derived.inputTokens,
    outputTokens: derived.outputTokens,
    cacheReadTokens: derived.cacheReadTokens,
    cacheWriteTokens: derived.cacheWriteTokens,
    reasoningTokens: derived.reasoningTokens,
    totalTokens: derived.totalTokens,
    turns: derived.turnsWithUsage,
    costUsd: derived.costUsd ?? null,
    costSource: derived.costSource,
    ...(unpriced ? { unavailableReason: 'Model has no reported or listed reference price' } : {}),
    observedAt: meta.observedAt ?? lastUsageAt ?? new Date().toISOString(),
  });
}

/**
 * Adapt the standardized `NativeSessionAnalyticsAccumulator` into `LiveSessionUsage`.
 * Shared across every native runner (`pi`, `claude`, `codex`, `cursor`, and ACP runners).
 */
export function liveSessionUsageFromAnalytics(
  accumulator: NativeSessionAnalyticsAccumulator | undefined,
  meta: LiveSessionUsageAnalyticsMeta,
): LiveSessionUsage | null {
  const sessionKey = liveSessionUsageKey(meta);
  if (!sessionKey) return null;
  if (!accumulator) {
    return meta.unavailableReason
      ? createUnavailableLiveSessionUsage({ ...meta, sessionKey, reason: meta.unavailableReason })
      : null;
  }

  const effectiveModel = meta.model ?? accumulator.activeModel ?? null;
  const derived = deriveNativeSessionAnalytics({
    session: {
      id: meta.nativeSessionId ?? accumulator.sessionId ?? meta.runnerSessionId ?? sessionKey,
      runner: meta.runner,
      ...(effectiveModel ? { model: effectiveModel } : {}),
    },
    events: [],
    cumulative: accumulator,
  });

  if (
    derived.turnsWithUsage > 0 ||
    derived.totalTokens > 0 ||
    derived.costUsd !== undefined ||
    derived.costSource === 'local-free'
  ) {
    return buildAvailableLiveUsage(
      derived,
      meta,
      sessionKey,
      effectiveModel,
      accumulator.lastUsageAt,
    );
  }

  if (meta.unavailableReason || derived.totalTurns > 0 || derived.totalAssistantMessages > 0) {
    return createUnavailableLiveSessionUsage({
      ...meta,
      sessionKey,
      model: effectiveModel,
      turns: derived.totalTurns || derived.totalAssistantMessages || null,
      reason: meta.unavailableReason ?? 'Runner does not report live usage for this session',
      observedAt: meta.observedAt ?? new Date().toISOString(),
    });
  }

  return null;
}

/** Validate an untrusted JSON object (e.g. from an observability snapshot) as `LiveSessionUsage`. */
export function parseLiveSessionUsage(value: unknown): LiveSessionUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const runner = nonEmptyString(record.runner);
  const sessionKey = nonEmptyString(record.sessionKey);
  if (!runner || !sessionKey || record.final !== false || typeof record.available !== 'boolean') {
    return null;
  }
  const observedAt = nonEmptyString(record.observedAt);
  if (!observedAt || !Number.isFinite(Date.parse(observedAt))) return null;
  const costSource =
    typeof record.costSource === 'string' &&
    VALID_COST_SOURCES.has(record.costSource as LiveSessionUsageCostSource)
      ? (record.costSource as LiveSessionUsageCostSource)
      : undefined;
  return createLiveSessionUsage({
    sessionKey,
    runner,
    runnerSessionId:
      record.runnerSessionId === null ? null : nonEmptyString(record.runnerSessionId),
    nativeSessionId:
      record.nativeSessionId === null ? null : nonEmptyString(record.nativeSessionId),
    role: nonEmptyString(record.role),
    contextId: nonEmptyString(record.contextId),
    model: record.model === null ? null : nonEmptyString(record.model),
    available: record.available,
    unavailableReason: nonEmptyString(record.unavailableReason),
    inputTokens: finiteNonNegative(record.inputTokens) ?? null,
    outputTokens: finiteNonNegative(record.outputTokens) ?? null,
    cacheReadTokens: finiteNonNegative(record.cacheReadTokens) ?? null,
    cacheWriteTokens: finiteNonNegative(record.cacheWriteTokens) ?? null,
    reasoningTokens: finiteNonNegative(record.reasoningTokens) ?? null,
    totalTokens: finiteNonNegative(record.totalTokens) ?? null,
    turns: finiteNonNegative(record.turns) ?? null,
    costUsd: record.costUsd === null ? null : (finiteNonNegative(record.costUsd) ?? null),
    costSource,
    observedAt,
  });
}

function liveUsagePayloadChanged(previous: LiveSessionUsage, next: LiveSessionUsage): boolean {
  return (
    previous.available !== next.available ||
    previous.costUsd !== next.costUsd ||
    previous.costSource !== next.costSource ||
    previous.totalTokens !== next.totalTokens ||
    previous.inputTokens !== next.inputTokens ||
    previous.outputTokens !== next.outputTokens ||
    previous.cacheReadTokens !== next.cacheReadTokens ||
    previous.cacheWriteTokens !== next.cacheWriteTokens ||
    previous.turns !== next.turns ||
    previous.model !== next.model ||
    previous.runnerSessionId !== next.runnerSessionId ||
    previous.unavailableReason !== next.unavailableReason
  );
}

export interface LiveUsageThrottleOptions {
  /** Override current timestamp in ms (defaults to `Date.parse(next.observedAt)` or `Date.now()`). */
  nowMs?: number;
  /** Last accepted ingest time in ms (defaults to `Date.parse(previous.observedAt)`). */
  lastAcceptedAtMs?: number;
  /** Minimum interval between updates when cost delta is below `minCostDeltaUsd`. */
  minIntervalMs?: number;
  /** Minimum USD cost delta that bypasses the time throttle. */
  minCostDeltaUsd?: number;
}

/**
 * Throttle predicate for provisional live usage writes.
 * Accepts on first observation, availability/pricing transition, cost delta >= `$0.05`,
 * or >= `60s` elapsed with changed counters. Drops redundant per-turn churn.
 */
export function shouldAcceptLiveSessionUsageUpdate(
  previous: LiveSessionUsage | undefined,
  next: LiveSessionUsage,
  options: LiveUsageThrottleOptions = {},
): boolean {
  if (!previous) return true;
  if (!liveUsagePayloadChanged(previous, next)) return false;
  if (previous.available !== next.available || previous.costSource !== next.costSource) return true;

  const minCostDeltaUsd = options.minCostDeltaUsd ?? LIVE_SESSION_USAGE_COST_DELTA_USD;
  if (next.costUsd !== null) {
    if (previous.costUsd === null) return true;
    if (Math.abs(next.costUsd - previous.costUsd) + 1e-12 >= minCostDeltaUsd) return true;
  }

  const minIntervalMs = options.minIntervalMs ?? LIVE_SESSION_USAGE_THROTTLE_MS;
  const prevMs =
    options.lastAcceptedAtMs ??
    (Number.isFinite(Date.parse(previous.observedAt)) ? Date.parse(previous.observedAt) : 0);
  const nextMs =
    options.nowMs ??
    (Number.isFinite(Date.parse(next.observedAt)) ? Date.parse(next.observedAt) : Date.now());
  return nextMs - prevMs >= minIntervalMs;
}

/**
 * True when a `RunnerSessionUsage` row represents a settled end-of-session receipt
 * rather than an active-session unmeasured placeholder created during context registration.
 */
export function isSessionReceiptFinalized(receipt: RunnerSessionUsage | undefined): boolean {
  if (!receipt) return false;
  if (receipt.source !== 'unavailable' && !receipt.error) return true;
  if (receipt.completedAt && receipt.error && !UNMEASURED_PLACEHOLDER_ERRORS.has(receipt.error)) {
    return true;
  }
  return false;
}

/** True when a provisional live entry refers to the same underlying session as a receipt. */
export function liveSessionMatchesReceipt(
  live: LiveSessionUsage,
  receipt: RunnerSessionUsage,
): boolean {
  if (receipt.runner && live.runner !== receipt.runner) return false;
  if (live.runnerSessionId && receipt.runnerSessionId) {
    return live.runnerSessionId === receipt.runnerSessionId;
  }
  if (live.nativeSessionId && receipt.nativeSession?.sessionId) {
    return live.nativeSessionId === receipt.nativeSession.sessionId;
  }
  const receiptKey = liveSessionUsageKey({
    runner: receipt.runner ?? '',
    runnerSessionId: receipt.runnerSessionId,
    nativeSessionId: receipt.nativeSession?.sessionId,
  });
  if (receiptKey && live.sessionKey === receiptKey) return true;
  if (
    !live.runnerSessionId &&
    !live.nativeSessionId &&
    live.contextId &&
    receipt.contextIds?.includes(live.contextId)
  ) {
    return true;
  }
  return false;
}

/**
 * Return active (unfinalized) provisional live sessions after excluding any session
 * whose final end-of-session receipt is already recorded. Guarantees zero double-count.
 */
export function reconcileLiveSessionUsage(
  liveSessionUsage: Readonly<Record<string, LiveSessionUsage>> | undefined,
  sessionUsage: readonly RunnerSessionUsage[] | undefined,
): LiveSessionUsage[] {
  if (!liveSessionUsage) return [];
  const finalized = (sessionUsage ?? []).filter(isSessionReceiptFinalized);
  const active: LiveSessionUsage[] = [];
  for (const entry of Object.values(liveSessionUsage)) {
    if (!entry || entry.final !== false) continue;
    if (finalized.some((receipt) => liveSessionMatchesReceipt(entry, receipt))) continue;
    active.push(entry);
  }
  return active;
}

/**
 * Return an updated `liveSessionUsage` map with entries superseded by `receipt` removed
 * (or `undefined` when no active live entries remain).
 */
export function removeFinalizedLiveSessionUsage(
  liveSessionUsage: Readonly<Record<string, LiveSessionUsage>> | undefined,
  receipt: RunnerSessionUsage,
): Record<string, LiveSessionUsage> | undefined {
  if (!liveSessionUsage || !isSessionReceiptFinalized(receipt))
    return liveSessionUsage ? { ...liveSessionUsage } : undefined;
  const remaining: Record<string, LiveSessionUsage> = {};
  let changed = false;
  for (const [key, entry] of Object.entries(liveSessionUsage)) {
    if (liveSessionMatchesReceipt(entry, receipt)) {
      changed = true;
      continue;
    }
    remaining[key] = entry;
  }
  if (!changed) return { ...liveSessionUsage };
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

export interface RunLiveCostSummary {
  liveCostUsd: number | null;
  liveSessionCount: number;
  pricedLiveCount: number;
  unpricedLiveCount: number;
  unavailableLiveCount: number;
  hasLiveUsage: boolean;
  unavailableReasons: string[];
}

/** Aggregate active provisional live sessions into runner-agnostic totals. */
export function summarizeRunLiveCost(entries: readonly LiveSessionUsage[]): RunLiveCostSummary {
  let subtotal: number | null = null;
  let pricedLiveCount = 0;
  let unpricedLiveCount = 0;
  let unavailableLiveCount = 0;
  const reasons = new Set<string>();

  for (const entry of entries) {
    if (!entry.available) {
      unavailableLiveCount += 1;
      if (entry.unavailableReason) reasons.add(entry.unavailableReason);
      continue;
    }
    if (typeof entry.costUsd === 'number' && Number.isFinite(entry.costUsd) && entry.costUsd >= 0) {
      subtotal = Number(((subtotal ?? 0) + entry.costUsd).toFixed(10));
      pricedLiveCount += 1;
    } else {
      unpricedLiveCount += 1;
      if (entry.unavailableReason) reasons.add(entry.unavailableReason);
    }
  }

  return {
    liveCostUsd: subtotal,
    liveSessionCount: entries.length,
    pricedLiveCount,
    unpricedLiveCount,
    unavailableLiveCount,
    hasLiveUsage: entries.length > 0,
    unavailableReasons: [...reasons],
  };
}
