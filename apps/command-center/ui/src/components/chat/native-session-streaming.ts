import { html, nothing } from 'lit';

import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionTool,
  NativeToolDiff,
  NativeTurnUsage,
} from '@farmslot/protocol';
import {
  isAutomaticApprovalResolution,
  nativeThinkingBlock,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeToolDiffText,
  nativeToolDisclosureKey,
  type NativeToolOutputTail,
  nativeToolOutputTail,
  nativeTurnUsageLabel,
} from '@farmslot/protocol/client-cache';

import type { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

const MAX_COMPACT_DIFF_FILES = 2;
const MAX_COMPACT_DIFF_LINES = 60;
const MAX_EAGER_DIFF_BYTES = 16 * 1024;
const MAX_EAGER_DIFF_INPUT_LINES = 120;
const LIVE_TOOL_TAIL_LINES = 12;

export interface ToolDiffSummary {
  files: number;
  additions?: number;
  deletions?: number;
  totalLines?: number;
  compact: boolean;
  deferred?: boolean;
  label: string;
}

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

function sameTurn(left: NativeSessionEvent, right: NativeSessionEvent): boolean {
  return left.generation === right.generation && left.commandId === right.commandId;
}

function turnKeyOf(event: NativeSessionEvent): string {
  return JSON.stringify([event.generation, event.commandId ?? null]);
}

function isTerminalTurnStatus(event: NativeSessionEvent): boolean {
  return event.type === 'turn.completed' || event.type === 'session.closed';
}

function cheapLineCount(text: string | null): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines++;
  }
  return lines;
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Count added and deleted lines strictly inside unified-diff hunks (`@@ ... @@`), so removing a
 * Markdown `---` rule (`----`) or adding `++counter` (`+++counter`) is counted accurately while
 * file header lines (`--- `/`+++ `) outside hunks are ignored.
 */
export function countUnifiedDiffLines(diffText: string): {
  additions: number;
  deletions: number;
  totalLines: number;
} {
  const lines = diffText.split('\n');
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;
  for (const line of lines) {
    const header = HUNK_HEADER_PATTERN.exec(line);
    if (header) {
      inHunk = true;
      remainingOld = header[2] === undefined ? 1 : Number(header[2]);
      remainingNew = header[4] === undefined ? 1 : Number(header[4]);
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+') && remainingNew > 0) {
      additions++;
      remainingNew--;
    } else if (line.startsWith('-') && remainingOld > 0) {
      deletions++;
      remainingOld--;
    } else if (line.startsWith(' ') && remainingOld > 0 && remainingNew > 0) {
      remainingOld--;
      remainingNew--;
    }
    if (remainingOld === 0 && remainingNew === 0) {
      inHunk = false;
    }
  }
  return { additions, deletions, totalLines: lines.length };
}

/**
 * Whether a `thinking` row is still actively streaming: its turn has not ended and no later
 * timeline entry in the same turn (such as assistant answer text or a tool call) has started.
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
 * Resolve thinking drawer open state: preserve explicit user toggles, otherwise stay open while
 * actively streaming and auto-collapse once assistant output starts or the turn finishes.
 */
export function isThinkingEntryOpen(
  entryKey: number,
  streaming: boolean,
  overrides: ReadonlyMap<number, boolean>,
): boolean {
  return overrides.get(entryKey) ?? streaming;
}

