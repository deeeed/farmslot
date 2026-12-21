import { mergeToolUsage, type ToolUsage } from '@farmslot/agent-runtime/tool-usage';
import {
  primaryRoleForFlow,
  type Run,
  type RunnerSessionUsage,
  type SessionModelUsage,
  type SessionToolUsage,
} from '@farmslot/protocol';

import { REMOTE_USAGE_DETAIL_NOTE } from '../runners/native-session-usage-command.js';

function parseNumberLine(lines: string[], prefix: string): number | null {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (!line) return null;
  const n = Number.parseFloat(line.split('=')[1] ?? '');
  return Number.isFinite(n) ? n : null;
}

function parseStringLine(lines: string[], prefix: string): string | null {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (!line) return null;
  const value = line.slice(prefix.length).trim();
  return value && value !== 'unknown' ? value : null;
}

/** The accounting module's `tool_usage=` JSON line; absent from older node modules. */
function parseToolUsage(lines: string[]): Pick<RunnerSessionUsage, 'toolUsage' | 'toolUsageError'> {
  const error = parseStringLine(lines, 'tool_usage_error=');
  if (error) return { toolUsageError: error };
  const line = lines.find((candidate) => candidate.startsWith('tool_usage='));
  if (!line) return {};
  const value: unknown = JSON.parse(line.slice('tool_usage='.length));
  if (
    !value ||
    typeof value !== 'object' ||
    !('toolCalls' in value) ||
    typeof value.toolCalls !== 'number' ||
    !('steps' in value) ||
    !Array.isArray(value.steps)
  )
    return { toolUsageError: 'Accounting returned malformed tool usage' };
  return { toolUsage: value as SessionToolUsage };
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseModelUsageEntry(value: unknown): SessionModelUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const inputTokens = finiteNonNegative(row.inputTokens);
  const outputTokens = finiteNonNegative(row.outputTokens);
  const totalTokens = finiteNonNegative(row.totalTokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined)
    return null;
  const cacheCreation = finiteNonNegative(row.cacheCreation);
  const cacheRead = finiteNonNegative(row.cacheRead);
  const reasoningOutputTokens = finiteNonNegative(row.reasoningOutputTokens);
  const modelCalls = finiteNonNegative(row.modelCalls);
  const costUsd = row.costUsd === null ? null : finiteNonNegative(row.costUsd);
  const providerReportedCostUsd = finiteNonNegative(row.providerReportedCostUsd);
  return {
    inputTokens,
    outputTokens,
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    totalTokens,
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(providerReportedCostUsd !== undefined ? { providerReportedCostUsd } : {}),
  };
}

/** The accounting module's `model_usage=` JSON line; absent when runner omits per-model stats. */
function parseModelUsage(lines: string[]): Pick<RunnerSessionUsage, 'modelUsage'> {
  const line = lines.find((candidate) => candidate.startsWith('model_usage='));
  if (!line) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice('model_usage='.length));
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const modelUsage: Record<string, SessionModelUsage> = {};
  for (const [modelId, entry] of Object.entries(raw)) {
    const trimmed = modelId.trim();
    if (!trimmed) continue;
    const parsed = parseModelUsageEntry(entry);
    if (parsed) modelUsage[trimmed] = parsed;
  }
  return Object.keys(modelUsage).length ? { modelUsage } : {};
}

