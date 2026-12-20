import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import { type NativeHistoryWindowSummary } from '@farmslot/protocol/client-cache';
import { resolveNativeJumpTarget } from '@farmslot/protocol/native-session-models/jump-target';

import { createLazyViewRegistry } from '../../../utils/lazy-views.js';
import type { buildNativeDisplayRowsForMode } from '../native-display-mode.js';

import {
  cancelHistoryLoad,
  captureTimelineAnchors,
  jumpLoad,
  loadAllHistory,
  loadHistoryForJump,
  parentTimeline,
  retryHistoryLoad,
} from './native-session-view-paging.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

type DisplayRow = ReturnType<typeof buildNativeDisplayRowsForMode>[number];

/** Past this many rows only those near the viewport stay in the document. */
const VIRTUAL_ROWS = 300;
/** Rows or history that make a virtual timeline likely soon, so its code is fetched early. */
const PRELOAD_ROWS = 150;

let virtual: typeof import('../virtual-timeline/virtual-timeline.js') | undefined;

const timelineLazy = createLazyViewRegistry({
  virtual: {
    label: 'Long conversation view',
    load: async () => {
      virtual = await import('../virtual-timeline/virtual-timeline.js');
    },
  },
  outline: {
    label: 'Session outline',
    tagName: 'native-session-outline',
    load: () => import('../session-outline/native-session-outline.js'),
  },
});

/** A chunk that fails to load leaves the plain timeline, which still works. */
function preload(host: NativeSessionViewState, key: 'virtual' | 'outline'): boolean {
  const { status } = timelineLazy.getState(key);
  if (status === 'idle') void timelineLazy.ensure(key).then(() => host.requestUpdate());
  return status === 'loaded';
}

export function displayRowKey(row: DisplayRow): string {
  switch (row.kind) {
    case 'work':
      return `work:${row.key}`;
    case 'activity-group':
      return `activity:${row.key}`;
    case 'quiet-turn':
      return row.turnKey;
    default:
      return String(row.key);
  }
}

const rowKind = (row: DisplayRow) => (row.kind === 'entry' ? row.row.entry.kind : row.kind);

function isFolded(host: NativeSessionViewState, row: DisplayRow): boolean {
  const fold =
    row.kind === 'entry' ? row.row.fold : row.kind === 'activity-group' ? row.fold : undefined;
  return fold !== undefined && !host.foldIsOpen(fold);
}

/** The conversation's rows: all of them while there are few, only the visible ones past that. */
export function renderTimelineRows(
  host: NativeSessionViewState,
  rows: readonly DisplayRow[],
  renderRow: (row: DisplayRow) => unknown,
  history: NativeHistoryWindowSummary | null,
) {
  host.displayRows = rows;
  const scope = `${host.selectedNodeId}:${host.selectedId}`;
  const long = rows.length > VIRTUAL_ROWS;
  const ready =
    (long || rows.length > PRELOAD_ROWS || history?.windowed) && preload(host, 'virtual');
  if (!long || !ready || !virtual) return keyed(scope, repeat(rows, displayRowKey, renderRow));
  return keyed(
    `virtual:${scope}`,
    virtual.virtualTimeline<DisplayRow>({
      scope,
      rows: rows.filter((row) => !isFolded(host, row)),
      rowKey: displayRowKey,
      rowKind,
      renderRow,
      scroller: () => parentTimeline(host),
      following: () => host.follow.following,
      initialAnchors: () =>
        captureTimelineAnchors(parentTimeline(host)).flatMap(({ sequence, top }) => {
          const target = resolveNativeJumpTarget(rows, Number(sequence));
          return target ? [{ key: displayRowKey(rows[target.index]!), top }] : [];
        }),
      onHandle: (handle) => {
        host.virtualRows = handle;
      },
    }),
  );
}

function highlight(host: NativeSessionViewState, entryKey: number): void {
  host.highlightedArtifactEntryKey = entryKey;
  clearTimeout(host.artifactHighlightTimer);
  host.artifactHighlightTimer = setTimeout(() => {
    host.highlightedArtifactEntryKey = undefined;
  }, 1800);
}

/** Opens whatever hides the row of `sequence`, scrolls to it and marks it for a moment. */
export async function showSequence(host: NativeSessionViewState, sequence: number): Promise<void> {
  const target = resolveNativeJumpTarget(host.displayRows, sequence);
  if (!target) return;
  const key = displayRowKey(host.displayRows[target.index]!);
  host.follow = { following: false, unseen: 0 };
  if (target.fold !== undefined) host.foldOpen = new Map(host.foldOpen).set(target.fold, true);
  if (target.activityGroup !== undefined)
    host.expandedActivityGroups = new Set(host.expandedActivityGroups).add(target.activityGroup);
  if (target.quietTurn !== undefined)
    host.expandedQuietTurns = new Set(host.expandedQuietTurns).add(target.quietTurn);
  highlight(host, target.entryKey);
  await host.updateComplete;
  host.virtualRows?.scrollToRow(key);
  // Within a tall row, such as an opened quiet turn, the entry itself is what was asked for.
  parentTimeline(host)
    ?.querySelector<HTMLElement>(`article[data-sequence="${target.entryKey}"]`)
    ?.scrollIntoView({ block: host.virtualRows ? 'nearest' : 'center' });
}

/** Jumps to a place in the session, 0 for its start, loading its history first when it is not here. */
export function jumpToSequence(host: NativeSessionViewState, sequence: number): void {
  const load = jumpLoad(host, sequence);
  // The newest jump is the one to go to, also while the load of an older one still runs.
  host.jumpAfterLoad = undefined;
  if (load) loadHistoryForJump(host, sequence, load);
  else if (sequence) void showSequence(host, sequence);
  else void scrollToStart(host);
}

export async function scrollToStart(host: NativeSessionViewState): Promise<void> {
  host.follow = { following: false, unseen: 0 };
  await host.updateComplete;
  if (host.virtualRows) host.virtualRows.scrollToStart();
  else {
    const timeline = parentTimeline(host);
    if (timeline) timeline.scrollTop = 0;
  }
}

/** The rail beside the conversation and its panel, fetched after the first rows are on screen. */
export function renderSessionOutline(
  host: NativeSessionViewState,
  historyWindow: NativeHistoryWindowSummary | null,
) {
  const entries = host.timeline();
  if (!entries.length || !preload(host, 'outline')) return nothing;
  return html`<native-session-outline
    ?hidden=${Boolean(host.subagentView)}
    .api=${host.api}
    .session=${host.session}
    .titlesAvailable=${!host.worker}
    .entries=${entries}
    .historyWindow=${historyWindow}
    .choices=${host.outlineChoices}
    .timeline=${() => parentTimeline(host)}
    .onChoose=${(choices: Partial<NativeSessionViewState['outlineChoices']>) => {
      host.outlineChoices = { ...host.outlineChoices, ...choices };
    }}
    .onJump=${(sequence: number) => jumpToSequence(host, sequence)}
    .openingPrompt=${host.historyObservation.data?.openingPrompt}
    .onLoadAll=${() => loadAllHistory(host)}
    .onCancelLoad=${() => cancelHistoryLoad(host)}
    .onRetryLoad=${() => retryHistoryLoad(host)}
  ></native-session-outline>`;
}
