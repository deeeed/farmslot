import type { LiveTelemetrySnapshot } from './telemetry.js';

export type LiveSessionUsageCostSource = 'reported' | 'estimated' | 'local-free' | 'unavailable';

/**
 * Standardized runner-agnostic provisional session usage payload matching
 * `@farmslot/protocol`'s `LiveSessionUsage` contract without adding a runtime dependency.
 */
export interface LiveSessionUsageSnapshot {
  sessionKey: string;
  runner: string;
  runnerSessionId?: string | null;
  role?: string;
  contextId?: string;
  model?: string | null;
  final: false;
  available: boolean;
  unavailableReason?: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  turns: number | null;
  costUsd: number | null;
  costSource: LiveSessionUsageCostSource;
  observedAt: string;
}

export interface LiveSessionUsageMeta {
  runner?: string;
  runnerSessionId?: string | null;
  role?: string;
  contextId?: string;
  sessionKey?: string;
  observedAt?: string;
  /** Override local/free provider detection (e.g. self-hosted local inference). */
  localFree?: boolean;
}

const LOCAL_PROVIDER_PREFIXES = new Set(['ollama', 'lmstudio', 'omlx', 'local']);

function isLocalProvider(
  provider: string | null | undefined,
  modelId: string | null | undefined,
): boolean {
  const fromModel =
    modelId && modelId.includes('/') ? modelId.slice(0, modelId.indexOf('/')) : undefined;
  const candidate = (provider ?? fromModel)?.trim().toLowerCase();
  if (!candidate) return false;
  return LOCAL_PROVIDER_PREFIXES.has(candidate) || candidate.startsWith('local');
}

/**
 * Adapt a Pi `LiveTelemetrySnapshot` into the standardized runner-agnostic `LiveSessionUsage`
 * contract (`final: false`). Reports `available: false` when turns ran without usage telemetry
 * and `costUsd: null` when tokens were observed for an unpriced remote model.
 */
export function toLiveSessionUsage(
  snapshot: LiveTelemetrySnapshot,
  meta: LiveSessionUsageMeta = {},
): LiveSessionUsageSnapshot | null {
  const runner = meta.runner?.trim() || 'pi';
  const runnerSessionId = meta.runnerSessionId ?? null;
  const sessionKey =
    meta.sessionKey ??
    (runnerSessionId
      ? JSON.stringify([runner, runnerSessionId])
      : meta.contextId
        ? JSON.stringify([runner, 'context', meta.contextId])
        : JSON.stringify([runner]));

  const { input, output, cacheRead, cacheWrite, costUsd, quotedCostUsd } = snapshot.sessionUsage;
  const totalTokens = input + output + cacheRead + cacheWrite;
  const hasUsage = totalTokens > 0 || costUsd > 0;
  const observedAt = meta.observedAt ?? new Date().toISOString();
  const model = snapshot.modelId ?? null;

  if (!hasUsage) {
    if (snapshot.turnCount <= 0) return null;
    return {
      sessionKey,
      runner,
      runnerSessionId,
      ...(meta.role ? { role: meta.role } : {}),
      ...(meta.contextId ? { contextId: meta.contextId } : {}),
      model,
      final: false,
      available: false,
      unavailableReason: 'Runner did not report usage for completed turns',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      turns: snapshot.turnCount,
      costUsd: null,
      costSource: 'unavailable',
      observedAt,
    };
  }

  const localFree = meta.localFree ?? isLocalProvider(snapshot.provider, snapshot.modelId);
  const resolvedCostUsd = costUsd > 0 ? Number(costUsd.toFixed(10)) : localFree ? 0 : null;
  // Pi quotes LiteLLM turns from the rates written in its models.json, which can lag what LiteLLM
  // charges; the settled session is priced from LiteLLM's own rates.
  const quoted = snapshot.provider?.trim().toLowerCase() === 'litellm' && quotedCostUsd > 0;
  const costSource: LiveSessionUsageCostSource =
    costUsd > 0 ? (quoted ? 'estimated' : 'reported') : localFree ? 'local-free' : 'unavailable';

  return {
    sessionKey,
    runner,
    runnerSessionId,
    ...(meta.role ? { role: meta.role } : {}),
    ...(meta.contextId ? { contextId: meta.contextId } : {}),
    model,
    final: false,
    available: true,
    ...(resolvedCostUsd === null
      ? { unavailableReason: 'Model has no reported cost for live tokens' }
      : {}),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: null,
    totalTokens,
    turns: snapshot.turnCount > 0 ? snapshot.turnCount : 1,
    costUsd: resolvedCostUsd,
    costSource,
    observedAt,
  };
}
