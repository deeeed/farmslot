// Static per-model prices, USD per million tokens. Session receipts and the live spend
// read the same table; a model with no entry has no cost rather than an invented one.
export interface ClaudePricing {
  input: number;
  output: number;
  /** 5-minute cache writes. Writes stored for an hour bill at twice the input rate. */
  cache_write: number;
  cache_read: number;
}

export interface OpenaiPricing {
  input: number;
  output: number;
  /** Rate for input tokens served from the prompt cache, when OpenAI lists one. */
  cached_input?: number;
}

// Conservative/optional estimates. If the model doesn't match any entry we omit
// cost_usd rather than inventing a value.
export const CLAUDE_PRICING: Record<string, ClaudePricing> = {
  // Published standard-tier rates, USD per million tokens.
  'claude-opus-5-5': { input: 4, output: 20, cache_write: 5, cache_read: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_write: 2.5, cache_read: 0.1 },
  // Anthropic's published rate card for prompts of 100K tokens or fewer ($0.50 / $2.50 above);
  // 5-minute cache writes are 1.25x input and cache reads 0.1x.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_write: 0.125, cache_read: 0.01 },
  'claude-opus-5': { input: 5, output: 25, cache_write: 6.25, cache_read: 0.5 },
  'claude-sonnet-5': { input: 2, output: 10, cache_write: 2.5, cache_read: 0.2 },
  'claude-opus-4-6': { input: 15.0, output: 75.0, cache_write: 18.75, cache_read: 1.5 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.3 },
  'claude-haiku-4-5': { input: 0.8, output: 4.0, cache_write: 1.0, cache_read: 0.08 },
};

export interface ClaudeTokens {
  input: number;
  output: number;
  cacheRead: number;
  /** Every cache write, including `cacheWrite1h`. */
  cacheWrite: number;
  /** The cache writes stored for an hour (Claude Code's default). */
  cacheWrite1h: number;
}

/** Claude usage at one model's rates, with hour-long cache writes at twice the input rate. */
export function claudeCostUsd(prices: ClaudePricing, tokens: ClaudeTokens): number {
  // The hour-long count is a part of the total; a record claiming more bills its total at that rate.
  const longWrites = Math.min(tokens.cacheWrite1h, tokens.cacheWrite);
  return (
    (tokens.input * prices.input +
      tokens.output * prices.output +
      tokens.cacheRead * prices.cache_read +
      (tokens.cacheWrite - longWrites) * prices.cache_write +
      longWrites * prices.input * 2) /
    1_000_000
  );
}

/** The cache writes of one Claude usage record that were stored for an hour. */
export function claudeLongCacheWrites(usage: unknown): number {
  if (typeof usage !== 'object' || usage === null || !('cache_creation' in usage)) return 0;
  const creation = usage.cache_creation;
  if (typeof creation !== 'object' || creation === null) return 0;
  const tokens = 'ephemeral_1h_input_tokens' in creation ? creation.ephemeral_1h_input_tokens : 0;
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

export const OPENAI_PRICING: Record<string, OpenaiPricing> = {
  // https://developers.openai.com/api/docs/pricing
  // Standard short-context rates, USD per 1M tokens. Checked 2026-12-08.
  // GPT-5.6 Sol is the published promotional rate through 2026-11-30.
  'gpt-6.2-astra': { input: 8.0, cached_input: 0.4, output: 40.0 },
  'gpt-6.2-sol': { input: 2.0, cached_input: 0.1, output: 10.0 },
  'gpt-6-astra': { input: 10.0, cached_input: 1.0, output: 50.0 },
  'gpt-6.1-sol': { input: 2.0, cached_input: 0.1, output: 10.0 },
  'gpt-6-sol': { input: 2.0, cached_input: 0.2, output: 10.0 },
  'gpt-5.6-sol': { input: 4.0, cached_input: 0.4, output: 20.0 },
  'gpt-5.6-terra': { input: 2.0, cached_input: 0.2, output: 12.0 },
  'gpt-5.6-luna': { input: 0.2, cached_input: 0.02, output: 1.2 },
  'gpt-5.6': { input: 4.0, cached_input: 0.4, output: 20.0 }, // bare alias → Sol
  'gpt-5.5': { input: 5.0, cached_input: 0.5, output: 30.0 },
  'gpt-5.4': { input: 2.5, cached_input: 0.25, output: 15.0 },
  'gpt-5.3-codex': { input: 1.75, cached_input: 0.175, output: 14.0 },
};

/**
 * Look up standard-tier OpenAI rates for a Codex/OpenAI model, leaving `-fast` variants unpriced.
 */
export function openaiModelPricing(model: string | undefined): OpenaiPricing | undefined {
  if (!model || model === 'unknown' || /(?:^|-)fast(?:-|$)/i.test(model)) return undefined;
  return Object.entries(OPENAI_PRICING).find(([key]) => model.startsWith(key))?.[1];
}

/**
 * OpenAI counts cached tokens inside input. They bill at the cached rate when the model
 * lists one; without a cached rate every input token bills at the input rate.
 */
export function openaiCostUsd(
  prices: OpenaiPricing,
  tokens: { input: number; cachedInput: number; output: number },
): number {
  const cached = prices.cached_input === undefined ? 0 : Math.min(tokens.cachedInput, tokens.input);
  return (
    ((tokens.input - cached) * prices.input +
      cached * (prices.cached_input ?? 0) +
      tokens.output * prices.output) /
    1_000_000
  );
}