/** Merges per-model usage maps across sessions when every session reported one. */
export function mergeModelUsage(
  usages: readonly RunnerSessionUsage[],
): Record<string, SessionModelUsage> | undefined {
  if (!usages.length || !usages.every((usage) => usage.modelUsage)) return undefined;
  const merged = new Map<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cacheCreation?: number;
      cacheRead?: number;
      reasoningOutputTokens?: number;
      totalTokens: number;
      modelCalls?: number;
      costUsd: number | null;
      providerReportedCostUsd?: number;
    }
  >();
  for (const usage of usages) {
    for (const [modelId, entry] of Object.entries(usage.modelUsage ?? {})) {
      const existing = merged.get(modelId);
      if (!existing) {
        merged.set(modelId, { ...entry, costUsd: entry.costUsd ?? null });
        continue;
      }
      existing.inputTokens += entry.inputTokens;
      existing.outputTokens += entry.outputTokens;
      if (entry.cacheCreation !== undefined)
        existing.cacheCreation = (existing.cacheCreation ?? 0) + entry.cacheCreation;
      if (entry.cacheRead !== undefined)
        existing.cacheRead = (existing.cacheRead ?? 0) + entry.cacheRead;
      if (entry.reasoningOutputTokens !== undefined)
        existing.reasoningOutputTokens =
          (existing.reasoningOutputTokens ?? 0) + entry.reasoningOutputTokens;
      existing.totalTokens += entry.totalTokens;
      if (entry.modelCalls !== undefined)
        existing.modelCalls = (existing.modelCalls ?? 0) + entry.modelCalls;
      existing.costUsd =
        existing.costUsd != null && entry.costUsd != null
          ? Number((existing.costUsd + entry.costUsd).toFixed(10))
          : null;
      if (entry.providerReportedCostUsd !== undefined) {
        existing.providerReportedCostUsd = Number(
          ((existing.providerReportedCostUsd ?? 0) + entry.providerReportedCostUsd).toFixed(10),
        );
      }
    }
  }
  if (!merged.size) return undefined;
  return Object.fromEntries([...merged.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/** Turns interrupted before their usage arrived: the measured cost is a lower bound. */
function unmeteredTurnsGap(turns: number): string {
  return `Cost excludes ${turns} interrupted turn${turns === 1 ? '' : 's'} whose usage was never reported`;
}

function unmeteredTurns(turns: number, otherGaps: string[]): Partial<RunnerSessionUsage> {
  const captureGaps = turns ? [...otherGaps, unmeteredTurnsGap(turns)] : otherGaps;
  return {
    ...(captureGaps.length ? { captureGaps } : {}),
    ...(turns ? { unmeteredTurns: turns } : {}),
  };
}

export function parseSessionUsageOutput(
  stdout: string,
  seed: Pick<
    RunnerSessionUsage,
    'runner' | 'runnerSessionId' | 'runnerSessionPath' | 'pricingScope'
  > = {},
): RunnerSessionUsage {
  const lines = stdout.split('\n');
  const providerReportedCostUsd = parseNumberLine(lines, 'provider_reported_cost_usd=');
  const toolUsage = parseToolUsage(lines);
  // Pi's default breakdown contains SDK amounts without verified pricing provenance.
  if (seed.pricingScope === 'remote-tmux-pi' && toolUsage.toolUsage) {
    for (const step of toolUsage.toolUsage.steps) {
      if (step && typeof step === 'object') step.costUsd = null;
    }
  }
  return {
    ...seed,
    actualModel: parseStringLine(lines, 'model='),
    turns: parseNumberLine(lines, 'turns='),
    inputTokens: parseNumberLine(lines, 'input_tokens='),
    outputTokens: parseNumberLine(lines, 'output_tokens='),
    cacheCreation: parseNumberLine(lines, 'cache_creation='),
    cacheRead: parseNumberLine(lines, 'cache_read='),
    reasoningOutputTokens: parseNumberLine(lines, 'reasoning_output_tokens='),
    totalTokens: parseNumberLine(lines, 'total_tokens='),
    costUsd: parseNumberLine(lines, 'cost_usd='),
    ...(providerReportedCostUsd === null ? {} : { providerReportedCostUsd }),
    ...parseModelUsage(lines),
    ...(parseStringLine(lines, 'cost_reason=')
      ? { costStatus: 'unpriced', costReason: parseStringLine(lines, 'cost_reason=') ?? undefined }
      : {}),
    ...toolUsage,
    ...unmeteredTurns(
      parseNumberLine(lines, 'unmetered_turns=') ?? 0,
      lines.includes('receipt_detail_limited=yes') ? [REMOTE_USAGE_DETAIL_NOTE] : [],
    ),
    measuredAt: new Date().toISOString(),
    source: 'runner-transcript',
    scope: 'session-total',
  };
}

export function unavailableRunnerSessionUsage({
  runner,
  runnerSessionId,
  runnerSessionPath,
  error,
}: {
  runner?: string | null;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  error: string;
}): RunnerSessionUsage {
  return {
    runner: runner ?? null,
    runnerSessionId: runnerSessionId ?? null,
    runnerSessionPath: runnerSessionPath ?? null,
    measuredAt: new Date().toISOString(),
    source: 'unavailable',
    error,
  };
}

/** The same metric mapping feeds completion capture and historical read projection. */
export function runnerUsageMetrics(usage: RunnerSessionUsage): Partial<Run['metrics']> {
  return {
    ...(usage.actualModel ? { actualModel: usage.actualModel } : {}),
    ...(usage.turns != null ? { sessionTurns: usage.turns } : {}),
    ...(usage.inputTokens != null ? { sessionInputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens != null ? { sessionOutputTokens: usage.outputTokens } : {}),
    ...(usage.totalTokens != null ? { sessionTotalTokens: usage.totalTokens } : {}),
    ...(usage.cacheCreation != null ? { sessionCacheCreation: usage.cacheCreation } : {}),
    ...(usage.cacheRead != null ? { sessionCacheRead: usage.cacheRead } : {}),
    ...(usage.costUsd != null ? { costEstimate: usage.costUsd } : {}),
    ...(usage.toolUsage ? { sessionToolCalls: usage.toolUsage.toolCalls } : {}),
    ...(usage.toolUsage?.toolCallsBeforeFirstMark != null
      ? { sessionToolCallsBeforeFirstMark: usage.toolUsage.toolCallsBeforeFirstMark }
      : {}),
  };
}

export interface ReviewGenerationDelta {
  costUsd: number | null;
  turns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreation: number | null;
  cacheRead: number | null;
  totalTokens: number | null;
}

export type SessionUsageNumbers = Partial<ReviewGenerationDelta>;

function roundCostDelta(value: number): number {
  return Number(value.toFixed(10));
}

export function reviewUsageDelta(
  current: number | null | undefined,
  prior: number | null | undefined,
  roundCost = false,
): number | null {
  if (current == null || prior == null || current < prior) return null;
  const delta = current - prior;
  return roundCost ? roundCostDelta(delta) : delta;
}

export function computeReviewGenerationDelta(
  current: SessionUsageNumbers,
  prior: SessionUsageNumbers,
): ReviewGenerationDelta {
  return {
    costUsd: reviewUsageDelta(current.costUsd, prior.costUsd, true),
    turns: reviewUsageDelta(current.turns, prior.turns),
    inputTokens: reviewUsageDelta(current.inputTokens, prior.inputTokens),
    outputTokens: reviewUsageDelta(current.outputTokens, prior.outputTokens),
    cacheCreation: reviewUsageDelta(current.cacheCreation, prior.cacheCreation),
    cacheRead: reviewUsageDelta(current.cacheRead, prior.cacheRead),
    totalTokens: reviewUsageDelta(current.totalTokens, prior.totalTokens),
  };
}

function receiptToUsageNumbers(receipt: RunnerSessionUsage): ReviewGenerationDelta {
  return {
    costUsd: receipt.costUsd ?? null,
    turns: receipt.turns ?? null,
    inputTokens: receipt.inputTokens ?? null,
    outputTokens: receipt.outputTokens ?? null,
    cacheCreation: receipt.cacheCreation ?? null,
    cacheRead: receipt.cacheRead ?? null,
    totalTokens: receipt.totalTokens ?? null,
  };
}

function expectedPriorSessionId(
  current?: Pick<Run, 'agentContexts' | 'repeatReviewContext' | 'reviewResult' | 'metrics'>,
): string | null {
  return (
    current?.repeatReviewContext?.session?.priorSessionId ??
    current?.reviewResult?.session?.priorSessionId ??
    current?.agentContexts?.find((entry) => entry.role === 'review')?.runnerSessionId ??
    current?.metrics.runnerSessionId ??
    null
  );
}

function legacyPriorMetricsTotal(metrics: Run['metrics']): ReviewGenerationDelta | null {
  if (metrics.sessionUsageScope === 'review-generation-delta') return null;
  const legacyTotal: ReviewGenerationDelta = {
    costUsd: metrics.costEstimate ?? null,
    turns: metrics.sessionTurns ?? null,
    inputTokens: metrics.sessionInputTokens ?? null,
    outputTokens: metrics.sessionOutputTokens ?? null,
    cacheCreation: metrics.sessionCacheCreation ?? null,
    cacheRead: metrics.sessionCacheRead ?? null,
    totalTokens: metrics.sessionTotalTokens ?? null,
  };
  return Object.values(legacyTotal).some((value) => value !== null) ? legacyTotal : null;
}

/** Extract the cumulative session-total baseline from a prior generation for warm subtraction. */
export function extractPriorReviewSessionTotal(
  prior: Run,
  current?: Pick<Run, 'agentContexts' | 'repeatReviewContext' | 'reviewResult' | 'metrics'>,
): SessionUsageNumbers | null {
  const chainTotal = prior.metrics.reviewChainUsageTotal;
  if (chainTotal && chainTotal.source !== 'unavailable' && !chainTotal.error) return chainTotal;
  const sessionId = expectedPriorSessionId(current);
  const sessionReceipts = (prior.sessionUsage ?? []).filter(
    (row) => row.source !== 'unavailable' && !row.error && row.scope !== 'run-delta',
  );
  const matchedReceipt =
    (sessionId ? sessionReceipts.find((row) => row.runnerSessionId === sessionId) : undefined) ??
    sessionReceipts.find((row) => row.role === 'review');
  return matchedReceipt
    ? receiptToUsageNumbers(matchedReceipt)
    : legacyPriorMetricsTotal(prior.metrics);
}

/** Resolve the prior generation's cumulative session baseline when a warm review resumes it. */
export async function resolvePriorReviewSessionTotal(
  run: Run,
  loadRun: (id: string) => Run | undefined | Promise<Run | undefined>,
): Promise<SessionUsageNumbers | null> {
  const priorRunId =
    run.repeatReviewContext?.priorRunId ?? run.reviewResult?.session?.priorRunId ?? null;
  if (!priorRunId) return null;
  const prior = await loadRun(priorRunId);
  return prior ? extractPriorReviewSessionTotal(prior, run) : null;
}

/** Static reviews project a verified per-run receipt; warm cumulative totals record delta + total. */
export function workspaceUsageMetrics(
  run: Run,
  priorSessionTotal?: SessionUsageNumbers | null,
): Run['metrics'] {
  if (!run.reviewWorkspace || run.slotId) return run.metrics;
  const context = run.agentContexts?.find(
    (entry) => entry.role === primaryRoleForFlow(run.flowType),
  );
  if (!context) return run.metrics;
  const receipt = run.sessionUsage?.find(
    (row) =>
      row.runner === context.runner &&
      row.runnerSessionId &&
      row.runnerSessionId === context.runnerSessionId,
  );
  if (!receipt) return run.metrics;
  const chainSessionTotal = usesReviewChainSessionTotal(run);
  if (chainSessionTotal && receipt.scope !== 'run-delta') {
    if (receipt.source === 'unavailable' || receipt.error) {
      return { ...run.metrics, sessionUsageError: receipt.error };
    }
    const base: Run['metrics'] = {
      ...run.metrics,
      runnerSessionId: receipt.runnerSessionId ?? null,
      runnerSessionPath: receipt.runnerSessionPath ?? null,
      ...(receipt.actualModel ? { actualModel: receipt.actualModel } : {}),
      reviewChainUsageTotal: receipt,
      sessionUsageError: receipt.error,
    };
    if (!priorSessionTotal) {
      return {
        ...base,
        sessionUsageScope: 'review-chain-total',
      };
    }
    const delta = computeReviewGenerationDelta(receipt, priorSessionTotal);
    return {
      ...base,
      ...runnerUsageMetrics({ ...receipt, ...delta, toolUsage: undefined }),
      ...(delta.costUsd == null ? { costEstimate: undefined } : {}),
      sessionUsageScope: 'review-generation-delta',
    };
  }
  return {
    ...run.metrics,
    runnerSessionId: receipt.runnerSessionId ?? null,
    runnerSessionPath: receipt.runnerSessionPath ?? null,
    ...runnerUsageMetrics(receipt),
    ...(run.flowType === 'review-pr' &&
    !chainSessionTotal &&
    receipt.source !== 'unavailable' &&
    !receipt.error
      ? { reviewChainUsageTotal: receipt }
      : {}),
    // A successful remote Pi measurement supersedes an earlier unsafe estimate.
    ...(receipt.pricingScope === 'remote-tmux-pi' &&
    receipt.source === 'runner-transcript' &&
    !receipt.error &&
    receipt.costStatus === 'unpriced'
      ? { costEstimate: undefined }
      : {}),
    ...(chainSessionTotal ? { sessionUsageScope: 'review-generation-delta' } : {}),
    sessionUsageError: receipt.error,
  };
}

/** A retained transcript spans review generations, so its total is not a per-run metric. */
export function usesReviewChainSessionTotal(run: Pick<Run, 'repeatReviewContext'>): boolean {
  const continuity = run.repeatReviewContext?.session?.continuity;
  return continuity === 'resumed' || continuity === 'resume-unconfirmed';
}

export function remoteReceiptDetailLimited(usage: RunnerSessionUsage): boolean {
  return usage.captureGaps?.includes(REMOTE_USAGE_DETAIL_NOTE) ?? false;
}

/** Sums the sessions' tool usage only when every session reported it. */
export function totalToolUsage(usages: RunnerSessionUsage[]): ToolUsage | null {
  const counted = usages.map((usage) => usage.toolUsage);
  if (!counted.every((usage) => usage !== undefined)) return null;
  const combined = mergeToolUsage(counted);
  if (
    combined &&
    usages.some((usage) => remoteReceiptDetailLimited(usage) && !usage.toolUsage?.steps.length)
  )
    return {
      ...combined,
      steps: [],
      toolCallsBeforeFirstMark: null,
      stepsUnavailable: REMOTE_USAGE_DETAIL_NOTE,
    };
  return combined;
}

/** Rolls up measured worker session receipts into a single run-level summary. */
export function combineWorkerSessionUsages(usages: RunnerSessionUsage[]): RunnerSessionUsage {
  const total = (field: keyof RunnerSessionUsage): number | null => {
    const values = usages.map((usage) => usage[field]);
    return values.every((value) => typeof value === 'number')
      ? values.reduce((sum, value) => sum + value, 0)
      : null;
  };
  const cost = total('costUsd');
  const reportedCharges = usages.flatMap((usage) =>
    usage.providerReportedCostUsd === undefined ? [] : [usage.providerReportedCostUsd],
  );
  const toolUsage = totalToolUsage(usages);
  const unmetered = usages.reduce((sum, usage) => sum + (usage.unmeteredTurns ?? 0), 0);
  // The turns are counted across sessions and noted once, instead of each session's own note.
  const otherGaps = usages.flatMap(({ captureGaps = [], unmeteredTurns: turns }) =>
    captureGaps.filter((gap) => !turns || gap !== unmeteredTurnsGap(turns)),
  );
  return {
    ...usages[0],
    ...unmeteredTurns(unmetered, [...new Set(otherGaps)]),
    modelUsage: mergeModelUsage(usages),
    toolUsage: toolUsage ?? undefined,
    toolUsageError: toolUsage
      ? undefined
      : usages.find((usage) => usage.toolUsageError)?.toolUsageError,
    turns: total('turns'),
    inputTokens: total('inputTokens'),
    outputTokens: total('outputTokens'),
    cacheCreation: total('cacheCreation'),
    cacheRead: total('cacheRead'),
    totalTokens: total('totalTokens'),
    costUsd: cost == null ? null : Number(cost.toFixed(10)),
    providerReportedCostUsd: reportedCharges.length
      ? Number(reportedCharges.reduce((sum, charge) => sum + charge, 0).toFixed(10))
      : undefined,
    costStatus: cost == null ? 'unpriced' : 'estimated',
    costReason:
      cost == null ? usages.find((usage) => usage.costUsd == null)?.costReason : undefined,
  };
}
