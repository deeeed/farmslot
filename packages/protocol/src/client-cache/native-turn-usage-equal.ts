import type { SessionModelUsage } from '../contracts/runs/session-usage.js';
import type { NativeTurnTokens, NativeTurnUsage } from '../rpc/native-session.js';

function sameTurnTokens(a: NativeTurnTokens | undefined, b: NativeTurnTokens | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.totalTokens === b.totalTokens &&
    a.cachedReadTokens === b.cachedReadTokens &&
    a.cachedWriteTokens === b.cachedWriteTokens &&
    a.thoughtTokens === b.thoughtTokens
  );
}

function sameSessionModelUsage(a: SessionModelUsage, b: SessionModelUsage): boolean {
  if (a === b) return true;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheCreation === b.cacheCreation &&
    a.cacheRead === b.cacheRead &&
    a.reasoningOutputTokens === b.reasoningOutputTokens &&
    a.totalTokens === b.totalTokens &&
    a.modelCalls === b.modelCalls &&
    a.costUsd === b.costUsd &&
    a.providerReportedCostUsd === b.providerReportedCostUsd
  );
}

function sameModelUsageMap(
  a: Record<string, SessionModelUsage> | undefined,
  b: Record<string, SessionModelUsage> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    const bVal = b[key];
    if (!bVal || !sameSessionModelUsage(a[key]!, bVal)) return false;
  }
  return true;
}

/** Fast structural equality for `NativeTurnUsage` without JSON serialization. */
export function sameTurnUsage(
  a: NativeTurnUsage | undefined,
  b: NativeTurnUsage | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningTokens === b.reasoningTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens &&
    a.costUsd === b.costUsd &&
    a.costEstimated === b.costEstimated &&
    a.tokensPerSecond === b.tokensPerSecond &&
    a.elapsedMs === b.elapsedMs &&
    a.local === b.local &&
    (a.context === b.context ||
      (Boolean(a.context && b.context) &&
        a.context!.used === b.context!.used &&
        a.context!.size === b.context!.size)) &&
    (a.cost === b.cost ||
      (Boolean(a.cost && b.cost) &&
        a.cost!.amount === b.cost!.amount &&
        a.cost!.currency === b.cost!.currency)) &&
    sameTurnTokens(a.tokens, b.tokens) &&
    sameModelUsageMap(a.modelUsage, b.modelUsage)
  );
}
