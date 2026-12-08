import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const TICKS_PER_USD = 1e10;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function ticksToUsd(ticks) {
  return Number((ticks / TICKS_PER_USD).toFixed(10));
}

function emptyTotals(model = 'unknown') {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation: 0,
    cache_read: 0,
    reasoning_output_tokens: 0,
    turns: 0,
    model,
    total_tokens: 0,
    cost_usd: null,
  };
}

function parseTimestampMs(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  return undefined;
}

function extractGrokUpdateTimestampMs(record, params) {
  const topMeta = isRecord(record._meta) ? record._meta : undefined;
  const paramsMeta = isRecord(params._meta) ? params._meta : undefined;
  const fromTopMeta = nonNegativeNumber(topMeta?.agentTimestampMs);
  if (fromTopMeta !== undefined) return fromTopMeta;
  const fromParamsMeta = nonNegativeNumber(paramsMeta?.agentTimestampMs);
  if (fromParamsMeta !== undefined) return fromParamsMeta;
  const fromUs = nonNegativeNumber(record.timestamp_us);
  if (fromUs !== undefined) return Math.floor(fromUs / 1000);
  return parseTimestampMs(record.timestamp);
}

function inUsageWindow(timestamp, window) {
  return (
    timestamp >= window.startedAt &&
    (window.completedAt === undefined || timestamp <= window.completedAt)
  );
}

function accumulateModelUsage(modelMap, rawModelUsage, turnPartial) {
  if (!isRecord(rawModelUsage)) return;
  for (const [rawModelId, rawEntry] of Object.entries(rawModelUsage)) {
    const modelId = rawModelId.trim();
    if (!modelId || !isRecord(rawEntry)) continue;
    let acc = modelMap.get(modelId);
    if (!acc) {
      acc = {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreation: 0,
        cacheRead: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
        modelCalls: 0,
        hasModelCalls: false,
        completeTicks: 0,
        reportedTicks: 0,
        hasReportedCost: false,
        completeCost: true,
      };
      modelMap.set(modelId, acc);
    }
    const input = nonNegativeNumber(rawEntry.inputTokens) ?? 0;
    const output = nonNegativeNumber(rawEntry.outputTokens) ?? 0;
    const total = nonNegativeNumber(rawEntry.totalTokens) ?? input + output;
    acc.inputTokens += input;
    acc.outputTokens += output;
    acc.cacheCreation += nonNegativeNumber(rawEntry.cacheCreationTokens) ?? 0;
    acc.cacheRead += nonNegativeNumber(rawEntry.cachedReadTokens) ?? 0;
    acc.reasoningOutputTokens += nonNegativeNumber(rawEntry.reasoningTokens) ?? 0;
    acc.totalTokens += total;
    const calls = nonNegativeNumber(rawEntry.modelCalls);
    if (calls !== undefined) {
      acc.modelCalls += calls;
      acc.hasModelCalls = true;
    }
    const entryPartial =
      turnPartial || rawEntry.costIsPartial === true || rawEntry.usageIsIncomplete === true;
    const ticks = nonNegativeNumber(rawEntry.costUsdTicks);
    if (ticks !== undefined) {
      acc.reportedTicks += ticks;
      acc.hasReportedCost = true;
      if (!entryPartial) acc.completeTicks += ticks;
      else acc.completeCost = false;
    } else if (total > 0 || entryPartial) {
      acc.completeCost = false;
    }
  }
}

function finalizeModelUsage(modelMap) {
  if (!modelMap.size) return undefined;
  const result = {};
  for (const modelId of [...modelMap.keys()].sort()) {
    const acc = modelMap.get(modelId);
    result[modelId] = {
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheCreation: acc.cacheCreation,
      cacheRead: acc.cacheRead,
      reasoningOutputTokens: acc.reasoningOutputTokens,
      totalTokens: acc.totalTokens,
      ...(acc.hasModelCalls ? { modelCalls: acc.modelCalls } : {}),
      costUsd: acc.completeCost && acc.hasReportedCost ? ticksToUsd(acc.completeTicks) : null,
      ...(acc.hasReportedCost ? { providerReportedCostUsd: ticksToUsd(acc.reportedTicks) } : {}),
    };
  }
  return result;
}

function dominantModel(modelUsage, fallbackModel) {
  if (!modelUsage) return fallbackModel;
  const entries = Object.entries(modelUsage);
  if (!entries.length) return fallbackModel;
  entries.sort(([idA, a], [idB, b]) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    const costA = a.costUsd ?? a.providerReportedCostUsd ?? 0;
    const costB = b.costUsd ?? b.providerReportedCostUsd ?? 0;
    if (costB !== costA) return costB - costA;
    const callsA = a.modelCalls ?? 0;
    const callsB = b.modelCalls ?? 0;
    if (callsB !== callsA) return callsB - callsA;
    return idA.localeCompare(idB);
  });
  return entries[0][0];
}