/** Format a reasoning duration in ms as "2.4s", "3.8s", "<1s", or "1m 5s". */
export function formatThinkingDuration(durationMs: number): string {
  if (durationMs < 100) return '<1s';
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    const rounded = Number(seconds.toFixed(1));
    return `${rounded}s`;
  }
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}m ${whole % 60}s`;
}

/** Crisp thinking toggle label: "Thinking · 2.4s" while active, "Thought for 3.8s" / "Thought" once done. */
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

/** Whether a tool timeline entry has not yet received a matching `tool.completed` event. */
export function isToolEntryInProgress(entry: NativeTimelineEntry): boolean {
  if (entry.kind !== 'tool' || entry.event.type === 'tool.completed') return false;
  return entry.event.type === 'tool.started' || entry.event.tool?.status === 'in_progress';
}

/**
 * Whether an unfinished tool row belongs to a turn and session that are still live.
 * Once a turn ends (`turn.completed` / `session.closed`, or folded into a finished turn) or the
 * session is no longer running/waiting, an unfinished `tool.started` entry is stopped, not live.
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
    const next = rows[index];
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

/** ANSI-stripped output tail for an unfinished tool card (live while active, stopped after turn end). */
export function nativeToolLiveTail(
  tool: NativeSessionTool | undefined,
  options?: { live?: boolean; maxLines?: number },
): NativeToolOutputTail | undefined {
  return nativeToolOutputTail(tool, {
    streaming: options?.live ?? true,
    maxLines: options?.maxLines ?? LIVE_TOOL_TAIL_LINES,
  });
}

/**
 * Summarize a tool's inline diffs while enforcing a cheap byte/line pre-check BEFORE generating
 * any unified diff patch, preventing large edits from stalling render frames.
 */
export function summarizeToolDiffs(
  diffs: readonly NativeToolDiff[] | undefined,
  formatDiff: (diff: NativeToolDiff) => string = nativeToolDiffText,
): ToolDiffSummary | undefined {
  if (!diffs?.length) return undefined;
  let overBudget = diffs.length > MAX_COMPACT_DIFF_FILES;
  if (!overBudget) {
    let totalChars = 0;
    let totalInputLines = 0;
    for (const diff of diffs) {
      const oldText = diff.oldText ?? '';
      const newText = diff.newText;
      totalChars += oldText.length + newText.length;
      if (totalChars > MAX_EAGER_DIFF_BYTES) {
        overBudget = true;
        break;
      }
      totalInputLines += cheapLineCount(diff.oldText) + cheapLineCount(newText);
      if (totalInputLines > MAX_EAGER_DIFF_INPUT_LINES) {
        overBudget = true;
        break;
      }
    }
  }
  if (overBudget) {
    return {
      files: diffs.length,
      compact: false,
      deferred: true,
      label: diffs.length === 1 ? 'Large diff' : `${diffs.length} files`,
    };
  }
  let additions = 0;
  let deletions = 0;
  let totalLines = 0;
  for (const diff of diffs) {
    const counts = countUnifiedDiffLines(formatDiff(diff));
    additions += counts.additions;
    deletions += counts.deletions;
    totalLines += counts.totalLines;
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

/** Whether a tool is a read-only exploration or search call eligible for compact activity grouping. */
export function isExploreTool(tool: NativeSessionTool | undefined): boolean {
  return tool?.kind === 'file-read' || tool?.kind === 'search';
}

/**
 * Summarize a set of read/search tools as a concise activity label such as
 * "Explored 4 files", "Searched 3 queries", or "Explored 2 files, searched 2 queries".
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

/** Enrich a finished turn's work-fold label with read/search exploration summaries when applicable. */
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
    const row = rows[index];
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
        const candidate = rows[next];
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
 * (falling back to the terminal status row when the turn had no assistant message), so steering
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

export function renderThinkingDrawer(options: {
  entry: NativeTimelineEntry;
  streaming: boolean;
  open: boolean;
  onToggle: (entryKey: number, nextOpen: boolean) => void;
}) {
  const { entry, streaming, open, onToggle } = options;
  const block = nativeThinkingBlock(entry, !streaming);
  const label = nativeThinkingHeaderLabel(entry, streaming);
  return html`<div
    class="thinking-card ${streaming ? 'streaming' : 'settled'}"
    data-testid="native-thinking-card"
    data-streaming=${streaming ? 'true' : 'false'}
  >
    <button
      class="thinking-toggle"
      type="button"
      data-testid="native-thinking-toggle"
      aria-expanded=${open ? 'true' : 'false'}
      @click=${() => onToggle(entry.key, !open)}
    >
      ${streaming
        ? html`<span class="thinking-pulse" aria-hidden="true"></span>`
        : html`<span class="thinking-chevron" aria-hidden="true">${open ? '▾' : '▸'}</span>`}
      <span class="thinking-label">${label}</span>
      ${!open && block?.preview
        ? html`<span class="thinking-preview">${block.preview}</span>`
        : nothing}
    </button>
    ${open && block?.text
      ? html`<pre class="thinking-body" data-testid="native-thinking-body">${block.text}</pre>`
      : nothing}
  </div>`;
}

export function renderToolInlineDiffs(options: {
  entryKey: number;
  tool: NativeSessionTool | undefined;
  summary?: ToolDiffSummary;
  testFilter: DiffTestFilterController;
  diffExpanded: boolean;
  onToggleDiff: (entryKey: number) => void;
}) {
  const { entryKey, tool, testFilter, diffExpanded, onToggleDiff } = options;
  const summary = options.summary ?? summarizeToolDiffs(tool?.diffs);
  if (!summary || !tool?.diffs?.length) return nothing;
  const showInline = summary.compact || diffExpanded;
  const split = showInline
    ? testFilter.split(
        tool.diffs.map((diff) => ({ diff, path: diff.path, additions: 0, deletions: 0 })),
      )
    : undefined;
  const toggleCaption =
    summary.totalLines !== undefined ? `Show diff (${summary.totalLines} lines)` : 'Show diff';
  return html`<section class="tool-diff-inline" data-testid="native-tool-diffs">
    ${!summary.compact
      ? html`<button
          type="button"
          class="tool-diff-toggle"
          data-testid="native-tool-diff-toggle"
          aria-expanded=${showInline ? 'true' : 'false'}
          @click=${() => onToggleDiff(entryKey)}
        >
          ${showInline ? 'Hide diff' : toggleCaption} · ${summary.label}
        </button>`
      : nothing}
    ${split
      ? html`${testFilter.renderControls(split.summary)}
          <div class="tool-diff-list">
            ${split.visible.map(
              ({ diff }) =>
                html`<pierre-diff-view
                  .filename=${diff.path}
                  .diff=${nativeToolDiffText(diff)}
                ></pierre-diff-view>`,
            )}
          </div>`
      : nothing}
  </section>`;
}

export function renderToolTail(tail: NativeToolOutputTail, live: boolean) {
  return html`<div class="tool-tail-box ${live ? 'live' : 'stopped'}">
    <div class="tool-tail-header">
      ${live ? html`<span class="thinking-pulse" aria-hidden="true"></span>` : nothing}
      <span>${live ? 'Live output' : 'Output'}</span>
    </div>
    <pre
      class=${live ? 'tool-live-tail' : 'tool-stopped-tail'}
      data-testid=${live ? 'native-tool-live-tail' : 'native-tool-output-tail'}
      data-live=${live ? 'true' : 'false'}
    >
${tail.text}</pre
    >
  </div>`;
}

export function renderTurnTelemetryPill(usage: NativeTurnUsage | undefined) {
  const label = nativeTurnUsageLabel(usage);
  if (!label) return nothing;
  return html`<div class="turn-telemetry" data-testid="native-turn-telemetry">${label}</div>`;
}
