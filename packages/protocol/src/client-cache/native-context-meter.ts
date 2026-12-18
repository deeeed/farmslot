import type {
  NativeContextCompactionRecord,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeTurnUsage,
} from '../rpc/native-session.js';

export type NativeContextFillTone = 'ok' | 'warn' | 'critical';

export interface NativeContextFillBreakdown {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

export interface NativeContextFillMetrics {
  /** Current tokens occupying the context window. */
  usedTokens: number;
  /** Maximum context window capacity in tokens. */
  contextWindowTokens: number;
  /** Fill percentage clamped to 0..100. */
  fillPercent: number;
  /** Severity tone: 'ok' (<70%), 'warn' (70..84%), 'critical' (>=85%). */
  tone: NativeContextFillTone;
  /** Whether the window size came from runner-reported `usage.context` or a model lookup. */
  source: 'reported' | 'estimated';
  /** Compact header pill label, e.g. "42%". */
  compactLabel: string;
  /** Detailed breakdown label, e.g. "84k / 200k · 42%". */
  detailLabel: string;
  /** ISO timestamp of the event or compaction record this reading came from. */
  observedAt?: string;
  /** Optional latest token/cost breakdown from the usage record. */
  breakdown?: NativeContextFillBreakdown;
  /** Session journal size from host metadata, for the growth warning. */
  journalBytes?: number;
  /** Lifetime completed turns of the session. */
  turnCount?: number;
  /** Cumulative provisional session cost in USD, when priced. */
  costUsd?: number;
}

const CONTEXT_WARN_PERCENT = 70;
const CONTEXT_CRITICAL_PERCENT = 85;

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function trimTrailingZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

/** Format a token count compactly (e.g. `840`, `13.7k`, `84k`, `200k`, `1M`, `1.2M`). */
export function formatContextTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 1_000_000) {
    return `${trimTrailingZero((count / 1_000_000).toFixed(1))}M`;
  }
  if (count >= 10_000) {
    return `${Math.round(count / 1_000)}k`;
  }
  if (count >= 1_000) {
    return `${trimTrailingZero((count / 1_000).toFixed(1))}k`;
  }
  return String(Math.round(count));
}

/** Map a clamped 0..100 fill percentage to its visual severity tone. */
export function computeContextFillTone(fillPercent: number): NativeContextFillTone {
  if (fillPercent >= CONTEXT_CRITICAL_PERCENT) return 'critical';
  if (fillPercent >= CONTEXT_WARN_PERCENT) return 'warn';
  return 'ok';
}

/**
 * Known model context window lookup used ONLY when a confirmed occupancy reading (such as
 * `contextCompactions[].evidence.postTokens`) provides used tokens without an explicit window
 * size. Returns `undefined` for unrecognized models so the UI never fabricates a window size.
 */
export function resolveModelContextWindow(
  model: string | undefined,
  runner?: string,
): number | undefined {
  const raw = model?.trim().toLowerCase();
  if (!raw) return undefined;

  // Strip provider/routing prefixes like "litellm/", "localsparks/", "anthropic/", "openai/".
  const slashIndex = raw.lastIndexOf('/');
  const normalized = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
  if (!normalized) return undefined;

  // Explicit 1M context variants (e.g. "claude-sonnet-4-5[1m]", "opus-1m").
  if (/(\[1m\]|[-_:]1m\b|\b1000k\b)/.test(normalized)) {
    return 1_000_000;
  }

  // Local Spark cluster & frontier 1M models.
  if (
    normalized.startsWith('deepseek-v4') ||
    normalized.startsWith('glm-5') ||
    normalized.startsWith('gemini-2.5') ||
    normalized.startsWith('gemini-3') ||
    normalized.startsWith('gemini-2.0')
  ) {
    return 1_000_000;
  }

  // Claude family (including short aliases used by Claude Code / Cursor).
  if (
    normalized.includes('claude') ||
    normalized === 'sonnet' ||
    normalized === 'opus' ||
    normalized === 'haiku' ||
    normalized === 'fable' ||
    /^(sonnet|opus|haiku|fable)[-_]/.test(normalized)
  ) {
    return 200_000;
  }

  // OpenAI Codex / GPT-5 / GPT-6 family (matches gateway codex-astra 272k context).
  if (
    normalized.startsWith('gpt-6') ||
    normalized.startsWith('gpt-5') ||
    normalized.includes('codex')
  ) {
    return 272_000;
  }

  // OpenAI reasoning & GPT-4o models.
  if (/^o[134]([-_.]|$)/.test(normalized)) {
    return 200_000;
  }
  if (normalized.startsWith('gpt-4.1')) {
    return 1_000_000;
  }
  if (normalized.startsWith('gpt-4o') || normalized.startsWith('gpt-4-turbo')) {
    return 128_000;
  }

  // xAI Grok 4.x (including Cursor Grok variants).
  if (normalized.includes('grok-4') || normalized.includes('grok-3')) {
    return 256_000;
  }

  // Cursor Composer family.
  if (normalized.startsWith('composer-')) {
    return 200_000;
  }

  // DeepSeek V3 / R1.
  if (
    normalized.startsWith('deepseek-v3') ||
    normalized.startsWith('deepseek-r1') ||
    normalized.startsWith('deepseek-chat') ||
    normalized.startsWith('deepseek-reasoner')
  ) {
    return 128_000;
  }

  // Kimi K2.
  if (normalized.startsWith('kimi-k2') || normalized === 'kimi') {
    return 256_000;
  }

  // Qwen3 family.
  if (normalized.startsWith('qwen3.6') || normalized.startsWith('qwen-3.6')) {
    return 262_144;
  }
  if (normalized.startsWith('qwen3') || normalized.startsWith('qwen-3')) {
    return 131_072;
  }

  // Antigravity default Gemini window when model alias is generic.
  if (runner?.trim().toLowerCase() === 'antigravity' && normalized.includes('gemini')) {
    return 1_000_000;
  }

  return undefined;
}

