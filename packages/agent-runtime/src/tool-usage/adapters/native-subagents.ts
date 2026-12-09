import {
  estimateNativeSessionCostUsd,
  geminiReferenceCostUsd,
  isSubagentToolCall,
  type NativeTurnTokens,
} from '@farmslot/protocol';

import {
  type AntigravityTranscriptStepUsage,
  type AntigravityTranscriptSummary,
  extractAcpSubagentSpawnResult,
  readAntigravityTranscriptSummary,
} from '../../native/acp-subagent-transcript.js';
import type { TokenSample } from '../stream.js';

import { isRecord, type JsonRecord, text } from './jsonl.js';

/** One timestamped child subagent usage delta referenced by a native session journal. */
export interface NativeJournalSubagentUsage {
  id: string;
  at?: string;
  model?: string;
  tokens?: NativeTurnTokens;
  costUsd?: number;
  usageIncludedInParent?: boolean;
  transcriptPath?: string;
}

export interface TrackedJournalSubagent {
  id: string;
  startedAt?: string;
  model?: string;
  usageIncludedInParent?: boolean;
  transcriptPath?: string;
  terminal: boolean;
  hasJournalUsage: boolean;
  lastCumulative?: NativeTurnTokens;
  lastCostUsd?: number;
  deltas: NativeJournalSubagentUsage[];
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseSubagentUsageTokens(rawUsage: JsonRecord): NativeTurnTokens | undefined {
  const inputTokens = finiteNum(rawUsage.inputTokens);
  const outputTokens = finiteNum(rawUsage.outputTokens);
  const cachedReadTokens = finiteNum(rawUsage.cacheReadTokens);
  const cachedWriteTokens = finiteNum(rawUsage.cacheWriteTokens);
  const thoughtTokens = finiteNum(rawUsage.reasoningTokens);
  const explicitTotal = finiteNum(rawUsage.tokens);
  const computedTotal =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) +
        (outputTokens ?? 0) +
        (cachedReadTokens ?? 0) +
        (cachedWriteTokens ?? 0)
      : undefined;
  const totalTokens = explicitTotal ?? computedTotal;
  if (totalTokens === undefined) return undefined;
  const tokens: NativeTurnTokens = {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens,
  };
  if (cachedReadTokens !== undefined) tokens.cachedReadTokens = cachedReadTokens;
  if (cachedWriteTokens !== undefined) tokens.cachedWriteTokens = cachedWriteTokens;
  if (thoughtTokens !== undefined) tokens.thoughtTokens = thoughtTokens;
  return tokens;
}

function diffNativeTurnTokens(
  next: NativeTurnTokens,
  prev: NativeTurnTokens | undefined,
): NativeTurnTokens | undefined {
  if (!prev) return next.totalTokens > 0 ? next : undefined;
  const inputTokens = Math.max(0, next.inputTokens - prev.inputTokens);
  const outputTokens = Math.max(0, next.outputTokens - prev.outputTokens);
  const cachedReadTokens = Math.max(0, (next.cachedReadTokens ?? 0) - (prev.cachedReadTokens ?? 0));
  const cachedWriteTokens = Math.max(
    0,
    (next.cachedWriteTokens ?? 0) - (prev.cachedWriteTokens ?? 0),
  );
  const thoughtTokens = Math.max(0, (next.thoughtTokens ?? 0) - (prev.thoughtTokens ?? 0));
  const totalTokens = Math.max(0, next.totalTokens - prev.totalTokens);
  if (
    totalTokens === 0 &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    cachedReadTokens === 0 &&
    cachedWriteTokens === 0 &&
    thoughtTokens === 0
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
  };
}

function mergeHighWaterTokens(
  prev: NativeTurnTokens | undefined,
  next: NativeTurnTokens,
): NativeTurnTokens {
  if (!prev) return next;
  const cachedReadTokens = Math.max(prev.cachedReadTokens ?? 0, next.cachedReadTokens ?? 0);
  const cachedWriteTokens = Math.max(prev.cachedWriteTokens ?? 0, next.cachedWriteTokens ?? 0);
  const thoughtTokens = Math.max(prev.thoughtTokens ?? 0, next.thoughtTokens ?? 0);
  return {
    inputTokens: Math.max(prev.inputTokens, next.inputTokens),
    outputTokens: Math.max(prev.outputTokens, next.outputTokens),
    totalTokens: Math.max(prev.totalTokens, next.totalTokens),
    ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
  };
}

function resolveJournalSubagentModel(
  rawModel: string | undefined,
  existingModel: string | undefined,
  fallbackModel: string | undefined,
): string | undefined {
  if (rawModel && rawModel.toLowerCase() !== 'inherit') return rawModel;
  return existingModel ?? fallbackModel;
}

