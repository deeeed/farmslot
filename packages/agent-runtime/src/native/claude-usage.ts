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

/**
 * Tracks per-message Anthropic stream-json usage deltas within a Claude turn so
 * multi-block assistant messages never double-count while still streaming live usage.
 */
export class ClaudeTurnUsageTracker {
  private readonly seenMessages = new Map<string, MessageTokenTotals>();
  private fallbackSequence = 0;

  /** Extract the incremental `NativeTurnUsage` delta from an `assistant` frame, if any. */
  observeAssistantMessage(
    assistant: JsonRecord,
  ): { usage: NativeTurnUsage; model?: string } | null {
    const totals = parseAnthropicUsage(assistant.usage);
    if (!totals) return null;
    const messageId =
      typeof assistant.id === 'string' && assistant.id.trim().length > 0
        ? assistant.id.trim()
        : `anon:${++this.fallbackSequence}`;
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
    this.seenMessages.set(messageId, {
      input: Math.max(prev.input, totals.input),
      output: Math.max(prev.output, totals.output),
      cacheRead: Math.max(prev.cacheRead, totals.cacheRead),
      cacheWrite: Math.max(prev.cacheWrite, totals.cacheWrite),
    });
    if (deltaInput === 0 && deltaOutput === 0 && deltaCacheRead === 0 && deltaCacheWrite === 0) {
      return null;
    }
    const model =
      typeof assistant.model === 'string' && assistant.model.trim().length > 0
        ? assistant.model.trim()
        : undefined;
    const usage: NativeTurnUsage = {
      ...(deltaInput > 0 ? { inputTokens: deltaInput } : {}),
      ...(deltaOutput > 0 ? { outputTokens: deltaOutput } : {}),
      ...(deltaCacheRead > 0 ? { cacheReadTokens: deltaCacheRead } : {}),
      ...(deltaCacheWrite > 0 ? { cacheWriteTokens: deltaCacheWrite } : {}),
    };
    return { usage, ...(model ? { model } : {}) };
  }

  /** Emit standardized `turn.usage` for incremental assistant usage deltas, if any. */
  emitAssistantUsage(assistant: JsonRecord, publish: (event: NativeEventInput) => void): void {
    const step = this.observeAssistantMessage(assistant);
    if (!step) return;
    publish({
      type: 'turn.usage',
      usage: step.usage,
      ...(step.model ? { data: { model: step.model } } : {}),
    });
  }

  /** Extract turn-level usage and exact provider-reported USD cost from a Claude `result` frame. */
  observeResult(result: JsonRecord): NativeTurnUsage | undefined {
    const costUsd = finiteNonNegative(result.total_cost_usd ?? result.cost_usd);
    const totals = parseAnthropicUsage(result.usage);
    const modelUsage = parseClaudeModelUsage(result.modelUsage);
    if (costUsd === undefined && !totals && !modelUsage) return undefined;
    const totalTokens = totals
      ? totals.input + totals.output + totals.cacheRead + totals.cacheWrite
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
      ...(modelUsage ? { modelUsage } : {}),
    };
  }

  resetTurn(): void {
    this.seenMessages.clear();
    this.fallbackSequence = 0;
  }
}
