import type { NativeTurnUsage } from '@farmslot/protocol';

import { piOptionalRecord, type PiRecord } from './pi-rpc.js';

const LOCAL_PROVIDERS = new Set(['omlx', 'ollama', 'lmstudio']);

const piString = (value: unknown) => (typeof value === 'string' ? value : undefined);
const piNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function resolvePiProvider(
  messageProvider: string | undefined,
  requestedModel: string | undefined,
  sessionProvider: string | undefined,
): string | undefined {
  const requestedProvider =
    requestedModel && requestedModel.includes('/')
      ? requestedModel.slice(0, requestedModel.indexOf('/'))
      : undefined;
  return (messageProvider ?? requestedProvider ?? sessionProvider)?.trim().toLowerCase();
}

function resolvePiCostUsd(
  rawCostUsd: number | undefined,
  isLocal: boolean,
  hasPositiveTokens: boolean,
): number | undefined {
  if (rawCostUsd === undefined) return undefined;
  // Remote/OpenAI-compatible providers that emit placeholder 0 cost on non-empty turns
  // stay unpriced (or fall back to canonical reference rates) instead of showing fake $0.
  return rawCostUsd > 0 || isLocal || !hasPositiveTokens ? rawCostUsd : undefined;
}

function computePiTiming(
  outputTokens: number | undefined,
  turnStartedAt: number | undefined,
): Pick<NativeTurnUsage, 'elapsedMs' | 'tokensPerSecond'> {
  if (turnStartedAt === undefined) return {};
  const elapsedMs = Math.max(0, Date.now() - turnStartedAt);
  if (outputTokens === undefined || outputTokens <= 0 || elapsedMs <= 0) return { elapsedMs };
  return {
    elapsedMs,
    tokensPerSecond: Math.round((outputTokens / (elapsedMs / 1000)) * 10) / 10,
  };
}

/** Extract standardized `NativeTurnUsage` + optional model ID from a Pi `message_end` payload. */
export function parsePiAssistantUsage(
  final: PiRecord,
  requestedModel: string | undefined,
  sessionProvider: string | undefined,
  turnStartedAt: number | undefined,
): { usage: NativeTurnUsage; model?: string } | null {
  const rawUsage = piOptionalRecord(final.usage);
  if (!rawUsage) return null;
  const counts = {
    inputTokens: piNumber(rawUsage.input),
    outputTokens: piNumber(rawUsage.output),
    reasoningTokens: piNumber(rawUsage.reasoning) ?? piNumber(rawUsage.thoughtTokens),
    cacheReadTokens: piNumber(rawUsage.cacheRead),
    cacheWriteTokens: piNumber(rawUsage.cacheWrite),
  };
  const totalTokens = Object.values(counts).reduce<number>((sum, n) => sum + (n ?? 0), 0);
  const provider = resolvePiProvider(piString(final.provider), requestedModel, sessionProvider);
  const isLocal =
    provider !== undefined && (LOCAL_PROVIDERS.has(provider) || provider.startsWith('local'));
  const cost = piOptionalRecord(rawUsage.cost);
  const costUsd = resolvePiCostUsd(piNumber(cost?.total), isLocal, totalTokens > 0);
  // Pi quotes LiteLLM turns from the rates written in its models.json, which can lag what LiteLLM
  // charges; the settled session is priced from LiteLLM's own rates.
  const quoted =
    provider === 'litellm' &&
    cost?.totalFromProvider !== true &&
    costUsd !== undefined &&
    costUsd > 0;
  if (Object.values(counts).every((v) => v === undefined) && costUsd === undefined) return null;

  const usage: NativeTurnUsage = {
    ...Object.fromEntries(Object.entries(counts).filter(([, v]) => v !== undefined)),
    ...(costUsd !== undefined ? { costUsd, ...(quoted ? { costEstimated: true } : {}) } : {}),
    ...computePiTiming(counts.outputTokens, turnStartedAt),
    local: isLocal,
  };
  const model = piString(final.model);
  return { usage, ...(model ? { model } : {}) };
}
