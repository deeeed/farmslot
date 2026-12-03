import type {
  PiAgentEndEvent,
  PiAgentStartEvent,
  PiContextUsage,
  PiExtensionContext,
  PiMessageUpdateEvent,
  PiSessionEntry,
  PiToolExecutionEndEvent,
  PiToolExecutionStartEvent,
  PiToolExecutionUpdateEvent,
  PiTurnEndEvent,
  PiTurnStartEvent,
  PiUsage,
} from './pi-types.js';

export const DEFAULT_ROLLING_WINDOW_MS = 3000;
export const ROLLOVER_WARN_PERCENT = 65;
export const ROLLOVER_CRITICAL_PERCENT = 80;

const CHARS_PER_TOKEN_ESTIMATE = 4;
const MIN_RATE_ELAPSED_SEC = 0.05;
const MIN_ROLLING_SPAN_MS = 200;

const FILE_MUTATING_TOOL_NAMES = new Set([
  'edit',
  'write',
  'patch',
  'apply_patch',
  'multi_edit',
  'multiedit',
  'create_file',
  'write_file',
  'edit_file',
  'str_replace',
  'replace_file_content',
]);

const FILE_PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'filename'] as const;

export type RolloverTone = 'normal' | 'warn' | 'critical';

export interface ActiveToolExecution {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  elapsedMs: number;
  targetPath: string | null;
}

export interface CompletedToolExecution {
  toolName: string;
  durationMs: number;
  isError: boolean;
  targetPath: string | null;
}

export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export interface ContextTelemetrySnapshot {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  tone: RolloverTone;
}

export interface LiveTelemetrySnapshot {
  isStreaming: boolean;
  isAgentActive: boolean;
  turnCount: number;
  /** Live rolling/average tok/s while streaming, or null when idle / no tokens yet. */
  liveTokensPerSec: number | null;
  /** Average tok/s across the active turn while streaming, or null. */
  turnAvgTokensPerSec: number | null;
  /** Final tok/s from the most recently completed turn (reconciled to exact usage when reported). */
  lastTurnTokensPerSec: number | null;
  /** Whether the displayed rate comes from exact provider output tokens vs char/4 estimate. */
  rateIsExact: boolean;
  /** Current turn TTFT if active, otherwise last completed turn TTFT. */
  ttftMs: number | null;
  /** Elapsed time for current active turn (or last turn duration when idle). */
  turnElapsedMs: number | null;
  /** Output tokens generated in the active turn (or last completed turn). */
  turnOutputTokens: number;
  /** Prompt cache hit % from the latest assistant turn reporting cache tokens, or null. */
  cacheHitPercent: number | null;
  /** Cumulative token and USD cost totals for the session. */
  sessionUsage: SessionUsageTotals;
  /** Active context fill % and rollover tone. */
  context: ContextTelemetrySnapshot;
  /** Currently executing top-level tools ordered oldest-first. */
  activeTools: ActiveToolExecution[];
  /** Total completed tool calls in this session. */
  completedToolCalls: number;
  /** Total failed tool calls in this session. */
  failedToolCalls: number;
  /** Most recently finished tool execution. */
  lastCompletedTool: CompletedToolExecution | null;
  /** Unique file paths touched by edit/write tools during this session. */
  touchedFiles: string[];
  /** Active model label if known. */
  modelId: string | null;
  /** Active model provider if known. */
  provider: string | null;
  /** Active thinking level if known. */
  thinkingLevel: string | null;
}

export interface LiveTelemetryTrackerOptions {
  now?: () => number;
  rollingWindowMs?: number;
}

interface TokenSample {
  at: number;
  tokens: number;
}

interface InternalActiveTool {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  lastUpdateAt: number;
  targetPath: string | null;
}

