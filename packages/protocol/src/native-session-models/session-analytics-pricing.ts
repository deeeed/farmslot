import { geminiReferenceRates } from '../runs/session-usage-price.js';

/**
 * Reference pricing and formatting helpers for live native session analytics.
 *
 * - Gemini models delegate directly to `geminiReferenceRates` in `runs/session-usage-price.ts`
 *   (the single canonical, dated Gemini rate card in `@farmslot/protocol`).
 * - Claude and OpenAI reference entries mirror the canonical rate cards in
 *   `packages/agent-runtime/src/tool-usage/prices.ts` (USD per 1M tokens, checked 2026-11-18).
 * - Unrecognized models return `undefined` so live analytics never fabricates a cost.
 */

export interface NativeSessionModelRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** True when cache writes are unverified for this model family (mirrors `geminiReferenceCostUsd`). */
  rejectCacheWrite?: boolean;
}

const CLAUDE_REFERENCE_RATES: Readonly<Record<string, NativeSessionModelRates>> = {
  // Specific 5.5 families must precede 5 so `claude-opus-5-5-*` never falls through to `claude-opus-5`.
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  // Published standard-tier list rates (USD per 1M tokens, checked 2026-12-08).
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-opus-4-6': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
};

// Mirrors OPENAI_PRICING in packages/agent-runtime/src/tool-usage/prices.ts.
// Live native usage events (Pi/ACP) report uncached input separately from cacheReadTokens;
// OpenAI does not charge a separate cache-write premium, so cacheWrite bills at the input rate.
const OPENAI_REFERENCE_RATES: Readonly<Record<string, NativeSessionModelRates>> = {
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 8 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite: 10 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
  'gpt-5.6-sol': { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
  'gpt-5.6-terra': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.2 },
  'gpt-5.6': { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  // Published standard-tier list rate (USD per 1M tokens, checked 2026-12-08); -fast stays unpriced.
  'gpt-5.3-codex': { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
};

// Published standard-tier list rates (USD per 1M tokens, checked 2026-12-08).
const COMPOSER_REFERENCE_RATES: Readonly<Record<string, NativeSessionModelRates>> = {
  'composer-2.5-fast': { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 3 },
  'composer-2.5': { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0.5 },
};

// Published standard-tier list rates (USD per 1M tokens, checked 2026-12-08).
// Note: Grok's own runner prefers exact `costUsdTicks / 1e10` from `updates.jsonl`;
// this table prices reference/Cursor-routed Grok usage while leaving `-fast` unpriced.
const GROK_REFERENCE_RATES: Readonly<Record<string, NativeSessionModelRates>> = {
  'grok-4.7': { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  'grok-4.6': { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  'grok-4.5': { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
};

const REFERENCE_RATE_TABLES: ReadonlyArray<Readonly<Record<string, NativeSessionModelRates>>> = [
  CLAUDE_REFERENCE_RATES,
  OPENAI_REFERENCE_RATES,
  COMPOSER_REFERENCE_RATES,
  GROK_REFERENCE_RATES,
];

// Effort, thinking, build, and snapshot-tag suffixes that keep the base family's standard rate.
// Fast-mode suffixes (`-fast`) are deliberately excluded so unverified multipliers stay unpriced.
const STANDARD_MODEL_SUFFIX_TOKENS = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'thinking',
  'build',
  'latest',
]);

function normalizeModelId(model: string | undefined): string {
  const raw = model?.trim().toLowerCase() ?? '';
  if (!raw) return '';
  const slashIndex = raw.lastIndexOf('/');
  const base = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
  return base.replace(/^(?:anthropic\.|cursor-)/, '');
}

function matchesReferenceModelKey(normalized: string, key: string): boolean {
  if (normalized === key) return true;
  if (!normalized.startsWith(`${key}-`)) return false;
  const suffix = normalized.slice(key.length + 1).replace(/(?:^|-)(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  if (!suffix) return true;
  return suffix.split('-').every((token) => STANDARD_MODEL_SUFFIX_TOKENS.has(token));
}

/**
 * Look up canonical reference per-1M rates for a known model, or `undefined` if unrecognized.
 * Gemini models delegate directly to `geminiReferenceRates(model, at)` so dated rate transitions
 * and unpriced Pro tiers stay 100% consistent with `runs/session-usage-price.ts`.
 */
export function resolveNativeSessionModelRates(
  model: string | undefined,
  at?: string,
): NativeSessionModelRates | undefined {
  const normalized = normalizeModelId(model);
  if (!normalized) return undefined;

  const gemini = geminiReferenceRates(normalized, at ?? new Date().toISOString());
  if (gemini) {
    return {
      input: gemini.input,
      output: gemini.output,
      cacheRead: gemini.cacheRead,
      cacheWrite: 0,
      rejectCacheWrite: true,
    };
  }

  for (const table of REFERENCE_RATE_TABLES) {
    for (const [key, rates] of Object.entries(table)) {
      if (matchesReferenceModelKey(normalized, key)) return rates;
    }
  }
  return undefined;
}

/**
 * Estimate session USD cost from token counts for a canonical priced model.
 * Returns `undefined` when the model is unknown, has unverified cache writes, or has no tokens.
 */
export function estimateNativeSessionCostUsd(
  model: string | undefined,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
  at?: string,
): number | undefined {
  const rates = resolveNativeSessionModelRates(model, at);
  if (!rates) return undefined;
  if (rates.rejectCacheWrite && tokens.cacheWriteTokens > 0) return undefined;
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
