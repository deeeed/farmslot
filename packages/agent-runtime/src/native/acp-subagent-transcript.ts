import { fileURLToPath } from 'node:url';

import {
  estimateNativeSessionCostUsd,
  inferSubagentActivityFromTool,
  type NativeSessionSubagentUsage,
} from '@farmslot/protocol';

import {
  defaultAllowedTranscriptRoots,
  MAX_ANTIGRAVITY_READ_CHUNK_BYTES,
  readRangeFromVerifiedFile,
  resolveVerifiedTranscriptTarget,
} from './acp-transcript-file.js';

export { defaultAllowedTranscriptRoots, MAX_ANTIGRAVITY_READ_CHUNK_BYTES };

const MAX_POLL_CHUNKS_PER_PASS = 32;

export interface AntigravityTranscriptStepUsage {
  at?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd?: number;
}

export interface AntigravityTranscriptSummary {
  status: 'running' | 'completed' | 'failed';
  model?: string;
  latestAt?: string;
  currentActivity?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd?: number;
  hasUsage: boolean;
  steps: AntigravityTranscriptStepUsage[];
}

export interface AcpSubagentSpawnResult {
  conversationId: string;
  transcriptPath?: string;
}

export interface IncrementalTranscriptPollResult {
  changed: boolean;
  hasMore?: boolean;
  summary?: AntigravityTranscriptSummary;
}

