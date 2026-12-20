import {
  isAutomaticApprovalResolution,
  nativeThinkingBlock,
  nativeTimeline,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeToolDisclosureKey,
  type NativeToolOutputTail,
  nativeToolOutputTail,
  nativeTurnUsageLabel,
} from '../client-cache/index.js';
import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionTool,
  NativeTurnUsage,
} from '../rpc/native-session.js';

export {
  countUnifiedDiffLines,
  type NativeToolDiffSummary,
  summarizeToolDiffs,
} from './tool-diff-summary.js';

const DEFAULT_LIVE_TOOL_TAIL_LINES = 12;

export type NativeBooleanOverrides =
  | ReadonlyMap<number, boolean>
  | Readonly<Record<string, boolean>>;

export type NativeDisplayRow =
  | {
      kind: 'entry';
      key: number;
      row: Extract<NativeTimelineRow, { kind: 'entry' }>;
      rowIndex: number;
    }
  | {
      kind: 'work';
      key: number;
      row: Extract<NativeTimelineRow, { kind: 'work' }>;
      label: string;
    }
  | {
      kind: 'activity-group';
      key: number;
      fold?: number;
      summary: string;
      entries: Array<{
        row: Extract<NativeTimelineRow, { kind: 'entry' }>;
        rowIndex: number;
      }>;
    };

function isOverrideMap(
  overrides: NativeBooleanOverrides,
): overrides is ReadonlyMap<number, boolean> {
  return overrides instanceof Map;
}

export function lookupBooleanOverride(
  overrides: NativeBooleanOverrides,
  key: number,
): boolean | undefined {
  return isOverrideMap(overrides) ? overrides.get(key) : overrides[String(key)];
}

function sameTurn(left: NativeSessionEvent, right: NativeSessionEvent): boolean {
  return left.generation === right.generation && left.commandId === right.commandId;
}

function turnKeyOf(event: NativeSessionEvent): string {
  return `${event.generation ?? '\u0001'}\0${event.commandId ?? '\u0001'}`;
}

function isTerminalTurnStatus(event: NativeSessionEvent): boolean {
  return event.type === 'turn.completed' || event.type === 'session.closed';
}

/** Project native timeline entries with `includeThinking: true` safely on initial and subsequent renders. */
export function projectNativeTimeline(
  events: NativeSessionEvent[],
  previous?: readonly NativeTimelineEntry[],
  gapAfter?: number,
): NativeTimelineEntry[] {
  const options = { includeThinking: true, gapAfter };
  return previous ? nativeTimeline(events, previous, options) : nativeTimeline(events, options);
}

/** Whether a `thinking` row is actively streaming (open turn, no later same-turn entry). */
export function isThinkingRowStreaming(
  rows: readonly NativeTimelineRow[],
  rowIndex: number,
): boolean {
  const current = rows[rowIndex];
  if (!current || current.kind !== 'entry' || current.entry.kind !== 'thinking' || current.ended) {
    return false;
  }
  for (let index = rowIndex + 1; index < rows.length; index++) {
    const next = rows[index]!;
    if (next.kind === 'work') return false;
    if (sameTurn(current.entry.event, next.entry.event)) return false;
  }
  return true;
}

/** Resolve thinking expansion: explicit user toggle wins, else open while streaming. */
export function resolveThinkingOpen(
  entryKey: number,
  streaming: boolean,
  overrides: NativeBooleanOverrides,
): boolean {
  const manual = lookupBooleanOverride(overrides, entryKey);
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

/** Crisp thinking label: "Thinking · 2.4s" while active, "Thought for 3.8s" / "Thought" once settled. */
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

/** Whether a tool entry has not yet received a matching `tool.completed` event. */
export function isToolEntryInProgress(entry: NativeTimelineEntry): boolean {
  if (entry.kind !== 'tool' || entry.event.type === 'tool.completed') return false;
  return entry.event.type === 'tool.started' || entry.event.tool?.status === 'in_progress';
}

/**
 * Whether an unfinished tool row belongs to a turn and session that are still live.
 */
export function isToolRowLive(
  rows: readonly NativeTimelineRow[],
  rowIndex: number,
  sessionState?: NativeSessionInfo['state'],
): boolean {
  const current = rows[rowIndex];
  if (!current || current.kind !== 'entry' || !isToolEntryInProgress(current.entry)) {
    return false;
  }
  if (current.fold !== undefined) return false;
  if (sessionState && ['closed', 'failed', 'idle'].includes(sessionState)) return false;
  for (let index = rowIndex + 1; index < rows.length; index++) {
    const next = rows[index]!;
    if (next.kind === 'work') return false;
    if (
      next.entry.kind === 'status' &&
      isTerminalTurnStatus(next.entry.event) &&
      (next.entry.event.type === 'session.closed' ||
        sameTurn(current.entry.event, next.entry.event))
    ) {
      return false;
    }
  }
  return true;
}

/** Keys of unfinished tool entries that are currently live. */
export function resolveLiveToolKeys(
  rows: readonly NativeTimelineRow[],
  sessionState?: NativeSessionInfo['state'],
): ReadonlySet<number> {
  const keys = new Set<number>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.kind === 'entry' && isToolRowLive(rows, index, sessionState)) {
      keys.add(row.key);
    }
  }
  return keys;
}

