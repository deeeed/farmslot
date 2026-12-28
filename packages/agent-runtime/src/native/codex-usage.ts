import type { NativeSessionQuotaReading, NativeTurnUsage } from '@farmslot/protocol';

import { codexRateLimitWindows } from './account-quota.js';
import type { JsonLineProcess } from './process.js';
import type { NativeEventInput } from './types.js';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface CodexCumulativeTokens {
  input: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  total: number;
}

function parseTokenBreakdown(value: unknown): CodexCumulativeTokens | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNonNegative(value.inputTokens ?? value.input_tokens);
  const cachedInput = finiteNonNegative(value.cachedInputTokens ?? value.cached_input_tokens) ?? 0;
  const output = finiteNonNegative(value.outputTokens ?? value.output_tokens);
  const reasoning =
    finiteNonNegative(value.reasoningOutputTokens ?? value.reasoning_output_tokens) ?? 0;
  const explicitTotal = finiteNonNegative(value.totalTokens ?? value.total_tokens);
  if (input === undefined && output === undefined && explicitTotal === undefined) return undefined;
  const resolvedInput = input ?? 0;
  const resolvedOutput = output ?? 0;
  const total = explicitTotal ?? resolvedInput + resolvedOutput;
  return {
    input: resolvedInput,
    cachedInput: Math.min(cachedInput, resolvedInput),
    output: resolvedOutput,
    reasoning,
    total,
  };
}

function extractCumulativeUsage(
  method: string,
  params: JsonRecord,
): { cumulative?: CodexCumulativeTokens; incremental?: CodexCumulativeTokens } | null {
  if (method === 'thread/tokenUsage/updated') {
    const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : params;
    const total = parseTokenBreakdown(tokenUsage.total);
    if (total) return { cumulative: total };
    const last = parseTokenBreakdown(tokenUsage.last);
    if (last) return { incremental: last };
    return null;
  }
  if (method === 'codex/event/token_count') {
    const msg = isRecord(params.msg) ? params.msg : params;
    const info = isRecord(msg.info) ? msg.info : msg;
    const total = parseTokenBreakdown(info.total_token_usage ?? info.totalTokenUsage);
    if (total) return { cumulative: total };
    const last = parseTokenBreakdown(info.last_token_usage ?? info.lastTokenUsage);
    if (last) return { incremental: last };
    return null;
  }
  return null;
}

/**
 * Tracks cumulative Codex thread token counts and converts each notification into
 * an incremental `NativeTurnUsage` delta with uncached input separated from cache reads
 * to match `@farmslot/protocol` reference pricing semantics.
 */
export class CodexSessionUsageTracker {
  private previous: CodexCumulativeTokens = {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoning: 0,
    total: 0,
  };

  observeNotification(method: string, params: JsonRecord): NativeTurnUsage | null {
    const extracted = extractCumulativeUsage(method, params);
    if (!extracted) return null;
    if (extracted.incremental) {
      return this.toNativeTurnUsage(extracted.incremental);
    }
    const next = extracted.cumulative!;
    const deltaInput = Math.max(0, next.input - this.previous.input);
    const deltaCached = Math.max(0, next.cachedInput - this.previous.cachedInput);
    const deltaOutput = Math.max(0, next.output - this.previous.output);
    const deltaReasoning = Math.max(0, next.reasoning - this.previous.reasoning);
    const deltaTotal = Math.max(0, next.total - this.previous.total);
    this.previous = {
      input: Math.max(this.previous.input, next.input),
      cachedInput: Math.max(this.previous.cachedInput, next.cachedInput),
      output: Math.max(this.previous.output, next.output),
      reasoning: Math.max(this.previous.reasoning, next.reasoning),
      total: Math.max(this.previous.total, next.total),
    };
    if (deltaInput === 0 && deltaOutput === 0 && deltaTotal === 0) return null;
    return this.toNativeTurnUsage({
      input: deltaInput,
      cachedInput: Math.min(deltaCached, deltaInput),
      output: deltaOutput,
      reasoning: deltaReasoning,
      total: deltaTotal,
    });
  }

