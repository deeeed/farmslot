import type { SessionModelUsage } from '@farmslot/protocol';

export interface GrokSessionTotals {
  input_tokens: number;
  output_tokens: number;
  cache_creation: number;
  cache_read: number;
  reasoning_output_tokens: number;
  turns: number;
  model: string;
  total_tokens: number;
  cost_usd: number | null;
  cost_reason?: string;
  provider_reported_cost_usd?: number;
  model_usage?: Record<string, SessionModelUsage>;
}

export interface GrokUsageWindow {
  startedAt: number;
  completedAt?: number;
}

export function summarizeGrokSession(
  sessionPath: string,
  home: string,
  window?: GrokUsageWindow,
): Promise<GrokSessionTotals>;

export function diffModelUsage(
  current: Record<string, SessionModelUsage> | undefined,
  base: Record<string, SessionModelUsage> | undefined,
): Record<string, SessionModelUsage> | undefined;