function extractGrokTurnCompleted(record) {
  if (!isRecord(record) || record.method !== '_x.ai/session/update') return null;
  const params = isRecord(record.params) ? record.params : undefined;
  const update = isRecord(params?.update) ? params.update : undefined;
  if (!update || update.sessionUpdate !== 'turn_completed') return null;
  const usage = isRecord(update.usage) ? update.usage : undefined;
  if (!usage) return null;
  const paramsMeta = isRecord(params._meta) ? params._meta : undefined;
  const eventId =
    typeof paramsMeta?.eventId === 'string' && paramsMeta.eventId ? paramsMeta.eventId : undefined;
  return { params, usage, eventId };
}

function partialCostReason(costIsPartial, usageIsIncomplete, missingTicks) {
  if (costIsPartial) return 'Grok reported partial cost (costIsPartial=true)';
  if (usageIsIncomplete) return 'Grok reported incomplete usage (usageIsIncomplete=true)';
  return missingTicks ? 'Grok turn did not report costUsdTicks' : undefined;
}

function applyGrokTurnUsage(state, usage) {
  const input = nonNegativeNumber(usage.inputTokens) ?? 0;
  const output = nonNegativeNumber(usage.outputTokens) ?? 0;
  const total = nonNegativeNumber(usage.totalTokens) ?? input + output;
  const { totals } = state;
  totals.turns += 1;
  totals.input_tokens += input;
  totals.output_tokens += output;
  totals.cache_creation += nonNegativeNumber(usage.cacheCreationTokens) ?? 0;
  totals.cache_read += nonNegativeNumber(usage.cachedReadTokens) ?? 0;
  totals.reasoning_output_tokens += nonNegativeNumber(usage.reasoningTokens) ?? 0;
  totals.total_tokens += total;

  const costIsPartial = usage.costIsPartial === true;
  const usageIsIncomplete = usage.usageIsIncomplete === true;
  const turnPartial = costIsPartial || usageIsIncomplete;
  const ticks = nonNegativeNumber(usage.costUsdTicks);
  if (ticks !== undefined) {
    state.reportedTicks += ticks;
    state.hasReportedCost = true;
    if (!turnPartial) {
      state.completeTicks += ticks;
    } else {
      state.completeCost = false;
      state.costReason ??= partialCostReason(costIsPartial, usageIsIncomplete, false);
    }
  } else if (total > 0 || turnPartial) {
    state.completeCost = false;
    state.costReason ??= partialCostReason(costIsPartial, usageIsIncomplete, true);
  }
  accumulateModelUsage(state.modelMap, usage.modelUsage, turnPartial);
}

async function summarizeGrokUpdates(updatesPath, fallbackModel, window) {
  let content;
  try {
    content = await readFile(updatesPath, 'utf-8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null;
    throw error;
  }

  const state = {
    totals: emptyTotals(fallbackModel),
    modelMap: new Map(),
    completeTicks: 0,
    reportedTicks: 0,
    hasReportedCost: false,
    completeCost: true,
    costReason: undefined,
  };
  const seenEventIds = new Set();
  let sawTurnCompletedUsage = false;

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      // Grok may still be appending to updates.jsonl; ignore partial/truncated trailing JSON lines.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const turn = extractGrokTurnCompleted(record);
    if (!turn) continue;
    sawTurnCompletedUsage = true;
    if (turn.eventId) {
      if (seenEventIds.has(turn.eventId)) continue;
      seenEventIds.add(turn.eventId);
    }
    if (window) {
      const timestamp = extractGrokUpdateTimestampMs(record, turn.params);
      if (timestamp === undefined) {
        throw new Error('Run usage requires timestamped transcript usage records');
      }
      if (!inUsageWindow(timestamp, window)) continue;
    }
    applyGrokTurnUsage(state, turn.usage);
  }

  if (!sawTurnCompletedUsage) return null;

  const { totals } = state;
  const modelUsage = finalizeModelUsage(state.modelMap);
  totals.model = dominantModel(modelUsage, fallbackModel);
  if (modelUsage) totals.model_usage = modelUsage;
  if (state.hasReportedCost) totals.provider_reported_cost_usd = ticksToUsd(state.reportedTicks);
  if (state.completeCost && (state.hasReportedCost || totals.turns === 0)) {
    totals.cost_usd = ticksToUsd(state.completeTicks);
  } else if (!state.completeCost) {
    totals.cost_usd = null;
    totals.cost_reason = state.costReason ?? 'Grok reported partial or incomplete cost';
  }
  return totals;
}