export function resolveRolloverTone(percent: number | null): RolloverTone {
  if (percent === null || !Number.isFinite(percent) || percent < ROLLOVER_WARN_PERCENT) {
    return 'normal';
  }
  if (percent < ROLLOVER_CRITICAL_PERCENT) {
    return 'warn';
  }
  return 'critical';
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function extractTouchedFilePath(toolName: string, args: unknown): string | null {
  const normalizedName = toolName.trim().toLowerCase();
  if (!FILE_MUTATING_TOOL_NAMES.has(normalizedName)) return null;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const key of FILE_PATH_ARG_KEYS) {
    const value = record[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function computeCacheHitPercent(usage: PiUsage): number | null {
  const input = isFiniteNonNegative(usage.input) ? usage.input : 0;
  const cacheRead = isFiniteNonNegative(usage.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = isFiniteNonNegative(usage.cacheWrite) ? usage.cacheWrite : 0;
  if (cacheRead === 0 && cacheWrite === 0) return null;
  const promptTotal = input + cacheRead + cacheWrite;
  if (promptTotal <= 0) return null;
  return (cacheRead / promptTotal) * 100;
}

function addUsage(target: SessionUsageTotals, usage: PiUsage | undefined): void {
  if (!usage) return;
  if (isFiniteNonNegative(usage.input)) target.input += usage.input;
  if (isFiniteNonNegative(usage.output)) target.output += usage.output;
  if (isFiniteNonNegative(usage.cacheRead)) target.cacheRead += usage.cacheRead;
  if (isFiniteNonNegative(usage.cacheWrite)) target.cacheWrite += usage.cacheWrite;
  if (isFiniteNonNegative(usage.cost?.total)) target.costUsd += usage.cost.total;
}

function createEmptyUsageTotals(): SessionUsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
  };
}

export class LiveTelemetryTracker {
  private readonly now: () => number;
  private readonly rollingWindowMs: number;

  private isAgentActive = false;
  private isStreaming = false;
  private turnCount = 0;

  private turnStartedAt: number | null = null;
  private firstTokenAt: number | null = null;
  private streamEndedAt: number | null = null;
  private currentTurnTtftMs: number | null = null;
  private turnEstimatedTokens = 0;
  private turnReportedOutputTokens: number | null = null;
  private estimatedRollingSamples: TokenSample[] = [];
  private reportedRollingSamples: TokenSample[] = [];

  private lastTurnTokensPerSec: number | null = null;
  private lastTurnIsExact = false;
  private lastTurnTtftMs: number | null = null;
  private lastTurnElapsedMs: number | null = null;
  private lastTurnOutputTokens = 0;

  private latestCacheHitPercent: number | null = null;
  private sessionUsage: SessionUsageTotals = createEmptyUsageTotals();
  private lastContextUsage: PiContextUsage | undefined;

  private readonly activeTools = new Map<string, InternalActiveTool>();
  private completedToolCalls = 0;
  private failedToolCalls = 0;
  private lastCompletedTool: CompletedToolExecution | null = null;
  private readonly touchedFiles = new Set<string>();

  private modelId: string | null = null;
  private provider: string | null = null;
  private modelContextWindow: number | null = null;
  private thinkingLevel: string | null = null;

  constructor(options: LiveTelemetryTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.rollingWindowMs = Math.max(500, options.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS);
  }

  reset(entries?: readonly PiSessionEntry[], ctx?: PiExtensionContext): void {
    this.isAgentActive = false;
    this.isStreaming = false;
    this.turnCount = 0;
    this.turnStartedAt = null;
    this.firstTokenAt = null;
    this.streamEndedAt = null;
    this.currentTurnTtftMs = null;
    this.turnEstimatedTokens = 0;
    this.turnReportedOutputTokens = null;
    this.estimatedRollingSamples = [];
    this.reportedRollingSamples = [];
    this.lastTurnTokensPerSec = null;
    this.lastTurnIsExact = false;
    this.lastTurnTtftMs = null;
    this.lastTurnElapsedMs = null;
    this.lastTurnOutputTokens = 0;
    this.latestCacheHitPercent = null;
    this.sessionUsage = createEmptyUsageTotals();
    this.lastContextUsage = undefined;
    this.activeTools.clear();
    this.completedToolCalls = 0;
    this.failedToolCalls = 0;
    this.lastCompletedTool = null;
    this.touchedFiles.clear();

    if (entries) {
      this.hydrateFromSessionEntries(entries);
    }
    if (ctx) {
      this.syncContextMetadata(ctx);
    }
  }

  hydrateFromSessionEntries(entries: readonly PiSessionEntry[]): void {
    const totals = createEmptyUsageTotals();
    let cacheHit: number | null = null;
    let assistantTurns = 0;

    for (const entry of entries) {
      if (entry.type === 'usage' && entry.usage) {
        addUsage(totals, entry.usage);
      } else if (entry.type === 'message' && entry.message?.role === 'assistant') {
        assistantTurns += 1;
        addUsage(totals, entry.message.usage);
        if (entry.message.usage) {
          const hit = computeCacheHitPercent(entry.message.usage);
          if (hit !== null) cacheHit = hit;
        }
      } else if (
        entry.type === 'message' &&
        entry.message?.role === 'toolResult' &&
        entry.message.usage
      ) {
        addUsage(totals, entry.message.usage);
      } else if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) {
        addUsage(totals, entry.usage);
      }
    }

    this.sessionUsage = totals;
    if (cacheHit !== null) this.latestCacheHitPercent = cacheHit;
    if (assistantTurns > this.turnCount) this.turnCount = assistantTurns;
  }

  syncContextMetadata(ctx: PiExtensionContext): void {
    if (ctx.model) {
      this.modelId = ctx.model.id ?? this.modelId;
      this.provider = ctx.model.provider ?? this.provider;
      if (isFiniteNonNegative(ctx.model.contextWindow) && ctx.model.contextWindow > 0) {
        this.modelContextWindow = ctx.model.contextWindow;
      }
    }
    if (ctx.thinkingLevel !== undefined) {
      this.thinkingLevel = ctx.thinkingLevel;
    }
    const usage = ctx.getContextUsage?.();
    if (usage !== undefined) {
      this.lastContextUsage = usage;
    }
  }

  onAgentStart(_event?: PiAgentStartEvent, ctx?: PiExtensionContext): void {
    const now = this.now();
    this.isAgentActive = true;
    if (this.turnStartedAt === null) {
      this.beginTurn(now);
    }
    if (ctx) this.syncContextMetadata(ctx);
  }

  onTurnStart(_event?: PiTurnStartEvent, ctx?: PiExtensionContext): void {
    this.isAgentActive = true;
    this.beginTurn(this.now());
    if (ctx) this.syncContextMetadata(ctx);
  }

  onMessageUpdate(event: PiMessageUpdateEvent, ctx?: PiExtensionContext): void {
    const now = this.now();
    const sub = event.assistantMessageEvent;
    if (!sub) return;

    if (ctx) this.syncContextMetadata(ctx);

    if (
      sub.type === 'start' ||
      sub.type === 'text_start' ||
      sub.type === 'thinking_start' ||
      sub.type === 'toolcall_start'
    ) {
      this.isAgentActive = true;
      this.isStreaming = true;
      if (this.turnStartedAt === null) {
        this.beginTurn(now);
      }
      return;
    }

    if (
      sub.type === 'text_delta' ||
      sub.type === 'thinking_delta' ||
      sub.type === 'toolcall_delta'
    ) {
      this.isAgentActive = true;
      this.isStreaming = true;
      if (this.turnStartedAt === null) {
        this.beginTurn(now);
      }

      const delta = typeof sub.delta === 'string' ? sub.delta : '';
      if (delta.length > 0 && this.firstTokenAt === null) {
        this.firstTokenAt = now;
        this.currentTurnTtftMs = Math.max(0, now - (this.turnStartedAt ?? now));
      }

      if (delta.length > 0) {
        const estimatedDelta = delta.length / CHARS_PER_TOKEN_ESTIMATE;
        this.turnEstimatedTokens += estimatedDelta;
        this.estimatedRollingSamples.push({ at: now, tokens: estimatedDelta });
      }

      const partialUsage = sub.partial?.usage ?? event.message?.usage;
      const reportedOutput =
        partialUsage && isFiniteNonNegative(partialUsage.output) && partialUsage.output > 0
          ? partialUsage.output
          : null;

      if (reportedOutput !== null) {
        const previousReported = this.turnReportedOutputTokens ?? 0;
        if (reportedOutput > previousReported) {
          this.reportedRollingSamples.push({ at: now, tokens: reportedOutput - previousReported });
        }
        this.turnReportedOutputTokens = reportedOutput;
      }

      this.pruneRollingSamples(now);

      if (partialUsage) {
        const cacheHit = computeCacheHitPercent(partialUsage);
        if (cacheHit !== null) this.latestCacheHitPercent = cacheHit;
      }
      return;
    }

    if (sub.type === 'done' || sub.type === 'error') {
      const finalMsg = sub.type === 'done' ? (sub.message ?? event.message) : sub.error;
      if (finalMsg?.usage) {
        if (isFiniteNonNegative(finalMsg.usage.output) && finalMsg.usage.output > 0) {
          this.turnReportedOutputTokens = finalMsg.usage.output;
        }
        const cacheHit = computeCacheHitPercent(finalMsg.usage);
        if (cacheHit !== null) this.latestCacheHitPercent = cacheHit;
      }
      this.streamEndedAt = now;
      this.isStreaming = false;
      if (this.currentTurnTtftMs !== null) {
        this.lastTurnTtftMs = this.currentTurnTtftMs;
      }
      const streamOutput =
        this.turnReportedOutputTokens !== null
          ? this.turnReportedOutputTokens
          : Math.round(this.turnEstimatedTokens);
      if (streamOutput > 0 && this.firstTokenAt !== null) {
        const genMs = Math.max(1, now - this.firstTokenAt);
        this.lastTurnTokensPerSec = streamOutput / Math.max(MIN_RATE_ELAPSED_SEC, genMs / 1000);
        this.lastTurnIsExact = this.turnReportedOutputTokens !== null;
        this.lastTurnOutputTokens = streamOutput;
      }
    }
  }

  onTurnEnd(event: PiTurnEndEvent, ctx?: PiExtensionContext): void {
    const now = this.now();
    const message = event.message;
    const usage = message?.role === 'assistant' ? message.usage : undefined;

    if (usage) {
      addUsage(this.sessionUsage, usage);
      const cacheHit = computeCacheHitPercent(usage);
      if (cacheHit !== null) this.latestCacheHitPercent = cacheHit;
    }

    const exactOutput =
      usage && isFiniteNonNegative(usage.output) && usage.output > 0
        ? usage.output
        : this.turnReportedOutputTokens;

    const finalOutputTokens =
      exactOutput !== null ? exactOutput : Math.round(this.turnEstimatedTokens);

    const hasExactOutput = exactOutput !== null;
    const turnStart = this.turnStartedAt ?? now;
    const elapsedMs = Math.max(0, now - turnStart);
    const generationEnd = this.streamEndedAt ?? now;
    const generationMs =
      this.firstTokenAt !== null
        ? Math.max(1, generationEnd - this.firstTokenAt)
        : isFiniteNonNegative(message?.durationMs) && message.durationMs > 0
          ? message.durationMs
          : Math.max(1, elapsedMs);

    if (finalOutputTokens > 0) {
      this.lastTurnTokensPerSec =
        finalOutputTokens / Math.max(MIN_RATE_ELAPSED_SEC, generationMs / 1000);
      this.lastTurnIsExact = hasExactOutput;
      this.lastTurnOutputTokens = finalOutputTokens;
    }

    if (this.currentTurnTtftMs !== null) {
      this.lastTurnTtftMs = this.currentTurnTtftMs;
    }
    this.lastTurnElapsedMs = elapsedMs;
    this.turnCount += 1;

    this.isStreaming = false;
    this.turnStartedAt = null;
    this.firstTokenAt = null;
    this.streamEndedAt = null;
    this.currentTurnTtftMs = null;
    this.turnEstimatedTokens = 0;
    this.turnReportedOutputTokens = null;
    this.estimatedRollingSamples = [];
    this.reportedRollingSamples = [];

    if (ctx) this.syncContextMetadata(ctx);
  }

  onAgentEnd(_event?: PiAgentEndEvent, ctx?: PiExtensionContext): void {
    this.isAgentActive = false;
    this.isStreaming = false;
    this.activeTools.clear();
    if (ctx) this.syncContextMetadata(ctx);
  }

  onToolExecutionStart(event: PiToolExecutionStartEvent, ctx?: PiExtensionContext): void {
    const now = this.now();
    const targetPath = extractTouchedFilePath(event.toolName, event.args);
    if (targetPath) {
      this.touchedFiles.add(targetPath);
    }

    // Ignore nested sub-calls for active badge display to match Pi's interactive mode.
    if (!event.parentToolCallId) {
      this.activeTools.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        startedAt: now,
        lastUpdateAt: now,
        targetPath,
      });
    }
    if (ctx) this.syncContextMetadata(ctx);
  }

  onToolExecutionUpdate(event: PiToolExecutionUpdateEvent, ctx?: PiExtensionContext): void {
    const existing = this.activeTools.get(event.toolCallId);
    if (existing) {
      existing.lastUpdateAt = this.now();
    }
    const targetPath = extractTouchedFilePath(event.toolName, event.args);
    if (targetPath) {
      this.touchedFiles.add(targetPath);
      if (existing && !existing.targetPath) {
        existing.targetPath = targetPath;
      }
    }
    if (ctx) this.syncContextMetadata(ctx);
  }

  onToolExecutionEnd(event: PiToolExecutionEndEvent, ctx?: PiExtensionContext): void {
    const now = this.now();
    const existing = this.activeTools.get(event.toolCallId);
    this.activeTools.delete(event.toolCallId);

    if (!event.parentToolCallId) {
      this.completedToolCalls += 1;
      if (event.isError) this.failedToolCalls += 1;

      const durationMs = isFiniteNonNegative(event.durationMs)
        ? event.durationMs
        : existing
          ? Math.max(0, now - existing.startedAt)
          : 0;

      this.lastCompletedTool = {
        toolName: event.toolName,
        durationMs,
        isError: Boolean(event.isError),
        targetPath: existing?.targetPath ?? null,
      };
    }

    if (ctx) this.syncContextMetadata(ctx);
  }

  hasLiveActivity(): boolean {
    return this.isStreaming || this.activeTools.size > 0;
  }

  getSnapshot(ctx?: PiExtensionContext): LiveTelemetrySnapshot {
    if (ctx) this.syncContextMetadata(ctx);
    const now = this.now();
    this.pruneRollingSamples(now);

    const liveRate = this.computeLiveRates(now);
    const contextUsage = this.lastContextUsage;
    const contextWindow =
      contextUsage && contextUsage.contextWindow > 0
        ? contextUsage.contextWindow
        : this.modelContextWindow;
    const contextTokens = contextUsage?.tokens ?? null;
    const contextPercent =
      contextUsage?.percent !== undefined && contextUsage.percent !== null
        ? contextUsage.percent
        : contextTokens !== null && contextWindow && contextWindow > 0
          ? (contextTokens / contextWindow) * 100
          : null;

    const activeTools: ActiveToolExecution[] = Array.from(this.activeTools.values()).map(
      (tool) => ({
        toolCallId: tool.toolCallId,
        toolName: tool.toolName,
        startedAt: tool.startedAt,
        elapsedMs: Math.max(0, now - tool.startedAt),
        targetPath: tool.targetPath,
      }),
    );

    const activeTurnOutput = this.shouldUseReportedStreamingTokens()
      ? (this.turnReportedOutputTokens ?? 0)
      : Math.round(this.turnEstimatedTokens);

    const turnElapsedMs =
      this.turnStartedAt !== null ? Math.max(0, now - this.turnStartedAt) : this.lastTurnElapsedMs;

    return {
      isStreaming: this.isStreaming,
      isAgentActive: this.isAgentActive,
      turnCount: this.turnCount,
      liveTokensPerSec: liveRate.liveTokensPerSec,
      turnAvgTokensPerSec: liveRate.turnAvgTokensPerSec,
      lastTurnTokensPerSec: this.lastTurnTokensPerSec,
      rateIsExact: this.isStreaming ? liveRate.isExact : this.lastTurnIsExact,
      ttftMs: this.isStreaming
        ? (this.currentTurnTtftMs ?? this.lastTurnTtftMs)
        : this.lastTurnTtftMs,
      turnElapsedMs,
      turnOutputTokens: this.isStreaming ? activeTurnOutput : this.lastTurnOutputTokens,
      cacheHitPercent: this.latestCacheHitPercent,
      sessionUsage: { ...this.sessionUsage },
      context: {
        tokens: contextTokens,
        contextWindow,
        percent: contextPercent,
        tone: resolveRolloverTone(contextPercent),
      },
      activeTools,
      completedToolCalls: this.completedToolCalls,
      failedToolCalls: this.failedToolCalls,
      lastCompletedTool: this.lastCompletedTool ? { ...this.lastCompletedTool } : null,
      touchedFiles: Array.from(this.touchedFiles),
      modelId: this.modelId,
      provider: this.provider,
      thinkingLevel: this.thinkingLevel,
    };
  }

  /**
   * During active streaming, providers like Anthropic report a placeholder `usage.output = 1`
   * on `message_start` and only update output tokens on the final `message_delta`. Only trust
   * streamed reported output once it exceeds our char-based estimate; otherwise stream using
   * the char estimate and reconcile to exact provider usage on `done`/`turn_end`.
   */
  private shouldUseReportedStreamingTokens(): boolean {
    return (
      this.turnReportedOutputTokens !== null &&
      this.turnReportedOutputTokens > 0 &&
      this.turnReportedOutputTokens > this.turnEstimatedTokens
    );
  }

  private beginTurn(now: number): void {
    this.isStreaming = true;
    this.turnStartedAt = now;
    this.firstTokenAt = null;
    this.streamEndedAt = null;
    this.currentTurnTtftMs = null;
    this.turnEstimatedTokens = 0;
    this.turnReportedOutputTokens = null;
    this.estimatedRollingSamples = [];
    this.reportedRollingSamples = [];
  }

  private pruneRollingSamples(now: number): void {
    const cutoff = now - this.rollingWindowMs;
    while (this.estimatedRollingSamples.length > 0 && this.estimatedRollingSamples[0].at < cutoff) {
      this.estimatedRollingSamples.shift();
    }
    while (this.reportedRollingSamples.length > 0 && this.reportedRollingSamples[0].at < cutoff) {
      this.reportedRollingSamples.shift();
    }
  }

  private computeLiveRates(now: number): {
    liveTokensPerSec: number | null;
    turnAvgTokensPerSec: number | null;
    isExact: boolean;
  } {
    if (!this.isStreaming || this.firstTokenAt === null) {
      return { liveTokensPerSec: null, turnAvgTokensPerSec: null, isExact: false };
    }

    const useReported = this.shouldUseReportedStreamingTokens();
    const totalTurnTokens = useReported
      ? (this.turnReportedOutputTokens ?? 0)
      : this.turnEstimatedTokens;
    const samples = useReported ? this.reportedRollingSamples : this.estimatedRollingSamples;

    if (totalTurnTokens <= 0) {
      return { liveTokensPerSec: null, turnAvgTokensPerSec: null, isExact: false };
    }

    const turnGenSec = Math.max(MIN_RATE_ELAPSED_SEC, (now - this.firstTokenAt) / 1000);
    const turnAvgTokensPerSec = totalTurnTokens / turnGenSec;

    if (samples.length >= 2) {
      const oldest = samples[0];
      const windowSpanMs = now - oldest.at;
      if (windowSpanMs >= MIN_ROLLING_SPAN_MS) {
        let windowTokens = 0;
        for (const sample of samples) {
          windowTokens += sample.tokens;
        }
        const rollingTokensPerSec =
          windowTokens / Math.max(MIN_RATE_ELAPSED_SEC, windowSpanMs / 1000);
        return {
          liveTokensPerSec: rollingTokensPerSec,
          turnAvgTokensPerSec,
          isExact: useReported,
        };
      }
    }

    return {
      liveTokensPerSec: turnAvgTokensPerSec,
      turnAvgTokensPerSec,
      isExact: useReported,
    };
  }
}
