// chat-telemetry.ts — Live streaming tok/s, TTFT, and active tool elapsed telemetry for `farmslot chat`.

import type { NativeSessionEvent } from '@farmslot/protocol';

import type { ChatToolCallSummary, ChatTurnSummary } from '../commands/chat-model.js';

export interface ChatActiveToolTelemetry {
  name: string;
  elapsedMs: number;
  detail?: string;
}

export interface ChatTurnTelemetry {
  /** Streaming or last-turn output throughput in tokens/second. */
  tokensPerSecond?: number;
  /** Time to first token (text or thinking delta) in milliseconds for the latest turn. */
  ttftMs?: number;
  /** True while the latest turn is actively streaming tokens. */
  isStreaming: boolean;
  /** Currently executing tool and its live elapsed duration, when one is running. */
  activeTool?: ChatActiveToolTelemetry;
}

interface DeltaSample {
  atMs: number;
  tokens: number;
}

interface LiveTurnTracking {
  key: string;
  startedAtMs?: number;
  firstTokenAtMs?: number;
  samples: DeltaSample[];
  totalTokens: number;
}

const CHARS_PER_TOKEN = 4;
const ROLLING_WINDOW_MS = 4_000;
const MIN_RATE_SPAN_MS = 120;
const MAX_SAMPLES = 256;

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(0.25, text.length / CHARS_PER_TOKEN);
}

function clampPositiveRate(rate: number | undefined): number | undefined {
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return undefined;
  return Math.min(rate, 9_999);
}

/** Format a token rate for compact header/status display (`⚡ 74 tok/s`). */
export function formatTokensPerSecond(rate: number): string {
  const safe = clampPositiveRate(rate);
  if (safe === undefined) return '';
  const formatted = safe >= 10 ? Math.round(safe).toString() : safe.toFixed(1);
  return `⚡ ${formatted} tok/s`;
}

/** Format elapsed duration in human-readable short form (`0.4s`, `6.4s`, `1m12s`). */
export function formatElapsedDuration(ms: number): string {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (clamped < 60_000) {
    return `${(Math.round(clamped / 100) / 10).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(clamped / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${seconds < 10 ? `0${seconds}` : String(seconds)}s`;
}

/** Format Time To First Token (`TTFT 320ms` or `TTFT 1.2s`). */
export function formatTtft(ms: number): string {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (clamped < 1_000) {
    return `TTFT ${Math.round(clamped)}ms`;
  }
  return `TTFT ${(Math.round(clamped / 100) / 10).toFixed(1)}s`;
}

/** Find an active running tool on the latest turn only while the session is actively running. */
export function findActiveRunningTool(
  turns: readonly ChatTurnSummary[],
  nowMs: number,
  isRunning = true,
  fallbackStartMs?: ReadonlyMap<string, number>,
): ChatActiveToolTelemetry | undefined {
  if (!isRunning || turns.length === 0) return undefined;
  const latestIdx = turns.length - 1;
  const latestTurn = turns[latestIdx]!;
  if (latestTurn.status !== 'running') return undefined;
  for (let j = latestTurn.tools.length - 1; j >= 0; j -= 1) {
    const tool: ChatToolCallSummary = latestTurn.tools[j]!;
    if (tool.status !== 'running') continue;
    const toolKey = tool.nativeId ?? `${latestTurn.commandId ?? latestIdx}:${j}:${tool.name}`;
    const startedMs = parseIsoMs(tool.startedAt) ?? fallbackStartMs?.get(toolKey);
    const elapsedMs = startedMs !== undefined ? Math.max(0, nowMs - startedMs) : 0;
    const detail = tool.title ?? tool.command ?? tool.paths?.[0];
    return {
      name: tool.name,
      elapsedMs,
      ...(detail ? { detail } : {}),
    };
  }
  return undefined;
}

/** Extract the latest turn's event slice (from its command/turn start through its end). */
function sliceLatestTurnEvents(events: readonly NativeSessionEvent[]): NativeSessionEvent[] {
  if (events.length === 0) return [];
  let startIdx = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === 'command.submitted' || ev.type === 'turn.started') {
      startIdx = i;
      break;
    }
    if (ev.type === 'turn.completed' && i < events.length - 1) {
      startIdx = i + 1;
      break;
    }
  }
  // If we landed on `turn.started`, step back one if immediately preceded by `command.submitted` for same command.
  if (startIdx > 0 && events[startIdx]?.type === 'turn.started') {
    const cmdId = events[startIdx]?.commandId;
    for (let j = startIdx - 1; j >= 0; j -= 1) {
      const prev = events[j]!;
      if (
        prev.type === 'command.submitted' &&
        (!cmdId || !prev.commandId || prev.commandId === cmdId)
      ) {
        startIdx = j;
        break;
      }
      if (prev.type === 'turn.completed') break;
    }
  }
  return events.slice(startIdx);
}

