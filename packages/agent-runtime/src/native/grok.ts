import type { NativeTurnTokens, NativeTurnUsage, SessionModelUsage } from '@farmslot/protocol';

import { createAcpAdapter } from './acp.js';
import { type AcpObject, acpObject } from './acp-rpc.js';
import { modelQuestionsOffByRunner } from './model-questions.js';
import { runsToolsUnasked } from './review-sandbox.js';

const GROK_COST_TICKS_PER_USD = 1e10;

function isRecord(value: unknown): value is AcpObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function grokCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseGrokModelUsage(
  raw: unknown,
  turnPartial: boolean,
): Record<string, SessionModelUsage> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Record<string, SessionModelUsage> = {};
  let hasEntries = false;
  for (const [modelId, value] of Object.entries(raw)) {
    const trimmed = modelId.trim();
    if (!trimmed || !isRecord(value)) continue;
    const inputTokens = grokCount(value.inputTokens) ?? 0;
    const outputTokens = grokCount(value.outputTokens) ?? 0;
    const totalTokens = grokCount(value.totalTokens) ?? inputTokens + outputTokens;
    const cacheCreation = grokCount(value.cacheCreationTokens);
    const cacheRead = grokCount(value.cachedReadTokens);
    const reasoningOutputTokens = grokCount(value.reasoningTokens);
    const modelCalls = grokCount(value.modelCalls);
    const costTicks = grokCount(value.costUsdTicks);
    const reportedUsd = costTicks !== undefined ? costTicks / GROK_COST_TICKS_PER_USD : undefined;
    const partial = turnPartial || value.costIsPartial === true || value.usageIsIncomplete === true;
    entries[trimmed] = {
      inputTokens,
      outputTokens,
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      totalTokens,
      ...(modelCalls !== undefined ? { modelCalls } : {}),
      costUsd: !partial && reportedUsd !== undefined ? reportedUsd : null,
      ...(reportedUsd !== undefined ? { providerReportedCostUsd: reportedUsd } : {}),
    };
    hasEntries = true;
  }
  return hasEntries ? entries : undefined;
}

function parseGrokTurnTokens(rawUsage: AcpObject): NativeTurnTokens | undefined {
  const inputTokens = grokCount(rawUsage.inputTokens);
  const outputTokens = grokCount(rawUsage.outputTokens);
  const totalTokens =
    grokCount(rawUsage.totalTokens) ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined)
    return undefined;
  const cachedReadTokens = grokCount(rawUsage.cachedReadTokens);
  const cachedWriteTokens = grokCount(rawUsage.cacheCreationTokens);
  const thoughtTokens = grokCount(rawUsage.reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  };
}

/**
 * Folds Grok Build's `_x.ai/session/update` (`sessionUpdate: "turn_completed"`) usage payload
 * into the active ACP turn so `turn.completed` carries exact tokens, USD cost, and per-model usage.
 */
export function grokExtensionNotification(
  method: string,
  params: AcpObject,
  usage: NativeTurnUsage,
): NativeTurnUsage | undefined {
  if (method !== '_x.ai/session/update') return undefined;
  const update = isRecord(params.update) ? params.update : undefined;
  if (!update || update.sessionUpdate !== 'turn_completed') return undefined;
  const rawUsage = isRecord(update.usage) ? update.usage : undefined;
  if (!rawUsage) return undefined;

  const tokens = parseGrokTurnTokens(rawUsage);
  const isPartial = rawUsage.costIsPartial === true || rawUsage.usageIsIncomplete === true;
  const costTicks = grokCount(rawUsage.costUsdTicks);
  const costUsd =
    !isPartial && costTicks !== undefined ? costTicks / GROK_COST_TICKS_PER_USD : undefined;
  const modelUsage = parseGrokModelUsage(rawUsage.modelUsage, isPartial);
  if (!tokens && costUsd === undefined && !modelUsage) return undefined;

  return {
    ...usage,
    ...(tokens ? { tokens } : {}),
    ...(costUsd !== undefined ? { cost: { amount: costUsd, currency: 'USD' }, costUsd } : {}),
    ...(modelUsage ? { modelUsage } : {}),
  };
}

/**
 * Grok's cached sign-in, or the home's external auth provider (`auth_provider_command`, which Grok
 * marks `_meta.external_provider`), as a review home uses to share the main login. Never grok.com's
 * interactive login or an API-key fallback.
 */
export function grokAuthMethod(methods: AcpObject[]): string | undefined {
  if (methods.some((method) => method.id === 'cached_token')) return 'cached_token';
  const external = methods.find((method) => {
    const meta = method._meta;
    return (
      typeof meta === 'object' &&
      meta !== null &&
      !Array.isArray(meta) &&
      acpObject(meta).external_provider === true
    );
  });
  return typeof external?.id === 'string' ? external.id : undefined;
}

export const grokNativeAdapter = createAcpAdapter({
  authMethod: grokAuthMethod,
  modelConfiguration: 'legacy',
  extensionNotification: grokExtensionNotification,
  args: (options) => [
    '--no-auto-update',
    '--permission-mode',
    runsToolsUnasked(options) ? 'bypassPermissions' : 'default',
    'agent',
    '--no-leader',
    ...(options.effort ? ['--reasoning-effort', options.effort] : []),
    'stdio',
  ],
  environment: (options) =>
    options.modelQuestions === 'off' ? modelQuestionsOffByRunner.grok.environment : {},
  modes: ['default'],
});
