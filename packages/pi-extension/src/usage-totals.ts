import type { PiUsage } from './pi-types.js';

export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /**
   * The part of `costUsd` Pi quoted for LiteLLM turns from the rates in its models.json. They can lag
   * what LiteLLM charges; the settled session is priced from LiteLLM's own rates.
   */
  quotedCostUsd: number;
}

export function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function computeCacheHitPercent(usage: PiUsage): number | null {
  const input = isFiniteNonNegative(usage.input) ? usage.input : 0;
  const cacheRead = isFiniteNonNegative(usage.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = isFiniteNonNegative(usage.cacheWrite) ? usage.cacheWrite : 0;
  if (cacheRead === 0 && cacheWrite === 0) return null;
  const promptTotal = input + cacheRead + cacheWrite;
  if (promptTotal <= 0) return null;
  return (cacheRead / promptTotal) * 100;
}

/** Adds one turn, `provider` being the one that served it: a session can switch between them. */
export function addUsage(
  target: SessionUsageTotals,
  usage: PiUsage | undefined,
  provider: string | null | undefined,
): void {
  if (!usage) return;
  if (isFiniteNonNegative(usage.input)) target.input += usage.input;
  if (isFiniteNonNegative(usage.output)) target.output += usage.output;
  if (isFiniteNonNegative(usage.cacheRead)) target.cacheRead += usage.cacheRead;
  if (isFiniteNonNegative(usage.cacheWrite)) target.cacheWrite += usage.cacheWrite;
  if (isFiniteNonNegative(usage.cost?.total)) {
    target.costUsd += usage.cost.total;
    if (provider?.trim().toLowerCase() === 'litellm' && usage.cost.totalFromProvider !== true)
      target.quotedCostUsd += usage.cost.total;
  }
}

export function createEmptyUsageTotals(): SessionUsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    quotedCostUsd: 0,
  };
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0.00';
  if (costUsd < 0.01) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

/** The session cost, marked `~` when any of it was only quoted. */
export function formatSessionCost(usage: SessionUsageTotals): string {
  return `${usage.quotedCostUsd > 0 ? '~' : ''}${formatCostUsd(usage.costUsd)}`;
}
