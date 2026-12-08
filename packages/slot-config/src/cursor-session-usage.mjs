import { readFile } from 'node:fs/promises';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseCursorRecords(content) {
  try {
    const parsed = JSON.parse(content);
    if (isRecord(parsed)) return [parsed];
    throw new Error('JSON stdout must be an object');
  } catch (singleError) {
    const records = [];
    let firstLineError;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed)) records.push(parsed);
      } catch (lineError) {
        firstLineError ??= lineError;
      }
    }
    if (records.length > 0) return records;
    const message =
      singleError instanceof Error
        ? singleError.message
        : firstLineError instanceof Error
          ? firstLineError.message
          : String(singleError);
    throw new Error(
      `ERROR: Cursor usage requires headless --output-format json stdout: ${message}`,
    );
  }
}

function extractUsageTokens(usage) {
  const inputTokens = nonNegativeNumber(usage.inputTokens) ?? 0;
  const outputTokens = nonNegativeNumber(usage.outputTokens) ?? 0;
  const cacheRead = nonNegativeNumber(usage.cacheReadTokens) ?? 0;
  const cacheCreation = nonNegativeNumber(usage.cacheWriteTokens) ?? 0;
  const reasoningOutputTokens = nonNegativeNumber(usage.reasoningTokens) ?? 0;
  const totalTokens = nonNegativeNumber(usage.totalTokens) ?? inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cacheRead,
    cacheCreation,
    reasoningOutputTokens,
    totalTokens,
  };
}

function dominantModel(modelUsage, fallbackModel) {
  const entries = Object.entries(modelUsage);
  if (!entries.length) return fallbackModel;
  entries.sort(([idA, a], [idB, b]) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return idA.localeCompare(idB);
  });
  return entries[0][0];
}

function buildSingleUsageTotals(usage, model, turns, estimateCostUsd) {
  const tokens = extractUsageTokens(usage);
  const estimated =
    model !== 'unknown'
      ? estimateCostUsd(model, {
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          cacheReadTokens: tokens.cacheRead,
          cacheWriteTokens: tokens.cacheCreation,
        })
      : undefined;
  const costUsd = estimated !== undefined ? Number(estimated.toFixed(10)) : null;
  const totals = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_creation: tokens.cacheCreation,
    cache_read: tokens.cacheRead,
    reasoning_output_tokens: tokens.reasoningOutputTokens,
    turns,
    model,
    total_tokens: tokens.totalTokens,
    cost_usd: costUsd,
  };
  if (costUsd === null && model !== 'unknown' && tokens.totalTokens > 0) {
    totals.cost_reason = `No reference API price for model ${model}`;
  }
  if (model !== 'unknown') {
    totals.model_usage = {
      [model]: {
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheCreation: tokens.cacheCreation,
        cacheRead: tokens.cacheRead,
        reasoningOutputTokens: tokens.reasoningOutputTokens,
        totalTokens: tokens.totalTokens,
        modelCalls: turns,
        costUsd,
      },
    };
  }
  return totals;
}

function buildModelCallTotals(modelCalls, initModel, estimateCostUsd) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation: 0,
    cache_read: 0,
    reasoning_output_tokens: 0,
    turns: modelCalls.length,
    model: initModel ?? 'unknown',
    total_tokens: 0,
    cost_usd: null,
  };
  const perModel = new Map();

  for (const call of modelCalls) {
    const tokens = extractUsageTokens(call.usage);
    totals.input_tokens += tokens.inputTokens;
    totals.output_tokens += tokens.outputTokens;
    totals.cache_creation += tokens.cacheCreation;
    totals.cache_read += tokens.cacheRead;
    totals.reasoning_output_tokens += tokens.reasoningOutputTokens;
    totals.total_tokens += tokens.totalTokens;

    const modelId = call.model ?? initModel;
    if (!modelId) continue;
    const acc = perModel.get(modelId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreation: 0,
      cacheRead: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
      modelCalls: 0,
    };
    acc.inputTokens += tokens.inputTokens;
    acc.outputTokens += tokens.outputTokens;
    acc.cacheCreation += tokens.cacheCreation;
    acc.cacheRead += tokens.cacheRead;
    acc.reasoningOutputTokens += tokens.reasoningOutputTokens;
    acc.totalTokens += tokens.totalTokens;
    acc.modelCalls += 1;
    perModel.set(modelId, acc);
  }

  if (!perModel.size) return totals;

  const modelUsage = {};
  let totalCost = 0;
  let allPriced = true;
  let unpricedModel;

  for (const modelId of [...perModel.keys()].sort()) {
    const acc = perModel.get(modelId);
    const estimated = estimateCostUsd(modelId, {
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheRead,
      cacheWriteTokens: acc.cacheCreation,
    });
    const modelCost = estimated !== undefined ? Number(estimated.toFixed(10)) : null;
    if (modelCost !== null) {
      totalCost += modelCost;
    } else if (acc.totalTokens > 0) {
      allPriced = false;
      unpricedModel ??= modelId;
    }
    modelUsage[modelId] = { ...acc, costUsd: modelCost };
  }

  totals.model = dominantModel(modelUsage, initModel ?? 'unknown');
  totals.model_usage = modelUsage;
  if (allPriced && totals.total_tokens > 0) {
    totals.cost_usd = Number(totalCost.toFixed(10));
  } else if (unpricedModel) {
    totals.cost_reason = `No reference API price for model ${unpricedModel}`;
  }
  return totals;
}

export async function summarizeCursorSession(filePath, estimateCostUsd) {
  let content;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `ERROR: Cursor usage requires headless --output-format json stdout: ${message}`,
    );
  }

  const records = parseCursorRecords(content);
  let initModel;
  let resultRecord;
  const modelCalls = [];

  for (const record of records) {
    if (record.type === 'system' && record.subtype === 'init') {
      initModel = nonEmptyString(record.model) ?? initModel;
      continue;
    }
    if (record.type === 'usage' && record.subtype === 'model_call' && isRecord(record.usage)) {
      if (Object.keys(record.usage).length > 0) {
        modelCalls.push({
          model: nonEmptyString(record.model),
          usage: record.usage,
        });
      }
      continue;
    }
    if (record.type === 'result' || (records.length === 1 && isRecord(record.usage))) {
      resultRecord = record;
    }
  }

  const resultUsage = isRecord(resultRecord?.usage) ? resultRecord.usage : undefined;
  if (resultUsage && Object.keys(resultUsage).length > 0) {
    const model =
      nonEmptyString(resultRecord?.model) ?? initModel ?? modelCalls.at(-1)?.model ?? 'unknown';
    const turns = modelCalls.length > 0 ? modelCalls.length : 1;
    return buildSingleUsageTotals(resultUsage, model, turns, estimateCostUsd);
  }

  if (modelCalls.length > 0) {
    return buildModelCallTotals(modelCalls, initModel, estimateCostUsd);
  }

  throw new Error(
    'ERROR: Cursor transcript does not contain token usage; capture --output-format json stdout',
  );
}