export function isSubagentLifecycleType(eventType: unknown): boolean {
  return (
    eventType === 'subagent.started' ||
    eventType === 'subagent.updated' ||
    eventType === 'subagent.completed' ||
    eventType === 'subagent.failed'
  );
}

function appendJournalSubagentDelta(
  existing: TrackedJournalSubagent,
  rawUsage: JsonRecord,
  at: string | undefined,
): void {
  const nextTokens = parseSubagentUsageTokens(rawUsage);
  const nextCost = finiteNum(rawUsage.costUsd);
  if (!nextTokens && nextCost === undefined) return;
  existing.hasJournalUsage = true;
  const deltaTokens = nextTokens
    ? diffNativeTurnTokens(nextTokens, existing.lastCumulative)
    : undefined;
  const deltaCost =
    nextCost !== undefined
      ? existing.lastCostUsd !== undefined
        ? nextCost > existing.lastCostUsd
          ? nextCost - existing.lastCostUsd
          : undefined
        : nextCost
      : undefined;
  if (nextTokens) {
    existing.lastCumulative = mergeHighWaterTokens(existing.lastCumulative, nextTokens);
  }
  if (nextCost !== undefined) {
    existing.lastCostUsd = Math.max(existing.lastCostUsd ?? 0, nextCost);
  }
  if (!deltaTokens && deltaCost === undefined) return;
  const usageAt = text(rawUsage.usageObservedAt) ?? (existing.transcriptPath ? undefined : at);
  const entry: NativeJournalSubagentUsage = {
    id: existing.id,
    tokens: deltaTokens ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };
  if (usageAt) entry.at = usageAt;
  if (existing.model) entry.model = existing.model;
  if (deltaCost !== undefined) entry.costUsd = deltaCost;
  if (existing.usageIncludedInParent !== undefined) {
    entry.usageIncludedInParent = existing.usageIncludedInParent;
  }
  if (existing.transcriptPath) entry.transcriptPath = existing.transcriptPath;
  existing.deltas.push(entry);
}

export function recordJournalSubagentEvent(
  subagents: Map<string, TrackedJournalSubagent>,
  event: JsonRecord,
  id: string | undefined,
  at: string | undefined,
  fallbackModel: string | undefined,
): void {
  const sub = isRecord(event.subagent) ? event.subagent : undefined;
  const key = sub ? (text(sub.childSessionId) ?? text(sub.id) ?? id) : undefined;
  if (!sub || !key) return;
  const existing: TrackedJournalSubagent = subagents.get(key) ?? {
    id: key,
    ...(at ? { startedAt: at } : {}),
    terminal: false,
    hasJournalUsage: false,
    deltas: [],
  };
  const rawUsage = isRecord(sub.usage) ? sub.usage : undefined;
  existing.model = resolveJournalSubagentModel(text(sub.model), existing.model, fallbackModel);
  if (typeof rawUsage?.usageIncludedInParent === 'boolean') {
    existing.usageIncludedInParent = rawUsage.usageIncludedInParent;
  }
  existing.transcriptPath = text(sub.transcriptPath) ?? existing.transcriptPath;
  if (event.type === 'subagent.completed' || event.type === 'subagent.failed') {
    existing.terminal = true;
  }
  if (rawUsage) appendJournalSubagentDelta(existing, rawUsage, at);
  subagents.set(key, existing);
}

export function recordSpawnToolTranscript(
  subagents: Map<string, TrackedJournalSubagent>,
  event: JsonRecord,
  canonicalToolName: string,
  at: string | undefined,
  fallbackModel: string | undefined,
): void {
  if (event.type !== 'tool.completed' || !isRecord(event.tool)) return;
  const rawToolName = text(event.tool.name) ?? '';
  if (
    !isSubagentToolCall({ name: rawToolName }) &&
    !isSubagentToolCall({ name: canonicalToolName })
  ) {
    return;
  }
  const spawn = extractAcpSubagentSpawnResult(event.tool.output);
  if (!spawn?.transcriptPath) return;
  const existing = subagents.get(spawn.conversationId);
  if (existing) {
    if (!existing.transcriptPath) existing.transcriptPath = spawn.transcriptPath;
    return;
  }
  subagents.set(spawn.conversationId, {
    id: spawn.conversationId,
    ...(at ? { startedAt: at } : {}),
    ...(fallbackModel ? { model: fallbackModel } : {}),
    transcriptPath: spawn.transcriptPath,
    usageIncludedInParent: false,
    terminal: false,
    hasJournalUsage: false,
    deltas: [],
  });
}