function extractBreakdown(
  usage: NativeTurnUsage | undefined,
): NativeContextFillBreakdown | undefined {
  if (!usage) return undefined;
  const inputTokens = finiteNonNegative(usage.inputTokens ?? usage.tokens?.inputTokens);
  const outputTokens = finiteNonNegative(usage.outputTokens ?? usage.tokens?.outputTokens);
  const cacheReadTokens = finiteNonNegative(
    usage.cacheReadTokens ?? usage.tokens?.cachedReadTokens,
  );
  const reasoningTokens = finiteNonNegative(usage.reasoningTokens ?? usage.tokens?.thoughtTokens);
  const costUsd = finiteNonNegative(
    usage.costUsd ?? (usage.cost?.currency === 'USD' ? usage.cost.amount : undefined),
  );
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    reasoningTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** Build normalized context fill metrics from a real occupancy count and window capacity. */
export function buildContextFillMetrics(input: {
  usedTokens: number;
  contextWindowTokens: number;
  source: 'reported' | 'estimated';
  observedAt?: string;
  breakdown?: NativeContextFillBreakdown;
}): NativeContextFillMetrics | null {
  const used = finiteNonNegative(input.usedTokens);
  const windowSize = finitePositive(input.contextWindowTokens);
  if (used === undefined || windowSize === undefined) return null;
  const usedTokens = Math.round(used);
  const contextWindowTokens = Math.round(windowSize);
  const rawPercent = (usedTokens / contextWindowTokens) * 100;
  const fillPercent = Math.max(0, Math.min(100, Math.round(rawPercent)));
  const tone = computeContextFillTone(fillPercent);
  const compactLabel = `${fillPercent}%`;
  const detailLabel = `${formatContextTokens(usedTokens)} / ${formatContextTokens(contextWindowTokens)} · ${fillPercent}%`;
  return {
    usedTokens,
    contextWindowTokens,
    fillPercent,
    tone,
    source: input.source,
    compactLabel,
    detailLabel,
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
    ...(input.breakdown ? { breakdown: input.breakdown } : {}),
  };
}

/** Format the secondary token/cost split line shown inside the context meter popover/sheet. */
export function formatContextBreakdownLine(
  breakdown: NativeContextFillBreakdown | undefined,
): string | undefined {
  if (!breakdown) return undefined;
  const parts: string[] = [];
  if (breakdown.inputTokens !== undefined) {
    parts.push(`In ${formatContextTokens(breakdown.inputTokens)}`);
  }
  if (breakdown.cacheReadTokens !== undefined && breakdown.cacheReadTokens > 0) {
    parts.push(`Cached ${formatContextTokens(breakdown.cacheReadTokens)}`);
  }
  if (breakdown.outputTokens !== undefined) {
    parts.push(`Out ${formatContextTokens(breakdown.outputTokens)}`);
  }
  if (breakdown.reasoningTokens !== undefined && breakdown.reasoningTokens > 0) {
    parts.push(`Thought ${formatContextTokens(breakdown.reasoningTokens)}`);
  }
  if (breakdown.costUsd !== undefined && breakdown.costUsd > 0) {
    parts.push(
      `$${breakdown.costUsd < 0.01 ? breakdown.costUsd.toFixed(4) : breakdown.costUsd.toFixed(2)}`,
    );
  }
  return parts.length ? parts.join(' · ') : undefined;
}

const latestCompactionCache = new WeakMap<
  readonly NativeContextCompactionRecord[],
  { postTokens: number; completedAt: string } | null
>();

function latestConfirmedCompaction(
  records: readonly NativeContextCompactionRecord[] | undefined,
): { postTokens: number; completedAt: string } | undefined {
  if (!records?.length) return undefined;
  if (latestCompactionCache.has(records)) {
    return latestCompactionCache.get(records) ?? undefined;
  }
  let latest: { postTokens: number; completedAt: string } | undefined;
  for (const record of records) {
    if (record.status !== 'confirmed' || !record.evidence) continue;
    const postTokens = finiteNonNegative(record.evidence.postTokens);
    if (postTokens === undefined || !record.evidence.completedAt) continue;
    if (!latest || record.evidence.completedAt > latest.completedAt) {
      latest = { postTokens, completedAt: record.evidence.completedAt };
    }
  }
  latestCompactionCache.set(records, latest ?? null);
  return latest;
}

/**
 * Derive live context-window fill metrics for a native session strictly from true occupancy
 * readings: runner-reported `usage.context` (`used` / `size`) and confirmed compaction evidence
 * (`contextCompactions[].evidence.postTokens`). Per-turn cumulative token totals (`usage.tokens`
 * or summed `inputTokens` across multi-step tool turns) are intentionally NOT treated as context
 * window occupancy so tool-heavy turns never trigger false fill warnings.
 *
 * Pass `retained` (one bounded last-known reading for the same session) so the meter stays
 * visible if older usage events age out of the 400-row transcript projection.
 */
export function resolveNativeSessionContextFill(
  session: ContextFillSession | undefined,
  events: readonly NativeSessionEvent[],
  retained?: NativeContextFillMetrics | null,
): NativeContextFillMetrics | null {
  if (!session) return null;
  const metrics = resolveContextOccupancy(session, events, retained);
  return metrics && withSessionGrowth(metrics, session);
}

type ContextFillSession = Pick<
  NativeSessionInfo,
  | 'runner'
  | 'model'
  | 'observedModel'
  | 'contextCompactions'
  | 'journalBytes'
  | 'turnCount'
  | 'liveUsage'
>;

/** Attach session growth readings; an unchanged reading keeps the metrics identity. */
function withSessionGrowth(
  metrics: NativeContextFillMetrics,
  session: ContextFillSession,
): NativeContextFillMetrics {
  const journalBytes = finiteNonNegative(session.journalBytes);
  const turnCount = finiteNonNegative(session.turnCount);
  const costUsd = finiteNonNegative(session.liveUsage?.costUsd);
  if (
    metrics.journalBytes === journalBytes &&
    metrics.turnCount === turnCount &&
    metrics.costUsd === costUsd
  )
    return metrics;
  const { journalBytes: _j, turnCount: _t, costUsd: _c, ...base } = metrics;
  return {
    ...base,
    ...(journalBytes !== undefined ? { journalBytes } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function resolveContextOccupancy(
  session: ContextFillSession,
  events: readonly NativeSessionEvent[],
  retained?: NativeContextFillMetrics | null,
): NativeContextFillMetrics | null {
  const compaction = latestConfirmedCompaction(session.contextCompactions);

  let reportedEvent: {
    used: number;
    size: number;
    at: string;
    usage: NativeTurnUsage;
  } | null = null;

  // Walk newest-first so live `turn.usage` and latest `turn.completed` readings take precedence.
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    const usage = event?.usage;
    if (!usage?.context) continue;
    const used = finiteNonNegative(usage.context.used);
    const size = finitePositive(usage.context.size);
    if (used !== undefined && size !== undefined) {
      reportedEvent = { used, size, at: event.at, usage };
      break;
    }
  }

  if (reportedEvent) {
    const compactedAfterEvent = Boolean(compaction && compaction.completedAt > reportedEvent.at);
    return buildContextFillMetrics({
      usedTokens: compactedAfterEvent ? compaction!.postTokens : reportedEvent.used,
      contextWindowTokens: reportedEvent.size,
      source: 'reported',
      observedAt: compactedAfterEvent ? compaction!.completedAt : reportedEvent.at,
      breakdown: compactedAfterEvent ? undefined : extractBreakdown(reportedEvent.usage),
    });
  }

  if (retained) {
    if (compaction && (!retained.observedAt || compaction.completedAt > retained.observedAt)) {
      return buildContextFillMetrics({
        usedTokens: compaction.postTokens,
        contextWindowTokens: retained.contextWindowTokens,
        source: retained.source,
        observedAt: compaction.completedAt,
      });
    }
    return retained;
  }

  if (compaction) {
    const modelWindow = resolveModelContextWindow(
      session.observedModel ?? session.model,
      session.runner,
    );
    if (modelWindow !== undefined) {
      return buildContextFillMetrics({
        usedTokens: compaction.postTokens,
        contextWindowTokens: modelWindow,
        source: 'estimated',
        observedAt: compaction.completedAt,
      });
    }
  }

  return null;
}