async function summarizeGrokUnifiedLog(home, sessionId, fallbackModel, window) {
  const totals = emptyTotals(fallbackModel);
  const logsPath = path.join(home, '.grok', 'logs', 'unified.jsonl');
  let logsContent;
  try {
    logsContent = await readFile(logsPath, 'utf-8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      throw new Error(`ERROR: Grok unified log not found at ${logsPath}`);
    }
    throw error;
  }

  for (const line of logsContent.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isRecord(obj) || obj.sid !== sessionId || obj.msg !== 'shell.turn.inference_done') {
      continue;
    }
    if (window) {
      const timestamp = parseTimestampMs(obj.ts);
      if (timestamp === undefined) {
        throw new Error('Run usage requires timestamped transcript usage records');
      }
      if (!inUsageWindow(timestamp, window)) continue;
    }
    const ctx = isRecord(obj.ctx) ? obj.ctx : {};
    totals.turns += 1;
    totals.input_tokens += nonNegativeNumber(ctx.prompt_tokens) ?? 0;
    totals.output_tokens += nonNegativeNumber(ctx.completion_tokens) ?? 0;
    totals.cache_read += nonNegativeNumber(ctx.cached_prompt_tokens) ?? 0;
    totals.reasoning_output_tokens += nonNegativeNumber(ctx.reasoning_tokens) ?? 0;
  }

  if (totals.turns === 0 && !window) {
    throw new Error(`ERROR: No Grok inference usage found for session ${sessionId}`);
  }

  // Grok reports cached_prompt_tokens/reasoning_tokens as detail fields inside
  // prompt_tokens/completion_tokens, so total is prompt + completion only.
  totals.total_tokens = totals.input_tokens + totals.output_tokens;
  return totals;
}

export async function summarizeGrokSession(sessionPath, home, window) {
  let isDir = false;
  try {
    isDir = (await stat(sessionPath)).isDirectory();
  } catch (error) {
    // Fall through — treat missing/non-stat-able path as a file path so summary.json lookup reports it.
    if (!(isRecord(error) && error.code === 'ENOENT')) throw error;
  }
  const sessionDir = isDir ? sessionPath : path.dirname(sessionPath);
  const summaryPath = path.join(sessionDir, 'summary.json');

  let summaryText;
  try {
    summaryText = await readFile(summaryPath, 'utf-8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      throw new Error(`ERROR: Grok session summary not found at ${summaryPath}`);
    }
    throw error;
  }
  const summary = JSON.parse(summaryText);
  const info = isRecord(summary.info) ? summary.info : {};
  const sessionId = typeof info.id === 'string' && info.id ? info.id : path.basename(sessionDir);
  const fallbackModel =
    typeof summary.current_model_id === 'string' && summary.current_model_id
      ? summary.current_model_id
      : 'unknown';

  const fromUpdates = await summarizeGrokUpdates(
    path.join(sessionDir, 'updates.jsonl'),
    fallbackModel,
    window,
  );
  if (fromUpdates) return fromUpdates;
  return summarizeGrokUnifiedLog(home, sessionId, fallbackModel, window);
}

function diffOptionalCount(cur, prev) {
  return cur !== undefined ? cur - (prev ?? 0) : undefined;
}

function diffOptionalUsd(cur, prev) {
  if (cur == null || (prev !== undefined && prev == null)) return undefined;
  return Number((cur - (prev ?? 0)).toFixed(10));
}

function diffSingleModelEntry(cur, prev) {
  const cacheCreation = diffOptionalCount(cur.cacheCreation, prev?.cacheCreation);
  const cacheRead = diffOptionalCount(cur.cacheRead, prev?.cacheRead);
  const reasoningOutputTokens = diffOptionalCount(
    cur.reasoningOutputTokens,
    prev?.reasoningOutputTokens,
  );
  const modelCalls = diffOptionalCount(cur.modelCalls, prev?.modelCalls);
  const costUsd = diffOptionalUsd(cur.costUsd, prev?.costUsd) ?? null;
  const providerReportedCostUsd = diffOptionalUsd(
    cur.providerReportedCostUsd,
    prev?.providerReportedCostUsd,
  );
  return {
    inputTokens: cur.inputTokens - (prev?.inputTokens ?? 0),
    outputTokens: cur.outputTokens - (prev?.outputTokens ?? 0),
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    totalTokens: cur.totalTokens - (prev?.totalTokens ?? 0),
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    costUsd,
    ...(providerReportedCostUsd !== undefined ? { providerReportedCostUsd } : {}),
  };
}

export function diffModelUsage(current, base) {
  if (!current) return undefined;
  const diff = {};
  for (const modelId of Object.keys(current).sort()) {
    diff[modelId] = diffSingleModelEntry(current[modelId], base?.[modelId]);
  }
  return Object.keys(diff).length ? diff : undefined;
}