/** Derive TTFT and tok/s purely from a turn's event timestamps and runner usage metadata. */
export function computeEventBasedTurnTelemetry(
  events: readonly NativeSessionEvent[],
  isRunning: boolean,
): Pick<ChatTurnTelemetry, 'tokensPerSecond' | 'ttftMs' | 'isStreaming'> {
  const turnEvents = sliceLatestTurnEvents(events);
  if (turnEvents.length === 0) {
    return { isStreaming: false };
  }

  let turnStartMs: number | undefined;
  let firstTokenMs: number | undefined;
  let lastTokenMs: number | undefined;
  let completedAtMs: number | undefined;
  let totalEstTokens = 0;
  let tokenEvents = 0;
  let reportedRate: number | undefined;
  let reportedOutputTokens: number | undefined;
  let reportedElapsedMs: number | undefined;
  let completed = false;

  for (const ev of turnEvents) {
    const evMs = parseIsoMs(ev.at);
    if (
      turnStartMs === undefined &&
      (ev.type === 'command.submitted' ||
        ev.type === 'command.accepted' ||
        ev.type === 'turn.started')
    ) {
      turnStartMs = evMs;
    }
    if (ev.type === 'text.delta' || ev.type === 'thinking.delta') {
      const chunk = ev.text ?? '';
      if (chunk.length > 0) {
        if (firstTokenMs === undefined) firstTokenMs = evMs;
        if (evMs !== undefined) lastTokenMs = evMs;
        totalEstTokens += estimateTokens(chunk);
        tokenEvents += 1;
      }
    }
    if (ev.type === 'turn.usage' || ev.type === 'turn.completed') {
      if (ev.usage?.tokensPerSecond !== undefined) {
        reportedRate = clampPositiveRate(ev.usage.tokensPerSecond);
      }
      const outTokens = ev.usage?.outputTokens ?? ev.usage?.tokens?.outputTokens;
      if (outTokens !== undefined && Number.isFinite(outTokens) && outTokens > 0) {
        reportedOutputTokens = outTokens;
      }
      if (
        ev.usage?.elapsedMs !== undefined &&
        Number.isFinite(ev.usage.elapsedMs) &&
        ev.usage.elapsedMs > 0
      ) {
        reportedElapsedMs = ev.usage.elapsedMs;
      }
    }
    if (ev.type === 'turn.completed') {
      completed = true;
      completedAtMs = evMs;
    }
  }

  const ttftMs =
    turnStartMs !== undefined && firstTokenMs !== undefined && firstTokenMs >= turnStartMs
      ? firstTokenMs - turnStartMs
      : undefined;

  let tokensPerSecond = reportedRate;
  if (tokensPerSecond === undefined && reportedOutputTokens !== undefined) {
    const elapsedMs =
      reportedElapsedMs ??
      (firstTokenMs !== undefined && (completedAtMs ?? lastTokenMs) !== undefined
        ? (completedAtMs ?? lastTokenMs)! - firstTokenMs
        : turnStartMs !== undefined && completedAtMs !== undefined
          ? completedAtMs - turnStartMs
          : undefined);
    if (elapsedMs !== undefined && elapsedMs >= MIN_RATE_SPAN_MS) {
      tokensPerSecond = clampPositiveRate((reportedOutputTokens * 1000) / elapsedMs);
    }
  }
  if (tokensPerSecond === undefined && totalEstTokens > 0 && firstTokenMs !== undefined) {
    const endMs = lastTokenMs ?? completedAtMs;
    if (endMs !== undefined) {
      const spanMs = endMs - firstTokenMs;
      if (spanMs >= MIN_RATE_SPAN_MS && (tokenEvents >= 2 || completed)) {
        tokensPerSecond = clampPositiveRate((totalEstTokens * 1000) / spanMs);
      }
    }
  }

  return {
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    isStreaming: isRunning && !completed && tokenEvents > 0,
  };
}

