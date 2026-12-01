import type {
  NativeSessionEvent,
  NativeSessionTool,
  NativeToolDiff,
  NativeTurnUsage,
} from '@farmslot/protocol';
import {
  nativeThinkingBlock,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeToolDiffText,
  type NativeToolOutputTail,
  nativeToolOutputTail,
  nativeTurnUsageLabel,
} from '@farmslot/protocol/client-cache';

const MAX_COMPACT_DIFF_FILES = 2;
const MAX_COMPACT_DIFF_LINES = 60;
const LIVE_TOOL_TAIL_LINES = 8;

export interface NativeToolDiffSummary {
  files: number;
  additions: number;
  deletions: number;
  totalLines: number;
  compact: boolean;
  label: string;
}

function sameTurn(left: NativeSessionEvent, right: NativeSessionEvent): boolean {
  return left.generation === right.generation && left.commandId === right.commandId;
}

/**
 * Whether a `thinking` timeline row is actively streaming: its turn is still open and no later
 * entry in the same turn (such as assistant text or a tool call) has appeared after it.
 */
export function isThinkingRowStreaming(
  rows: readonly NativeTimelineRow[],
  rowIndex: number,
): boolean {
  const current = rows[rowIndex];
  if (!current || current.kind !== 'entry' || current.entry.kind !== 'thinking' || current.ended) {
    return false;
  }
  for (let index = rowIndex + 1; index < rows.length; index++) {
    const next = rows[index];
    if (next.kind === 'work') return false;
    if (sameTurn(current.entry.event, next.entry.event)) return false;
  }
  return true;
}

/**
 * Resolve thinking card expansion: manual user toggles win; otherwise stay expanded while
 * streaming and auto-collapse once assistant text begins or the turn completes.
 */
export function resolveThinkingOpen(
  entryKey: number,
  streaming: boolean,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  const manual = overrides[String(entryKey)];
  return manual !== undefined ? manual : streaming;
}

