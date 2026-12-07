/**
 * Compact reference pricing and formatting helpers for live native session analytics.
 * Rates are USD per 1M tokens for well-known frontier model families. Unknown models
 * intentionally return `undefined` so live analytics never fabricates a cost.
 */

export interface NativeSessionModelRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ModelRateEntry {
  match: (normalizedModel: string) => boolean;
  rates: NativeSessionModelRates;
}

const MODEL_RATE_TABLE: readonly ModelRateEntry[] = [
  // Anthropic Claude family
  {
    match: (m) => m.includes('claude-opus-5') || m === 'opus-5',
    rates: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  },
  {
    match: (m) => m.includes('claude-sonnet-5') || m === 'sonnet-5',
    rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  },
  {
    match: (m) => m.includes('claude-haiku-5') || m === 'haiku-5',
    rates: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  },
  {
    match: (m) => m.includes('claude-opus-4') || m === 'opus' || m.startsWith('opus-4'),
    rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  },
  {
    match: (m) => m.includes('claude-sonnet-4') || m === 'sonnet' || m.startsWith('sonnet-4'),
    rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    match: (m) => m.includes('claude-haiku-4') || m === 'haiku' || m.startsWith('haiku-4'),
    rates: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  },

  // OpenAI GPT / Codex / reasoning family
  {
    match: (m) => m.startsWith('gpt-6.2-astra'),
    rates: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 8 },
  },
  {
    match: (m) => m.startsWith('gpt-6-astra'),
    rates: { input: 10, output: 50, cacheRead: 1, cacheWrite: 10 },
  },
  {
    match: (m) =>
      m.startsWith('gpt-6.2-sol') || m.startsWith('gpt-6.1-sol') || m.startsWith('gpt-6-sol'),
    rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  },
  {
    match: (m) => m.startsWith('gpt-5.6-luna'),
    rates: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.2 },
  },
  {
    match: (m) => m.startsWith('gpt-5.6-terra'),
    rates: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  },
  {
    match: (m) => m.startsWith('gpt-5.6'),
    rates: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
  },
  {
    match: (m) => m.startsWith('gpt-5.5'),
    rates: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5 },
  },
  {
    match: (m) => m.startsWith('gpt-5.4'),
    rates: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  },
  {
    match: (m) => m.startsWith('gpt-5-mini') || m.startsWith('gpt-5.1-mini'),
    rates: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  },
  {
    match: (m) => m.startsWith('gpt-5') || m.includes('codex'),
    rates: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    match: (m) => m.startsWith('o4-mini') || m.startsWith('o3-mini'),
    rates: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  },
  {
    match: (m) => /^o3([-_.]|$)/.test(m),
    rates: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },

  // Google Gemini family
  {
    match: (m) => m.startsWith('gemini-4-neon'),
    rates: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 },
  },
  {
    match: (m) => m.startsWith('gemini-4-carbon') || m.startsWith('gemini-4-argon'),
    rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  },
  {
    match: (m) => m.startsWith('gemini-4-hydrogen'),
    rates: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  },
  {
    match: (m) => m.startsWith('gemini-3.8-flash') || m.startsWith('gemini-3.6-flash'),
    rates: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  },
  {
    match: (m) => m.startsWith('gemini-3.5-flash-lite') || m.startsWith('gemini-2.5-flash'),
    rates: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: (m) => m.startsWith('gemini-3-flash'),
    rates: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  },
  {
    match: (m) => m.startsWith('gemini-2.5-pro') || m.startsWith('gemini-3-pro'),
    rates: { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
  },

  // DeepSeek family (hosted API reference rates)
  {
    match: (m) => m.startsWith('deepseek-v4') || m.startsWith('deepseek-r1'),
    rates: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  },
  {
    match: (m) => m.startsWith('deepseek-v3') || m.startsWith('deepseek-chat'),
    rates: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  },
];

function normalizeModelId(model: string | undefined): string {
  const raw = model?.trim().toLowerCase() ?? '';
  if (!raw) return '';
  const slashIndex = raw.lastIndexOf('/');
  return slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
}

/** Look up reference per-1M rates for a well-known model, or undefined if unrecognized. */
export function resolveNativeSessionModelRates(
  model: string | undefined,
): NativeSessionModelRates | undefined {
  const normalized = normalizeModelId(model);
  if (!normalized) return undefined;
  return MODEL_RATE_TABLE.find((entry) => entry.match(normalized))?.rates;
}

/**
 * Estimate session USD cost from token counts for a well-known model.
 * Returns `undefined` when the model is unknown or no billable tokens exist.
 */
export function estimateNativeSessionCostUsd(
  model: string | undefined,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
): number | undefined {
  const rates = resolveNativeSessionModelRates(model);
  if (!rates) return undefined;
  const total =
    tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  if (total <= 0) return undefined;
  return (
    (tokens.inputTokens * rates.input +
      tokens.outputTokens * rates.output +
      tokens.cacheReadTokens * rates.cacheRead +
      tokens.cacheWriteTokens * rates.cacheWrite) /
    1_000_000
  );
}

/** Format a USD cost compactly: `$0.00`, `$0.0042` (< $0.01), `$0.48`, `$12.40`. */
export function formatAnalyticsUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) return '$0.00';
  if (amount === 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

/** Format an elapsed duration in ms compactly: `420ms`, `2.4s`, `1m 12s`. */
export function formatAnalyticsDuration(ms: number): string {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (safe < 1_000) return `${Math.round(safe)}ms`;
  const seconds = safe / 1_000;
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${rounded}s`;
  }
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const remSeconds = wholeSeconds % 60;
  return `${minutes}m ${remSeconds}s`;
}