  /** Observe a Codex usage notification and publish a standardized `turn.usage` event if non-empty. */
  emitNotification(
    method: string,
    params: JsonRecord,
    model: string | undefined,
    publish: (event: NativeEventInput) => void,
  ): boolean {
    const usage = this.observeNotification(method, params);
    if (!usage) return false;
    publish({ type: 'turn.usage', usage, ...(model ? { data: { model } } : {}) });
    return true;
  }

  /** Build a normalized `turn.completed` event including optional turn usage and resolved model. */
  buildTurnCompletedEvent(
    turn: JsonRecord,
    structuredResult: NativeEventInput['structuredResult'],
    structuredResultError: string | undefined,
    model: string | undefined,
  ): NativeEventInput {
    const status = turn.status;
    if (status !== 'completed' && status !== 'interrupted' && status !== 'failed') {
      throw new Error('Unknown native terminal turn status');
    }
    const usage = this.observeTurnCompleted(turn);
    return {
      type: 'turn.completed',
      status,
      ...(usage ? { usage } : {}),
      structuredResult: status === 'completed' ? structuredResult : undefined,
      data: {
        status,
        error: turn.error,
        ...usageLimitCause(turn.error),
        structuredResultError,
        ...(model ? { model } : {}),
      },
    };
  }

  /** Parse optional per-turn usage attached directly to a `turn/completed` payload. */
  observeTurnCompleted(turn: JsonRecord): NativeTurnUsage | undefined {
    const raw = parseTokenBreakdown(turn.usage ?? turn.tokenUsage);
    if (!raw) return undefined;
    return this.toNativeTurnUsage(raw) ?? undefined;
  }

  private toNativeTurnUsage(delta: CodexCumulativeTokens): NativeTurnUsage | null {
    const uncachedInput = Math.max(0, delta.input - delta.cachedInput);
    const total = delta.total > 0 ? delta.total : delta.input + delta.output;
    if (total <= 0) return null;
    return {
      tokens: {
        inputTokens: uncachedInput,
        outputTokens: delta.output,
        totalTokens: total,
        ...(delta.cachedInput > 0 ? { cachedReadTokens: delta.cachedInput } : {}),
        ...(delta.reasoning > 0 ? { thoughtTokens: delta.reasoning } : {}),
      },
      inputTokens: uncachedInput,
      outputTokens: delta.output,
      ...(delta.cachedInput > 0 ? { cacheReadTokens: delta.cachedInput } : {}),
      ...(delta.reasoning > 0 ? { reasoningTokens: delta.reasoning } : {}),
    };
  }
}

/** Codex's own code for why a turn failed; an older Codex sends none, which claims nothing. */
function usageLimitCause(error: unknown): { usageLimited?: boolean } {
  const cause = isRecord(error) ? error.codexErrorInfo : undefined;
  return cause === undefined || cause === null
    ? {}
    : { usageLimited: cause === 'usageLimitExceeded' };
}

const QUOTA_READ_TIMEOUT_MS = 8_000;

/**
 * Quota of a live chat, asked of its own app-server so it is always the chat's own account.
 * `ordinaryUsageAllowed` is Codex's own permission for included use. It is null when an older
 * Codex or a failed read gives none, and callers must then treat the account as still limited.
 */
export async function readCodexQuota(
  process: Pick<JsonLineProcess, 'request'>,
): Promise<Pick<NativeSessionQuotaReading, 'windows' | 'ordinaryUsageAllowed'>> {
  let response: unknown;
  let timer: NodeJS.Timeout | undefined;
  try {
    response = await Promise.race([
      process.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), QUOTA_READ_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Unknown quota is an answer here: it never resumes a chat. The error may carry account data.
    console.warn('[native-session] codex rate-limit read unavailable');
    return { windows: [], ordinaryUsageAllowed: null };
  } finally {
    clearTimeout(timer);
  }
  const { rateLimits, ordinaryUsageAllowed } = (response ?? {}) as Record<string, unknown>;
  return {
    windows: codexRateLimitWindows(rateLimits),
    ordinaryUsageAllowed: typeof ordinaryUsageAllowed === 'boolean' ? ordinaryUsageAllowed : null,
  };
}
