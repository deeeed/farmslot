import { html, nothing } from 'lit';

import type { NativeSessionTool, NativeTurnUsage } from '@farmslot/protocol';
import {
  nativeThinkingBlock,
  type NativeTimelineEntry,
  nativeToolDiffText,
  type NativeToolOutputTail,
  nativeTurnUsageLabel,
} from '@farmslot/protocol/client-cache';
import {
  nativeThinkingHeaderLabel,
  type NativeToolDiffSummary as ToolDiffSummary,
  resolveThinkingOpen,
  summarizeToolDiffs,
} from '@farmslot/protocol/native-session-models/streaming';

import type { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

export type { ToolDiffSummary };
export {
  buildNativeDisplayRows,
  countUnifiedDiffLines,
  formatThinkingDuration,
  formatWorkFoldLabel,
  isExploreTool,
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  nativeActivityGroupSummary,
  type NativeDisplayRow,
  nativeThinkingHeaderLabel,
  nativeToolLiveTail,
  resolveTurnUsageByEntryKey,
  summarizeToolDiffs,
} from '@farmslot/protocol/native-session-models/streaming';

/**
 * Resolve thinking drawer open state: preserve explicit user toggles, otherwise stay open while
 * actively streaming and auto-collapse once assistant output starts or the turn finishes.
 */
export function isThinkingEntryOpen(
  entryKey: number,
  streaming: boolean,
  overrides: ReadonlyMap<number, boolean>,
): boolean {
  return resolveThinkingOpen(entryKey, streaming, overrides);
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