function stepToJournalUsage(
  child: TrackedJournalSubagent,
  step: AntigravityTranscriptStepUsage,
  fallbackModel: string | undefined,
): NativeJournalSubagentUsage {
  const model = step.model ?? fallbackModel;
  // Preserve only the step's genuine timestamp; never invent a guessed run-window timestamp.
  return {
    id: child.id,
    ...(step.at ? { at: step.at } : {}),
    ...(model ? { model } : {}),
    tokens: {
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      totalTokens: step.totalTokens,
      ...(step.cacheReadTokens > 0 ? { cachedReadTokens: step.cacheReadTokens } : {}),
      ...(step.cacheWriteTokens > 0 ? { cachedWriteTokens: step.cacheWriteTokens } : {}),
      ...(step.reasoningTokens > 0 ? { thoughtTokens: step.reasoningTokens } : {}),
    },
    ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
    usageIncludedInParent: child.usageIncludedInParent ?? false,
    ...(child.transcriptPath ? { transcriptPath: child.transcriptPath } : {}),
  };
}

function summaryRemainingDelta(
  child: TrackedJournalSubagent,
  summary: AntigravityTranscriptSummary,
  fallbackModel: string | undefined,
): NativeJournalSubagentUsage | undefined {
  const summaryTokens: NativeTurnTokens = {
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    totalTokens: summary.totalTokens,
    ...(summary.cacheReadTokens > 0 ? { cachedReadTokens: summary.cacheReadTokens } : {}),
    ...(summary.cacheWriteTokens > 0 ? { cachedWriteTokens: summary.cacheWriteTokens } : {}),
    ...(summary.reasoningTokens > 0 ? { thoughtTokens: summary.reasoningTokens } : {}),
  };
  const remaining = diffNativeTurnTokens(summaryTokens, child.lastCumulative);
  if (!remaining) return undefined;
  const remainingCost =
    summary.costUsd !== undefined && child.lastCostUsd !== undefined
      ? Math.max(0, summary.costUsd - child.lastCostUsd)
      : !child.hasJournalUsage
        ? summary.costUsd
        : undefined;
  const model = summary.model ?? child.model ?? fallbackModel;
  return {
    id: child.id,
    ...(summary.latestAt ? { at: summary.latestAt } : {}),
    ...(model ? { model } : {}),
    tokens: remaining,
    ...(remainingCost !== undefined ? { costUsd: remainingCost } : {}),
    usageIncludedInParent: child.usageIncludedInParent ?? false,
    ...(child.transcriptPath ? { transcriptPath: child.transcriptPath } : {}),
  };
}

export async function resolvePendingSubagentTranscripts(
  subagents: Map<string, TrackedJournalSubagent>,
  fallbackModel: string | undefined,
  allowedTranscriptRoots?: readonly string[],
): Promise<NativeJournalSubagentUsage[]> {
  const results: NativeJournalSubagentUsage[] = [];
  for (const child of subagents.values()) {
    if (child.transcriptPath && child.usageIncludedInParent !== true) {
      const summary = await readAntigravityTranscriptSummary(
        child.transcriptPath,
        allowedTranscriptRoots,
        child.id,
      );
      const journalTotal = child.lastCumulative?.totalTokens ?? 0;
      const transcriptAuthoritative =
        summary?.hasUsage &&
        summary.steps.length > 0 &&
        (summary.status === 'completed' ||
          summary.status === 'failed' ||
          summary.totalTokens >= journalTotal);
      if (transcriptAuthoritative) {
        const model = summary.model ?? child.model ?? fallbackModel;
        for (const step of summary.steps) {
          results.push(stepToJournalUsage(child, step, model));
        }
        continue;
      }
      results.push(...child.deltas);
      if (!child.terminal && summary?.hasUsage) {
        const delta = summaryRemainingDelta(child, summary, fallbackModel);
        if (delta) results.push(delta);
      }
      continue;
    }
    results.push(...child.deltas);
  }
  return results;
}

export function buildSubagentTokenSamples(
  subagents: readonly NativeJournalSubagentUsage[] | undefined,
  journalModel: string | undefined,
): TokenSample[] {
  return (subagents ?? []).flatMap((child) => {
    if (child.usageIncludedInParent === true || !child.tokens || !child.at) return [];
    const model = child.model ?? journalModel;
    const childCost =
      child.costUsd ??
      (model ? geminiReferenceCostUsd(model, child.tokens, child.at) : null) ??
      (model
        ? (estimateNativeSessionCostUsd(
            model,
            {
              inputTokens: child.tokens.inputTokens,
              outputTokens: child.tokens.outputTokens,
              cacheReadTokens: child.tokens.cachedReadTokens ?? 0,
              cacheWriteTokens: child.tokens.cachedWriteTokens ?? 0,
            },
            child.at,
          ) ?? null)
        : null);
    return [{ at: child.at, tokens: child.tokens.totalTokens, costUsd: childCost }];
  });
}