/**
 * Stateful live telemetry tracker for a single attached `farmslot chat` session.
 * Combines real-time delta arrival timestamps (for smooth rolling `tok/s` while streaming)
 * with event timestamps and runner-reported `turn.usage` metrics.
 */
export class ChatTelemetryTracker {
  private readonly now: () => number;
  private lastObservedSequence = -1;
  private lastGeneration: string | undefined;
  private seededInitial = false;
  private liveTurn: LiveTurnTracking | null = null;
  private lastCompletedRate: number | undefined;
  private lastCompletedTtftMs: number | undefined;
  private readonly toolFirstSeenMs = new Map<string, number>();

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  reset(): void {
    this.lastObservedSequence = -1;
    this.lastGeneration = undefined;
    this.seededInitial = false;
    this.liveTurn = null;
    this.lastCompletedRate = undefined;
    this.lastCompletedTtftMs = undefined;
    this.toolFirstSeenMs.clear();
  }

  /** Record new events from a snapshot/delta update without double-counting previously seen sequences. */
  observeEvents(events: readonly NativeSessionEvent[]): void {
    const arrivalMs = this.now();
    if (!this.seededInitial) {
      this.seededInitial = true;
      if (events.length === 0) return;
      const latestEvent = events[events.length - 1]!;
      this.lastObservedSequence = latestEvent.sequence;
      this.lastGeneration = latestEvent.generation;
      const evTelemetry = computeEventBasedTurnTelemetry(events, false);
      if (evTelemetry.tokensPerSecond !== undefined) {
        this.lastCompletedRate = evTelemetry.tokensPerSecond;
      }
      if (evTelemetry.ttftMs !== undefined) {
        this.lastCompletedTtftMs = evTelemetry.ttftMs;
      }
      return;
    }

    if (events.length === 0) return;
    const latestEvent = events[events.length - 1]!;

    // Reset rolling sequence tracking on session generation change or sequence reset (e.g. runner rollover).
    const generationChanged =
      this.lastGeneration !== undefined && latestEvent.generation !== this.lastGeneration;
    const sequenceReset = latestEvent.sequence < this.lastObservedSequence;
    if (generationChanged || sequenceReset) {
      this.lastObservedSequence = -1;
      this.lastGeneration = latestEvent.generation;
      this.liveTurn = null;
      this.toolFirstSeenMs.clear();
    }

    for (const ev of events) {
      if (generationChanged && ev.generation !== this.lastGeneration) continue;
      if (ev.sequence <= this.lastObservedSequence) continue;
      this.lastObservedSequence = ev.sequence;
      this.lastGeneration = ev.generation;

      const turnKey = ev.commandId ?? ev.turnId ?? '__live__';
      if (ev.type === 'command.submitted' || ev.type === 'turn.started') {
        if (!this.liveTurn || this.liveTurn.key !== turnKey) {
          this.liveTurn = {
            key: turnKey,
            startedAtMs: arrivalMs,
            samples: [],
            totalTokens: 0,
          };
        } else if (this.liveTurn.startedAtMs === undefined) {
          this.liveTurn.startedAtMs = arrivalMs;
        }
        continue;
      }

      if (ev.type === 'text.delta' || ev.type === 'thinking.delta') {
        const chunk = ev.text ?? '';
        if (!chunk) continue;
        if (!this.liveTurn || (ev.commandId && this.liveTurn.key !== turnKey)) {
          this.liveTurn = {
            key: turnKey,
            startedAtMs: arrivalMs,
            samples: [],
            totalTokens: 0,
          };
        }
        if (this.liveTurn.firstTokenAtMs === undefined) {
          this.liveTurn.firstTokenAtMs = arrivalMs;
        }
        const tokens = estimateTokens(chunk);
        this.liveTurn.totalTokens += tokens;
        this.liveTurn.samples.push({ atMs: arrivalMs, tokens });
        if (this.liveTurn.samples.length > MAX_SAMPLES) {
          this.liveTurn.samples.splice(0, this.liveTurn.samples.length - MAX_SAMPLES);
        }
        continue;
      }

      if (ev.type === 'tool.started') {
        const toolKey = ev.nativeId ?? `${turnKey}:${ev.tool?.name ?? 'tool'}`;
        if (!this.toolFirstSeenMs.has(toolKey)) {
          this.toolFirstSeenMs.set(toolKey, parseIsoMs(ev.at) ?? arrivalMs);
        }
        continue;
      }

      if (ev.type === 'turn.completed') {
        const rate = this.computeLiveRollingRate();
        if (rate !== undefined) this.lastCompletedRate = rate;
        if (
          this.liveTurn?.startedAtMs !== undefined &&
          this.liveTurn.firstTokenAtMs !== undefined &&
          this.liveTurn.firstTokenAtMs >= this.liveTurn.startedAtMs
        ) {
          this.lastCompletedTtftMs = this.liveTurn.firstTokenAtMs - this.liveTurn.startedAtMs;
        }
        this.liveTurn = null;
      }
    }
  }

