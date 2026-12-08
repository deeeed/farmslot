import type { GrokSessionTotals } from './grok-session-usage.mjs';

export type CursorCostEstimator = (
  model: string | undefined,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
) => number | undefined;

export function summarizeCursorSession(
  filePath: string,
  estimateCostUsd: CursorCostEstimator,
): Promise<GrokSessionTotals>;