/** ANSI-stripped output tail for an unfinished tool card (live while active, stopped after turn end). */
export function nativeToolLiveTail(
  tool: NativeSessionTool | undefined,
  options?: { live?: boolean; maxLines?: number },
): NativeToolOutputTail | undefined {
  return nativeToolOutputTail(tool, {
    streaming: options?.live ?? true,
    maxLines: options?.maxLines ?? DEFAULT_LIVE_TOOL_TAIL_LINES,
  });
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
    const row = rows[index]!;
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

function canGroupExploreRow(
  row: Extract<NativeTimelineRow, { kind: 'entry' }>,
  expandedMessages?: ReadonlySet<string>,
): boolean {
  return (
    row.entry.kind === 'tool' &&
    isExploreTool(row.entry.event.tool) &&
    !isToolEntryInProgress(row.entry) &&
    !expandedMessages?.has(nativeToolDisclosureKey(row.key))
  );
}

/**
 * Group consecutive completed `file-read` / `search` tool rows (length >= 2 within the same
 * fold/turn, excluding running or manually opened tools, and tolerating interleaved automatic
 * approval resolutions when `collapseAutoApprovals` is enabled) into collapsible activity-group
 * rows and enrich work fold labels.
 */
export function buildNativeDisplayRows(
  rows: readonly NativeTimelineRow[],
  options?: { expandedMessages?: ReadonlySet<string>; collapseAutoApprovals?: boolean },
): NativeDisplayRow[] {
  const expandedMessages = options?.expandedMessages;
  const collapseAutoApprovals = options?.collapseAutoApprovals !== false;
  const toolByKey = new Map<number, NativeSessionTool | undefined>();
  for (const row of rows) {
    if (row.kind === 'entry' && row.entry.kind === 'tool') {
      toolByKey.set(row.key, row.entry.event.tool);
    }
  }
  const display: NativeDisplayRow[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.kind === 'work') {
      const foldTools = row.tools.map((key) => toolByKey.get(key));
      display.push({
        kind: 'work',
        key: row.key,
        row,
        label: formatWorkFoldLabel(row.label, foldTools),
      });
      index++;
      continue;
    }
    if (canGroupExploreRow(row, expandedMessages)) {
      const run: Array<{ row: Extract<NativeTimelineRow, { kind: 'entry' }>; rowIndex: number }> = [
        { row, rowIndex: index },
      ];
      const pendingAutoApprovals: Array<{
        row: Extract<NativeTimelineRow, { kind: 'entry' }>;
        rowIndex: number;
      }> = [];
      let exploreCount = 1;
      let next = index + 1;
      let lastExploreNext = next;
      while (next < rows.length) {
        const candidate = rows[next]!;
        if (
          candidate.kind !== 'entry' ||
          candidate.fold !== row.fold ||
          !sameTurn(row.entry.event, candidate.entry.event)
        ) {
          break;
        }
        if (canGroupExploreRow(candidate, expandedMessages)) {
          if (pendingAutoApprovals.length) {
            run.push(...pendingAutoApprovals);
            pendingAutoApprovals.length = 0;
          }
          run.push({ row: candidate, rowIndex: next });
          exploreCount++;
          next++;
          lastExploreNext = next;
          continue;
        }
        if (collapseAutoApprovals && isAutomaticApprovalResolution(candidate.entry)) {
          pendingAutoApprovals.push({ row: candidate, rowIndex: next });
          next++;
          continue;
        }
        break;
      }
      if (exploreCount >= 2) {
        const summary = nativeActivityGroupSummary(
          run
            .filter((item) => item.row.entry.kind === 'tool')
            .map((item) => item.row.entry.event.tool),
        );
        if (summary) {
          display.push({
            kind: 'activity-group',
            key: row.key,
            fold: row.fold,
            summary,
            entries: run,
          });
          index = lastExploreNext;
          continue;
        }
      }
    }
    display.push({ kind: 'entry', key: row.key, row, rowIndex: index });
    index++;
  }
  return display;
}

/**
 * Map each turn's telemetry onto its last assistant entry keyed by `(generation, commandId)`
 * (falling back to the terminal status entry if the turn had no assistant message), so steering
 * messages injected mid-turn never detach telemetry from the turn's assistant entry.
 */
export function resolveTurnUsageByEntryKey(
  rows: readonly NativeTimelineRow[],
): ReadonlyMap<number, NativeTurnUsage> {
  const usageByKey = new Map<number, NativeTurnUsage>();
  const lastAssistantByTurn = new Map<string, number>();
  let fallbackAssistantKey: number | undefined;
  for (const row of rows) {
    if (row.kind === 'work') continue;
    if (row.entry.kind === 'assistant') {
      lastAssistantByTurn.set(turnKeyOf(row.entry.event), row.key);
      fallbackAssistantKey = row.key;
      const usage = row.usage ?? row.entry.usage;
      if (usage) usageByKey.set(row.key, usage);
      continue;
    }
    if (row.entry.kind === 'status' && isTerminalTurnStatus(row.entry.event)) {
      const turnKey = turnKeyOf(row.entry.event);
      const targetAssistant =
        lastAssistantByTurn.get(turnKey) ??
        (row.entry.event.commandId === undefined ? fallbackAssistantKey : undefined);
      const usage = row.usage ?? row.entry.usage;
      if (usage) {
        usageByKey.set(targetAssistant ?? row.key, usage);
      }
      lastAssistantByTurn.delete(turnKey);
      if (row.entry.event.commandId === undefined) fallbackAssistantKey = undefined;
    }
  }
  return usageByKey;
}

/** Convenience wrapper around protocol's `nativeTurnUsageLabel`. */
export function formatTurnTelemetryLabel(usage: NativeTurnUsage | undefined): string | undefined {
  return nativeTurnUsageLabel(usage);
}