  private computeLiveRollingRate(): number | undefined {
    const turn = this.liveTurn;
    if (!turn || turn.samples.length === 0 || turn.firstTokenAtMs === undefined) return undefined;
    const latest = turn.samples[turn.samples.length - 1]!;
    const windowStart = Math.max(turn.firstTokenAtMs, latest.atMs - ROLLING_WINDOW_MS);
    let tokens = 0;
    let firstInWindow = latest.atMs;
    let countInWindow = 0;
    for (let i = turn.samples.length - 1; i >= 0; i -= 1) {
      const sample = turn.samples[i]!;
      if (sample.atMs < windowStart) break;
      tokens += sample.tokens;
      firstInWindow = sample.atMs;
      countInWindow += 1;
    }
    const spanMs = latest.atMs - firstInWindow;
    if (countInWindow < 2 || spanMs < MIN_RATE_SPAN_MS) return undefined;
    return clampPositiveRate((tokens * 1000) / spanMs);
  }

  /** Build the current turn telemetry snapshot for header & loader rendering. */
  getTelemetry(
    events: readonly NativeSessionEvent[],
    turns: readonly ChatTurnSummary[],
    isRunning: boolean,
  ): ChatTurnTelemetry {
    const nowMs = this.now();
    const eventMetrics = computeEventBasedTurnTelemetry(events, isRunning);
    const liveRate = this.liveTurn ? this.computeLiveRollingRate() : undefined;
    const liveTtft =
      this.liveTurn?.startedAtMs !== undefined &&
      this.liveTurn.firstTokenAtMs !== undefined &&
      this.liveTurn.firstTokenAtMs >= this.liveTurn.startedAtMs
        ? this.liveTurn.firstTokenAtMs - this.liveTurn.startedAtMs
        : undefined;

    const tokensPerSecond = isRunning
      ? (eventMetrics.tokensPerSecond ?? liveRate ?? this.lastCompletedRate)
      : (eventMetrics.tokensPerSecond ?? this.lastCompletedRate ?? liveRate);

    const ttftMs =
      eventMetrics.ttftMs ?? liveTtft ?? (!isRunning ? this.lastCompletedTtftMs : undefined);

    const activeTool = findActiveRunningTool(turns, nowMs, isRunning, this.toolFirstSeenMs);
    const isStreaming = Boolean(
      isRunning &&
      !activeTool &&
      (eventMetrics.isStreaming || (this.liveTurn?.samples.length ?? 0) > 0),
    );

    return {
      ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      isStreaming,
      ...(activeTool ? { activeTool } : {}),
    };
  }
}
