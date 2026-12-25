import type { NativeTurnUsage, SessionModelUsage } from '@farmslot/protocol';

import type { NativeEventInput } from './types.js';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface MessageTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function parseAnthropicUsage(value: unknown): MessageTokenTotals | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNonNegative(value.input_tokens);
  const output = finiteNonNegative(value.output_tokens);
  const cacheRead = finiteNonNegative(value.cache_read_input_tokens);
  const cacheWrite = finiteNonNegative(value.cache_creation_input_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  };
}

function parseClaudeModelUsage(value: unknown): Record<string, SessionModelUsage> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, SessionModelUsage> = {};
  for (const [modelId, raw] of Object.entries(value)) {
    const trimmed = modelId.trim();
    if (!trimmed || !isRecord(raw)) continue;
    const inputTokens = finiteNonNegative(raw.inputTokens ?? raw.input_tokens) ?? 0;
    const outputTokens = finiteNonNegative(raw.outputTokens ?? raw.output_tokens) ?? 0;
    const cacheRead = finiteNonNegative(raw.cacheReadInputTokens ?? raw.cache_read_input_tokens);
    const cacheCreation = finiteNonNegative(
      raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens,
    );
    const totalTokens = inputTokens + outputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0);
    const costUsd = finiteNonNegative(raw.costUSD ?? raw.costUsd ?? raw.cost_usd);
    if (totalTokens === 0 && costUsd === undefined) continue;
    out[trimmed] = {
      inputTokens,
      outputTokens,
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      totalTokens,
      ...(costUsd !== undefined ? { costUsd, providerReportedCostUsd: costUsd } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** One model's growth since `previous`. If any counter fell, all of them restarted. */
function modelUsageDelta(
  next: SessionModelUsage,
  previous: SessionModelUsage | undefined,
): SessionModelUsage | undefined {
  const restarted =
    previous !== undefined &&
    (next.inputTokens < previous.inputTokens ||
      next.outputTokens < previous.outputTokens ||
      (next.cacheCreation ?? 0) < (previous.cacheCreation ?? 0) ||
      (next.cacheRead ?? 0) < (previous.cacheRead ?? 0) ||
      (next.costUsd ?? 0) < (previous.costUsd ?? 0));
  if (!previous || restarted) return next;
  const costUsd =
    typeof next.costUsd === 'number' ? next.costUsd - (previous.costUsd ?? 0) : undefined;
  const totalTokens = next.totalTokens - previous.totalTokens;
  if (totalTokens === 0 && !costUsd) return undefined;
  return {
    inputTokens: next.inputTokens - previous.inputTokens,
    outputTokens: next.outputTokens - previous.outputTokens,
    ...(next.cacheCreation !== undefined
      ? { cacheCreation: next.cacheCreation - (previous.cacheCreation ?? 0) }
      : {}),
    ...(next.cacheRead !== undefined
      ? { cacheRead: next.cacheRead - (previous.cacheRead ?? 0) }
      : {}),
    totalTokens,
    ...(costUsd !== undefined ? { costUsd, providerReportedCostUsd: costUsd } : {}),
  };
}

/**
 * Cost of a turn whose starting total is unknown: its token share of the cumulative cost. Exact
 * when the process started from zero, since the turn then holds all of the tokens.
 */
function estimateTurnShare(
  cumulativeCostUsd: number | undefined,
  modelUsage: Record<string, SessionModelUsage> | undefined,
  turnTokens: number,
): number {
  const tokens = Object.values(modelUsage ?? {}).reduce((sum, row) => sum + row.totalTokens, 0);
  if (!cumulativeCostUsd || tokens === 0) return 0;
  return cumulativeCostUsd * Math.min(1, turnTokens / tokens);
}

const RESUME_BASELINE_REQUEST_ID = 'farmslot-resume-usage';

/**
 * Tracks per-message Anthropic stream-json usage deltas within a Claude turn so
 * multi-block assistant messages never double-count while still streaming live usage.
 *
 * A `result` frame mixes scopes: `usage` covers the turn, while `total_cost_usd` and
 * `modelUsage` accumulate over the Claude process. A clean exit saves those totals and
 * `--resume` restores the last saved ones, which can be older than the last reported ones
 * after a crash. So a resumed process is asked for its starting totals before its first turn.
 */
export class ClaudeTurnUsageTracker {
  private readonly seenMessages = new Map<string, MessageTokenTotals>();
  private fallbackSequence = 0;
  private lastRequest?: { messageId: string; model: string; used: number };
  /** Process-lifetime totals, kept across turns. Cost stays undefined until it is known. */
  private cumulativeCostUsd: number | undefined;
  private cumulativeModelUsage: Record<string, SessionModelUsage> | undefined;

  constructor(resumed = false) {
    if (resumed) return;
    this.cumulativeCostUsd = 0;
    this.cumulativeModelUsage = {};
  }

  /** Asks a resumed process for its restored totals. Claude answers before it runs a prompt. */
  static readonly resumeBaselineRequest = {
    type: 'control_request',
    request_id: RESUME_BASELINE_REQUEST_ID,
    request: { subtype: 'get_usage', skip_behaviors: true },
  } as const;

  /** Adopt the restored totals. Returns true when `response` answers the baseline request. */
  observeResumeBaseline(response: JsonRecord): boolean {
    if (response.request_id !== RESUME_BASELINE_REQUEST_ID) return false;
    const answer = isRecord(response.response) ? response.response : {};
    const session = isRecord(answer.session) ? answer.session : {};
    const costUsd = finiteNonNegative(session.total_cost_usd);
    // An older CLI rejects the request. The first result then becomes the baseline, and the
    // cost of that turn is estimated from its share of the tokens.
    if (response.subtype !== 'success' || costUsd === undefined) return true;
    this.cumulativeCostUsd ??= costUsd;
    this.cumulativeModelUsage ??= parseClaudeModelUsage(session.model_usage) ?? {};
    return true;
  }

  /** Turn a cumulative cost reading into this turn's cost; undefined while the start is unknown. */
  private takeCostDelta(next: number | undefined): number | undefined {
    if (next === undefined) return undefined;
    const previous = this.cumulativeCostUsd;
    // An error frame can report zero without a restart; it says nothing about the baseline.
    if (next > 0) this.cumulativeCostUsd = next;
    if (previous === undefined) return undefined;
    // A lower reading means the counter restarted, so all of it is new.
    return next >= previous ? next - previous : next;
  }

  private takeModelUsageDelta(
    next: Record<string, SessionModelUsage> | undefined,
  ): Record<string, SessionModelUsage> | undefined {
    if (!next) return undefined;
    const previous = this.cumulativeModelUsage;
    this.cumulativeModelUsage = { ...previous, ...next };
    if (!previous) return undefined;
    const deltas: Record<string, SessionModelUsage> = {};
    for (const [model, usage] of Object.entries(next)) {
      const delta = modelUsageDelta(usage, previous[model]);
      if (delta) deltas[model] = delta;
    }
    return Object.keys(deltas).length > 0 ? deltas : undefined;
  }

  /** Extract the incremental `NativeTurnUsage` delta from an `assistant` frame, if any. */
  observeAssistantMessage(
    assistant: JsonRecord,
    parent = true,
  ): { usage: NativeTurnUsage; model?: string } | null {
    const messageId =
      typeof assistant.id === 'string' && assistant.id.trim().length > 0
        ? assistant.id.trim()
        : `anon:${++this.fallbackSequence}`;
    // Later blocks of the same message can omit usage; a new request cannot inherit it.
    if (parent && this.lastRequest?.messageId !== messageId) this.lastRequest = undefined;
    const totals = parseAnthropicUsage(assistant.usage);
    if (!totals) return null;
    const prev = this.seenMessages.get(messageId) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    const deltaInput = Math.max(0, totals.input - prev.input);
    const deltaOutput = Math.max(0, totals.output - prev.output);
    const deltaCacheRead = Math.max(0, totals.cacheRead - prev.cacheRead);
    const deltaCacheWrite = Math.max(0, totals.cacheWrite - prev.cacheWrite);
    const latest = {
      input: Math.max(prev.input, totals.input),
      output: Math.max(prev.output, totals.output),
      cacheRead: Math.max(prev.cacheRead, totals.cacheRead),
      cacheWrite: Math.max(prev.cacheWrite, totals.cacheWrite),
    };
    this.seenMessages.set(messageId, latest);
    const model =
      typeof assistant.model === 'string' && assistant.model.trim().length > 0
        ? assistant.model.trim()
        : parent
          ? this.lastRequest?.model
          : undefined;
    // Only the last parent request describes occupancy. A turn can contain many tool calls,
    // each billed again for the same cached prefix. Never add those requests together.
    if (parent)
      this.lastRequest =
        model && latest.input + latest.cacheRead + latest.cacheWrite > 0
          ? {
              messageId,
              model,
              used: latest.input + latest.cacheRead + latest.cacheWrite + latest.output,
            }
          : undefined;
    if (deltaInput === 0 && deltaOutput === 0 && deltaCacheRead === 0 && deltaCacheWrite === 0) {
      return null;
    }
    const usage: NativeTurnUsage = {
      ...(deltaInput > 0 ? { inputTokens: deltaInput } : {}),
      ...(deltaOutput > 0 ? { outputTokens: deltaOutput } : {}),
      ...(deltaCacheRead > 0 ? { cacheReadTokens: deltaCacheRead } : {}),
      ...(deltaCacheWrite > 0 ? { cacheWriteTokens: deltaCacheWrite } : {}),
    };
    return { usage, ...(model ? { model } : {}) };
  }

  /** Emit standardized `turn.usage` for incremental assistant usage deltas, if any. */
  emitAssistantUsage(
    assistant: JsonRecord,
    publish: (event: NativeEventInput) => void,
    parent = true,
  ): void {
    const step = this.observeAssistantMessage(assistant, parent);
    if (!step) return;
    publish({
      type: 'turn.usage',
      usage: step.usage,
      ...(step.model ? { data: { model: step.model } } : {}),
    });
  }

  /** Extract this turn's usage and provider-reported USD cost from a Claude `result` frame. */
  observeResult(result: JsonRecord): NativeTurnUsage | undefined {
    const cumulativeCostUsd = finiteNonNegative(result.total_cost_usd ?? result.cost_usd);
    const cumulativeModelUsage = parseClaudeModelUsage(result.modelUsage);
    const startUnknown = this.cumulativeCostUsd === undefined;
    const totals = parseAnthropicUsage(result.usage);
    const costUsd = this.takeCostDelta(cumulativeCostUsd);
    const modelUsage = this.takeModelUsageDelta(cumulativeModelUsage);
    const request = this.lastRequest;
    const model =
      request && isRecord(result.modelUsage) ? result.modelUsage[request.model] : undefined;
    const size = isRecord(model) ? finiteNonNegative(model.contextWindow) : undefined;
    const context = request && size ? { used: request.used, size } : undefined;
    if (costUsd === undefined && !totals && !modelUsage && !context) return undefined;
    const totalTokens = totals
      ? totals.input + totals.output + totals.cacheRead + totals.cacheWrite
      : undefined;
    const estimatedCostUsd =
      startUnknown && totalTokens
        ? estimateTurnShare(cumulativeCostUsd, cumulativeModelUsage, totalTokens)
        : undefined;
    return {
      ...(totals && totalTokens !== undefined && totalTokens > 0
        ? {
            tokens: {
              inputTokens: totals.input,
              outputTokens: totals.output,
              totalTokens,
              ...(totals.cacheRead > 0 ? { cachedReadTokens: totals.cacheRead } : {}),
              ...(totals.cacheWrite > 0 ? { cachedWriteTokens: totals.cacheWrite } : {}),
            },
            inputTokens: totals.input,
            outputTokens: totals.output,
            ...(totals.cacheRead > 0 ? { cacheReadTokens: totals.cacheRead } : {}),
            ...(totals.cacheWrite > 0 ? { cacheWriteTokens: totals.cacheWrite } : {}),
          }
        : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(estimatedCostUsd !== undefined ? { costUsd: estimatedCostUsd, costEstimated: true } : {}),
      ...(modelUsage ? { modelUsage } : {}),
      ...(context ? { context } : {}),
    };
  }

  /** Clears per-message state only: the cumulative totals span the whole process. */
  resetTurn(): void {
    this.lastRequest = undefined;
    this.seenMessages.clear();
    this.fallbackSequence = 0;
  }
}