export interface IncrementalTranscriptReader {
  poll(): Promise<IncrementalTranscriptPollResult>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resolveTranscriptFilePath(uriOrPath: string | undefined): string | undefined {
  const trimmed = nonEmptyString(uriOrPath);
  if (!trimmed) return undefined;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  return trimmed.startsWith('/') ? trimmed : undefined;
}

function extractTextFromOutput(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return undefined;
  const parts: string[] = [];
  for (const item of output) {
    const rec = asRecord(item);
    if (!rec) continue;
    const nested = asRecord(rec.content);
    const text = nonEmptyString(rec.text) ?? nonEmptyString(nested?.text);
    if (text) parts.push(text);
  }
  return parts.length ? parts.join('\n') : undefined;
}

function parseSpawnRecord(rec: Record<string, unknown>): AcpSubagentSpawnResult | undefined {
  const conversationId = nonEmptyString(rec.conversationId) ?? nonEmptyString(rec.conversation_id);
  if (!conversationId) return undefined;
  const uri =
    nonEmptyString(rec.logAbsoluteUri) ??
    nonEmptyString(rec.transcriptPath) ??
    nonEmptyString(rec.log_absolute_uri);
  return {
    conversationId,
    ...(uri ? { transcriptPath: resolveTranscriptFilePath(uri) } : {}),
  };
}

/** Extract `{ conversationId, transcriptPath }` from an async subagent spawn tool output. */
export function extractAcpSubagentSpawnResult(output: unknown): AcpSubagentSpawnResult | undefined {
  const direct = asRecord(output);
  if (direct) {
    const parsed = parseSpawnRecord(direct);
    if (parsed) return parsed;
  }
  const text = extractTextFromOutput(output);
  if (!text) return undefined;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = asRecord(JSON.parse(text.slice(start, end + 1)));
    return parsed ? parseSpawnRecord(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function inferTranscriptActivity(lastEntry: Record<string, unknown> | undefined): string {
  if (!lastEntry) return 'Generating';
  const toolCalls = Array.isArray(lastEntry.tool_calls) ? lastEntry.tool_calls : [];
  if (toolCalls.length > 0) {
    const lastCall = asRecord(toolCalls.at(-1));
    const toolName = nonEmptyString(lastCall?.name);
    if (toolName) return inferSubagentActivityFromTool({ name: toolName });
  }
  return 'Generating';
}

function classifyTranscriptStatus(
  lastEntry: Record<string, unknown> | undefined,
): 'running' | 'completed' | 'failed' {
  if (!lastEntry) return 'running';
  const entryType = nonEmptyString(lastEntry.type)?.toUpperCase();
  const entryStatus = nonEmptyString(lastEntry.status)?.toUpperCase();
  if (
    entryStatus === 'ERROR' ||
    entryStatus === 'FAILED' ||
    entryStatus === 'CANCELLED' ||
    entryStatus === 'CANCELED' ||
    entryType === 'ERROR_MESSAGE'
  ) {
    return 'failed';
  }
  if (entryType === 'PLANNER_RESPONSE' && entryStatus === 'DONE') {
    const toolCalls = Array.isArray(lastEntry.tool_calls) ? lastEntry.tool_calls : [];
    if (toolCalls.length === 0) return 'completed';
  }
  return 'running';
}

function extractStepUsage(
  step: Record<string, unknown>,
  fallbackModel: string | undefined,
): AntigravityTranscriptStepUsage | undefined {
  const inp = finiteNonNegative(step.input_tokens);
  const out = finiteNonNegative(step.output_tokens);
  const cacheRead = finiteNonNegative(step.cache_read_tokens);
  const cacheWrite = finiteNonNegative(step.cache_write_tokens);
  const thought = finiteNonNegative(step.thought_tokens);
  if (
    inp === undefined &&
    out === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    thought === undefined
  ) {
    return undefined;
  }
  const inputTokens = inp ?? 0;
  const outputTokens = out ?? 0;
  const cacheReadTokens = cacheRead ?? 0;
  const cacheWriteTokens = cacheWrite ?? 0;
  const reasoningTokens = thought ?? 0;
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const at = nonEmptyString(step.created_at) ?? nonEmptyString(step.at);
  const model = nonEmptyString(step.model) ?? fallbackModel;
  const costUsd = model
    ? estimateNativeSessionCostUsd(
        model,
        { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
        at,
      )
    : undefined;
  return {
    ...(at ? { at } : {}),
    ...(model ? { model } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function tryParseJsonRecord(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

class IncrementalAntigravityTranscriptReader implements IncrementalTranscriptReader {
  private byteOffset = 0;
  private inode?: number;
  private dev?: number;
  private pendingLine = '';
  private readonly stepUsage = new Map<string, AntigravityTranscriptStepUsage>();
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private reasoningTokens = 0;
  private totalCostUsd = 0;
  private pricedStepCount = 0;
  private unpricedStepCount = 0;
  private fallbackIndex = 0;
  private lastEntry?: Record<string, unknown>;
  private model?: string;
  private latestAt?: string;
  private cachedSummary?: AntigravityTranscriptSummary;

  constructor(
    private readonly filePath: string,
    private readonly allowedRoots?: readonly string[],
    private readonly includeSteps = true,
    private readonly expectedChildId?: string,
  ) {}

  private reset(): void {
    this.byteOffset = 0;
    this.pendingLine = '';
    this.stepUsage.clear();
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheReadTokens = 0;
    this.cacheWriteTokens = 0;
    this.reasoningTokens = 0;
    this.totalCostUsd = 0;
    this.pricedStepCount = 0;
    this.unpricedStepCount = 0;
    this.fallbackIndex = 0;
    this.lastEntry = undefined;
    this.model = undefined;
    this.latestAt = undefined;
    this.cachedSummary = undefined;
  }

  private applyStepDelta(step: AntigravityTranscriptStepUsage, sign: 1 | -1): void {
    this.inputTokens += sign * step.inputTokens;
    this.outputTokens += sign * step.outputTokens;
    this.cacheReadTokens += sign * step.cacheReadTokens;
    this.cacheWriteTokens += sign * step.cacheWriteTokens;
    this.reasoningTokens += sign * step.reasoningTokens;
    if (step.costUsd !== undefined) {
      this.totalCostUsd += sign * step.costUsd;
      this.pricedStepCount += sign;
    } else {
      this.unpricedStepCount += sign;
    }
  }

  private foldRecord(parsed: Record<string, unknown>): void {
    this.lastEntry = parsed;
    const at = nonEmptyString(parsed.created_at) ?? nonEmptyString(parsed.at);
    if (at) this.latestAt = at;
    const entryModel = nonEmptyString(parsed.model);
    if (entryModel) this.model = entryModel;
    if (nonEmptyString(parsed.type)?.toUpperCase() !== 'PLANNER_RESPONSE') return;
    const stepKey =
      typeof parsed.step_index === 'number'
        ? `step:${parsed.step_index}`
        : `row:${this.fallbackIndex++}`;
    const next = extractStepUsage(parsed, this.model);
    if (!next) return;
    const prev = this.stepUsage.get(stepKey);
    if (prev) this.applyStepDelta(prev, -1);
    this.stepUsage.set(stepKey, next);
    this.applyStepDelta(next, 1);
  }

  private consumeChunk(text: string): void {
    const combined = this.pendingLine + text;
    const lines = combined.split('\n');
    const trailing = lines.pop() ?? '';
    for (const line of lines) {
      const parsed = tryParseJsonRecord(line);
      if (parsed) this.foldRecord(parsed);
    }
    const parsedTrailing = tryParseJsonRecord(trailing);
    if (parsedTrailing) {
      this.foldRecord(parsedTrailing);
      this.pendingLine = '';
    } else {
      this.pendingLine = trailing;
    }
  }

  private resolveTotalCost(): number | undefined {
    if (this.pricedStepCount > 0 && this.unpricedStepCount === 0) {
      return Math.max(0, this.totalCostUsd);
    }
    if (this.stepUsage.size > 0 && this.model && this.pricedStepCount === 0) {
      return estimateNativeSessionCostUsd(
        this.model,
        {
          inputTokens: this.inputTokens,
          outputTokens: this.outputTokens,
          cacheReadTokens: this.cacheReadTokens,
          cacheWriteTokens: this.cacheWriteTokens,
        },
        this.latestAt,
      );
    }
    return undefined;
  }

  private buildSummary(): AntigravityTranscriptSummary {
    const hasUsage = this.stepUsage.size > 0;
    const totalTokens =
      this.inputTokens + this.outputTokens + this.cacheReadTokens + this.cacheWriteTokens;
    const costUsd = hasUsage ? this.resolveTotalCost() : undefined;
    const status = classifyTranscriptStatus(this.lastEntry);
    const currentActivity =
      status === 'running' ? inferTranscriptActivity(this.lastEntry) : undefined;
    return {
      status,
      ...(this.model ? { model: this.model } : {}),
      ...(this.latestAt ? { latestAt: this.latestAt } : {}),
      ...(currentActivity ? { currentActivity } : {}),
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      reasoningTokens: this.reasoningTokens,
      hasUsage,
      totalTokens,
      steps: this.includeSteps ? [...this.stepUsage.values()] : [],
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  }

  async poll(): Promise<IncrementalTranscriptPollResult> {
    const target = await resolveVerifiedTranscriptTarget(
      this.filePath,
      this.allowedRoots,
      this.expectedChildId,
    );
    if (!target) return { changed: false };
    let anyBytesRead = false;
    let hasMore = false;
    for (let pass = 0; pass < MAX_POLL_CHUNKS_PER_PASS; pass += 1) {
      let chunk = await readRangeFromVerifiedFile(
        target,
        this.byteOffset,
        MAX_ANTIGRAVITY_READ_CHUNK_BYTES,
      );
      if (!chunk) {
        return anyBytesRead ? { changed: true, summary: this.cachedSummary } : { changed: false };
      }
      const replaced =
        this.inode !== undefined &&
        (chunk.ino !== this.inode || chunk.dev !== this.dev || chunk.size < this.byteOffset);
      if (replaced) {
        this.reset();
        chunk = await readRangeFromVerifiedFile(target, 0, MAX_ANTIGRAVITY_READ_CHUNK_BYTES);
        if (!chunk) return { changed: false };
      }
      this.inode = chunk.ino;
      this.dev = chunk.dev;
      hasMore = chunk.hasMore;
      if (chunk.bytesRead === 0) break;
      anyBytesRead = true;
      this.byteOffset += chunk.bytesRead;
      if (chunk.text) this.consumeChunk(chunk.text);
      if (!chunk.hasMore) break;
    }
    if (!anyBytesRead && this.cachedSummary) {
      return { changed: false, hasMore, summary: this.cachedSummary };
    }
    this.cachedSummary = this.buildSummary();
    return { changed: true, hasMore, summary: this.cachedSummary };
  }
}

/** Create an incremental byte-offset reader for a verified child `transcript.jsonl`. */
export function createIncrementalTranscriptReader(
  filePath: string,
  allowedRoots?: readonly string[],
  options?: { includeSteps?: boolean; expectedChildId?: string },
): IncrementalTranscriptReader {
  return new IncrementalAntigravityTranscriptReader(
    filePath,
    allowedRoots,
    options?.includeSteps ?? true,
    options?.expectedChildId,
  );
}

/**
 * Parse a verified child JSONL transcript (`transcript.jsonl`) within allowed transcript roots
 * to summarize cumulative token usage, per-step usage, estimated USD cost, model, and status.
 */
export async function readAntigravityTranscriptSummary(
  filePath: string,
  allowedRoots?: readonly string[],
  expectedChildId?: string,
): Promise<AntigravityTranscriptSummary | undefined> {
  const reader = createIncrementalTranscriptReader(filePath, allowedRoots, {
    includeSteps: true,
    expectedChildId,
  });
  let result = await reader.poll();
  while (result.hasMore) {
    result = await reader.poll();
  }
  return result.summary;
}

export function buildUsageFromTranscriptSummary(
  summary: AntigravityTranscriptSummary,
): NativeSessionSubagentUsage | undefined {
  if (!summary.hasUsage) return undefined;
  return {
    tokens: summary.totalTokens,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    ...(summary.cacheReadTokens > 0 ? { cacheReadTokens: summary.cacheReadTokens } : {}),
    ...(summary.cacheWriteTokens > 0 ? { cacheWriteTokens: summary.cacheWriteTokens } : {}),
    ...(summary.reasoningTokens > 0 ? { reasoningTokens: summary.reasoningTokens } : {}),
    ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd, costEstimated: true } : {}),
    ...(summary.latestAt ? { usageObservedAt: summary.latestAt } : {}),
    usageIncludedInParent: false,
  };
}
