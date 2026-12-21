import type { PiUsage } from './pi-types.js';

export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** The part of `costUsd` Pi quoted from its model prices, not a charge the provider reported. */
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

export function addUsage(target: SessionUsageTotals, usage: PiUsage | undefined): void {
  if (!usage) return;
  if (isFiniteNonNegative(usage.input)) target.input += usage.input;
  if (isFiniteNonNegative(usage.output)) target.output += usage.output;
  if (isFiniteNonNegative(usage.cacheRead)) target.cacheRead += usage.cacheRead;
  if (isFiniteNonNegative(usage.cacheWrite)) target.cacheWrite += usage.cacheWrite;
  if (isFiniteNonNegative(usage.cost?.total)) {
    target.costUsd += usage.cost.total;
    if (usage.cost.totalFromProvider !== true) target.quotedCostUsd += usage.cost.total;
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