/** Format a reasoning duration in ms as "2.4s", "3.8s", "<1s", or "1m 5s". */
export function formatThinkingDuration(durationMs: number): string {
  if (durationMs < 100) return '<1s';
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    return `${Number(seconds.toFixed(1))}s`;
  }
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}m ${whole % 60}s`;
}

/** Crisp thinking pill label: "Thinking · 2.4s" while active, "Thought for 3.8s" / "Thought" once settled. */
export function nativeThinkingHeaderLabel(entry: NativeTimelineEntry, streaming: boolean): string {
  const block = nativeThinkingBlock(entry, !streaming);
  if (!block) return streaming ? 'Thinking…' : 'Thought';
  if (streaming) {
    return block.durationMs !== undefined && block.durationMs > 0
      ? `Thinking · ${formatThinkingDuration(block.durationMs)}`
      : 'Thinking…';
  }
  return block.durationMs !== undefined
    ? `Thought for ${formatThinkingDuration(block.durationMs)}`
    : 'Thought';
}

/** Whether a tool entry is actively running and eligible for live streaming output tails. */
export function isToolEntryInProgress(entry: NativeTimelineEntry): boolean {
  if (entry.kind !== 'tool' || entry.event.type === 'tool.completed') return false;
  return entry.event.type === 'tool.started' || entry.event.tool?.status === 'in_progress';
}

/** ANSI-stripped live tail output for an in-progress tool card. */
export function nativeToolLiveTail(
  tool: NativeSessionTool | undefined,
  maxLines = LIVE_TOOL_TAIL_LINES,
): NativeToolOutputTail | undefined {
  return nativeToolOutputTail(tool, { streaming: true, maxLines });
}

/** Summarize a tool's diffs for compact header stats and inline-preview gating. */
export function summarizeToolDiffs(
  diffs: readonly NativeToolDiff[] | undefined,
): NativeToolDiffSummary | undefined {
  if (!diffs?.length) return undefined;
  let additions = 0;
  let deletions = 0;
  let totalLines = 0;
  for (const diff of diffs) {
    const lines = nativeToolDiffText(diff).split('\n');
    totalLines += lines.length;
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }
  }
  const compact = diffs.length <= MAX_COMPACT_DIFF_FILES && totalLines <= MAX_COMPACT_DIFF_LINES;
  const countPrefix = diffs.length > 1 ? `${diffs.length} files · ` : '';
  return {
    files: diffs.length,
    additions,
    deletions,
    totalLines,
    compact,
    label: `${countPrefix}+${additions} −${deletions}`,
  };
}

/** Whether a tool is a read-only exploration or search call. */
export function isExploreTool(tool: NativeSessionTool | undefined): boolean {
  return tool?.kind === 'file-read' || tool?.kind === 'search';
}

/**
 * Summarize read/search tools as a concise activity label such as "Explored 4 files",
 * "Searched 3 queries", or "Explored 2 files, searched 2 queries".
 */
export function nativeActivityGroupSummary(
  tools: readonly (NativeSessionTool | undefined)[],
): string | undefined {
  const uniqueReadPaths = new Set<string>();
  let fallbackReads = 0;
  let searches = 0;
  for (const tool of tools) {
    if (!tool) continue;
    if (tool.kind === 'file-read') {
      const paths = (tool.paths ?? []).filter(Boolean);
      if (paths.length) {
        for (const path of paths) uniqueReadPaths.add(path);
      } else {
        fallbackReads++;
      }
    } else if (tool.kind === 'search') {
      searches++;
    }
  }
  const readFiles = uniqueReadPaths.size + fallbackReads;
  const parts: string[] = [];
  if (readFiles > 0) parts.push(`Explored ${readFiles} ${readFiles === 1 ? 'file' : 'files'}`);
  if (searches > 0) {
    const verb = parts.length ? 'searched' : 'Searched';
    parts.push(`${verb} ${searches} ${searches === 1 ? 'query' : 'queries'}`);
  }
  return parts.length ? parts.join(', ') : undefined;
}

/** Enrich a finished turn's work fold header with exploration summaries when read/search tools are grouped. */
export function formatWorkFoldLabel(
  baseLabel: string,
  tools: readonly (NativeSessionTool | undefined)[],
): string {
  if (!tools.length) return baseLabel;
  const exploreTools = tools.filter(isExploreTool);
  if (!exploreTools.length) return baseLabel;
  const summary = nativeActivityGroupSummary(exploreTools);
  if (!summary) return baseLabel;
  if (exploreTools.length === tools.length) {
    const replaced = baseLabel.replace(/\s·\s\d+\stools?$/, ` · ${summary}`);
    return replaced === baseLabel ? `${baseLabel} · ${summary}` : replaced;
  }
  return exploreTools.length >= 2 ? `${baseLabel} · ${summary}` : baseLabel;
}

/** Compute per-work-fold display labels from the timeline rows. */
export function resolveWorkFoldLabels(
  rows: readonly NativeTimelineRow[],
): ReadonlyMap<number, string> {
  const toolByKey = new Map<number, NativeSessionTool | undefined>();
  for (const row of rows) {
    if (row.kind === 'entry' && row.entry.kind === 'tool') {
      toolByKey.set(row.key, row.entry.event.tool);
    }
  }
  const labels = new Map<number, string>();
  for (const row of rows) {
    if (row.kind !== 'work') continue;
    const foldTools = row.tools.map((key) => toolByKey.get(key));
    labels.set(row.key, formatWorkFoldLabel(row.label, foldTools));
  }
  return labels;
}

/** Keys of thinking entries currently streaming in the timeline. */
export function resolveStreamingThinkingKeys(
  rows: readonly NativeTimelineRow[],
): ReadonlySet<number> {
  const keys = new Set<number>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (
      row.kind === 'entry' &&
      row.entry.kind === 'thinking' &&
      isThinkingRowStreaming(rows, index)
    ) {
      keys.add(row.key);
    }
  }
  return keys;
}

/**
 * Map each turn's telemetry onto its last assistant entry (or terminal status entry if the turn
 * had no assistant message), avoiding duplicate pills on work and status rows.
 */
export function resolveTurnUsageByEntryKey(
  rows: readonly NativeTimelineRow[],
): ReadonlyMap<number, NativeTurnUsage> {
  const usageByKey = new Map<number, NativeTurnUsage>();
  let lastAssistantKey: number | undefined;
  for (const row of rows) {
    if (row.kind === 'work') continue;
    if (row.entry.kind === 'user') {
      lastAssistantKey = undefined;
      continue;
    }
    if (row.entry.kind === 'assistant') {
      lastAssistantKey = row.key;
      const usage = row.usage ?? row.entry.usage;
      if (usage) usageByKey.set(row.key, usage);
      continue;
    }
    if (
      row.entry.kind === 'status' &&
      (row.entry.event.type === 'turn.completed' || row.entry.event.type === 'session.closed')
    ) {
      const usage = row.usage ?? row.entry.usage;
      if (usage) {
        usageByKey.set(lastAssistantKey ?? row.key, usage);
      }
      lastAssistantKey = undefined;
    }
  }
  return usageByKey;
}

/** Convenience wrapper around protocol's `nativeTurnUsageLabel` for companion views and tests. */
export function formatTurnTelemetryLabel(usage: NativeTurnUsage | undefined): string | undefined {
  return nativeTurnUsageLabel(usage);
}
